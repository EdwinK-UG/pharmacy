// Included at the end of whisper.cpp, so it can use the decoder cache directly.
//
// After whisper_full the encoded recording is still held by the decoder. Whole orders
// built from stock can therefore be scored against it without encoding audio again.
// The helper serializes every call, so one set of retained tokens is enough.
#include "voice-search.h"

// Whisper's own merges. The bundled tokenizer takes the longest match instead, which
// splits rare medicine names in a way the model never saw.
static std::vector<whisper_token> voice_tokens(const whisper_vocab & vocab, const std::string & text) {
    std::vector<whisper_token> out;
    auto kind = [](unsigned char c) { return isspace(c) ? 0 : isalpha(c) ? 1 : isdigit(c) ? 2 : 3; };
    for (size_t i = 0; i < text.size();) {
        size_t j = i;
        if (text[j] == ' ' && j + 1 < text.size() && kind(text[j + 1])) ++j;
        const int k = kind(text[j++]);
        while (j < text.size() && kind(text[j]) == k) ++j;
        std::vector<std::string> piece;
        for (; i < j; ++i) piece.push_back(text.substr(i, 1));
        while (piece.size() > 1) {
            size_t at = 0;
            whisper_token best = std::numeric_limits<whisper_token>::max();
            for (size_t p = 0; p + 1 < piece.size(); ++p) {
                const auto it = vocab.token_to_id.find(piece[p] + piece[p + 1]);
                if (it != vocab.token_to_id.end() && it->second < best) { best = it->second; at = p; }
            }
            if (best == std::numeric_limits<whisper_token>::max()) break;
            piece[at] += piece[at + 1];
            piece.erase(piece.begin() + at + 1);
        }
        for (const auto & p : piece) {
            const auto it = vocab.token_to_id.find(p);
            if (it != vocab.token_to_id.end()) out.push_back(it->second);
        }
    }
    return out;
}

// Tokens held in sequence 0 of the decoder cache: the prompt and the first reading.
static std::vector<whisper_token> voice_head;

static std::vector<whisper_token> voice_opening(struct whisper_context * ctx, const std::string & prompt, bool times) {
    std::vector<whisper_token> head;
    if (!prompt.empty()) {
        // The same split as whisper_full, or the cached positions would not line up.
        head = tokenize(ctx->vocab, prompt);
        head.insert(head.begin(), whisper_token_prev(ctx));
    }
    head.push_back(whisper_token_sot(ctx));
    head.push_back(times ? whisper_token_beg(ctx) : whisper_token_not(ctx));
    return head;
}

void whisper_voice_drop() { voice_head.clear(); }

bool whisper_voice_keep(struct whisper_context * ctx, const std::string & prompt) {
    voice_head.clear();
    whisper_state * state = ctx->state;
    if (!state) return false;
    std::vector<whisper_token> all = voice_opening(ctx, prompt, false);
    for (const auto & segment : state->result_all) for (const auto & t : segment.tokens) all.push_back(t.id);
    size_t cells = 0;
    const auto & kv = state->kv_self;
    for (uint32_t i = 0; i < kv.size; ++i) if (kv.cells[i].has_seq_id(0)) ++cells;
    if (!cells || cells > all.size()) return false;
    all.resize(cells);
    voice_head = std::move(all);
    return true;
}

// Read tokens from position `from` on into a sequence and return the output row of the last.
// The decoder keeps a full vocabulary row for every token of a batch, about 200 KB each, so
// long openings go in small blocks. Returns -1 on failure.
static int voice_feed(struct whisper_context * ctx, const std::vector<whisper_token> & tokens, int from, int seq, int n_threads) {
    whisper_state * state = ctx->state;
    const int block = 32, size = int(tokens.size());
    int row = -1;
    for (int i = from; i < size; i += block) {
        const int n = std::min(block, size - i);
        whisper_batch_prep_legacy(state->batch, tokens.data() + i, n, i, seq);
        if (!whisper_decode_internal(*ctx, *state, state->batch, n_threads, false, nullptr, nullptr)) return -1;
        row = n - 1;
    }
    return row;
}

// Put the prompt and opening words in sequence 1, reusing what sequence 0 shares.
static bool voice_prefix(struct whisper_context * ctx, const std::string & prompt, const std::string & before, bool times, int n_threads, int & row, int & size) {
    whisper_state * state = ctx->state;
    auto & kv = state->kv_self;
    std::vector<whisper_token> head = voice_opening(ctx, prompt, times);
    for (whisper_token t : voice_tokens(ctx->vocab, before)) head.push_back(t);
    size = int(head.size());
    // Leave room for one order after the opening words.
    if (size > ctx->model.hparams.n_text_ctx - 100) return false;
    int same = 0;
    while (same < int(voice_head.size()) && same + 1 < size && voice_head[same] == head[same]) ++same;
    whisper_kv_cache_seq_rm(kv, 1, -1, -1);
    if (same) whisper_kv_cache_seq_cp(kv, 0, 1, 0, same);
    row = voice_feed(ctx, head, same, 1, n_threads);
    return row >= 0;
}

float whisper_voice_time(struct whisper_context * ctx, const std::string & prompt, const std::string & before, int n_threads) {
    int row = 0, size = 0;
    if (!ctx->state || voice_head.empty() || !voice_prefix(ctx, prompt, before, true, n_threads, row, size)) return -1;
    const float * l = ctx->state->logits.data() + size_t(ctx->model.hparams.n_vocab) * row;
    const int beg = whisper_token_beg(ctx), n = std::min(1501, ctx->model.hparams.n_vocab - beg);
    return float(std::max_element(l + beg, l + beg + n) - (l + beg)) * 0.02f;
}

int whisper_voice_search(struct whisper_context * ctx, const std::string & prompt, const std::string & before,
        const std::vector<whisper_voice_program> & programs, int pinned, bool end, bool prior,
        int n_threads, std::vector<whisper_voice_path> & found) {
    // From 32 tokens on, Accelerate unpacks the whole vocabulary table (160 MB) and keeps it.
    const int beam = 8, best = 24, endings = 13, together = 31;
    found.clear();
    whisper_state * state = ctx->state;
    if (!state || voice_head.empty() || programs.empty() || pinned < 1 || pinned > int(programs.size())) return -1;
    const int n_vocab = ctx->model.hparams.n_vocab;
    static std::map<std::string, std::vector<whisper_token>> seen;
    if (seen.size() > 20000) seen.clear();
    auto tokens_of = [&](const std::string & t) -> const std::vector<whisper_token> & {
        auto it = seen.find(t);
        if (it == seen.end()) it = seen.emplace(t, voice_tokens(ctx->vocab, t)).first;
        return it->second;
    };
    // Sorted token sequences make each shared beginning a contiguous range.
    struct entry { std::vector<whisper_token> tokens; float bias; int index; };
    struct sorted { std::vector<entry> items; float top; };
    std::vector<std::vector<sorted>> grammar;
    std::vector<std::vector<float>> ahead;
    for (const auto & program : programs) {
        std::vector<sorted> slots;
        for (const auto & slot : program) {
            sorted o; o.top = -INFINITY;
            for (size_t i = 0; i < slot.text.size(); ++i) {
                const auto & t = tokens_of(slot.text[i]);
                if (t.empty()) continue;
                const float bias = i < slot.bias.size() ? slot.bias[i] : 0;
                o.items.push_back({t, bias, int(i)});
                o.top = std::max(o.top, bias);
            }
            if (o.items.empty()) return -2;
            std::sort(o.items.begin(), o.items.end(), [](const entry & a, const entry & b) { return a.tokens < b.tokens; });
            slots.push_back(std::move(o));
        }
        if (slots.empty()) return -2;
        if (end) { sorted o; o.top = 0; o.items.push_back({{whisper_token_eot(ctx)}, 0, 0}); slots.push_back(std::move(o)); }
        std::vector<float> rest(slots.size() + 1, 0);
        for (size_t i = slots.size(); i-- > 0;) rest[i] = rest[i + 1] + slots[i].top;
        grammar.push_back(std::move(slots)); ahead.push_back(std::move(rest));
    }
    // From here on the remaining words are fixed, so they can be scored together.
    auto certain = [&](int program, int slot, int lo, int hi) {
        if (hi - lo != 1) return false;
        for (size_t s = slot + 1; s < grammar[program].size(); ++s) if (grammar[program][s].items.size() != 1) return false;
        return true;
    };
    struct path { int seq, row; whisper_token token; float acoustic, bias, rank; int program, slot, depth, lo, hi, pos; std::vector<int> picks; };
    int row = 0, base = 0;
    if (!voice_prefix(ctx, prompt, before, false, n_threads, row, base)) return -3;
    auto & kv = state->kv_self;
    auto & batch = state->batch;
    auto normal = [&](const float * l) {
        const float top = *std::max_element(l, l + n_vocab);
        double sum = 0;
        for (int v = 0; v < n_vocab; ++v) if (l[v] > top - 20) sum += expf(l[v] - top);
        return top + float(log(sum));
    };
    // Working sequences never overlap the first reading in sequence 0.
    int next_seq = 2;
    auto clean = [&]() { for (int q = 1; q < next_seq; ++q) whisper_kv_cache_seq_rm(kv, q, -1, -1); };
    auto fail = [&](int code) { clean(); voice_head.clear(); found.clear(); return code; };
    std::vector<path> open, grown, tails;
    const int pin = int(grammar.size()) - pinned;
    for (int p = 0; p < int(grammar.size()); ++p) open.push_back({1, row, 0, 0, 0, 0, p, 0, 0, 0, int(grammar[p][0].items.size()), base, {}});
    std::vector<int> live;
    std::set<int> held;
    while (!open.empty()) {
        const float * logits = state->logits.data();
        std::map<int, float> norm;
        for (const auto & o : open) if (!norm.count(o.row)) norm[o.row] = normal(logits + size_t(n_vocab) * o.row);
        grown.clear();
        for (const auto & o : open) {
            const auto & items = grammar[o.program][o.slot].items;
            const float * l = logits + size_t(n_vocab) * o.row;
            for (int i = o.lo; i < o.hi;) {
                const whisper_token t = items[i].tokens[o.depth];
                int j = i, whole = -1;
                float top = -INFINITY;
                for (; j < o.hi && items[j].tokens[o.depth] == t; ++j) {
                    if (int(items[j].tokens.size()) == o.depth + 1) { if (whole < 0 || items[j].bias > items[whole].bias) whole = j; }
                    else top = std::max(top, items[j].bias);
                }
                const float acoustic = o.acoustic + l[t] - norm[o.row];
                if (whole >= 0) {
                    path n = o; n.token = t; n.acoustic = acoustic; n.bias += items[whole].bias;
                    n.picks.push_back(items[whole].index); n.slot++; n.depth = 0; n.lo = 0;
                    if (n.slot == int(grammar[o.program].size())) found.push_back({acoustic, acoustic + n.bias, o.program, n.picks});
                    else {
                        n.hi = int(grammar[o.program][n.slot].items.size());
                        n.rank = acoustic + n.bias + ahead[o.program][n.slot];
                        grown.push_back(std::move(n));
                    }
                }
                if (top > -INFINITY) {
                    path n = o; n.token = t; n.acoustic = acoustic; n.depth++; n.lo = i; n.hi = j;
                    while (int(items[n.lo].tokens.size()) == o.depth + 1) ++n.lo;
                    n.rank = acoustic + n.bias + top + ahead[o.program][o.slot + 1];
                    grown.push_back(std::move(n));
                }
                i = j;
            }
        }
        std::sort(grown.begin(), grown.end(), [](const path & a, const path & b) { return a.rank > b.rank; });
        open.clear(); batch.n_tokens = 0;
        std::map<std::pair<int, whisper_token>, std::pair<int, int>> placed;
        std::vector<int> fresh;
        const float lead = grown.empty() ? 0 : grown[0].rank;
        for (auto & n : grown) {
            // Let names compete for a few words before paying for a full ending.
            if ((n.program >= pin || n.depth == 0 || n.depth >= 4) && certain(n.program, n.slot, n.lo, n.hi)) {
                if (n.program >= pin || n.rank > lead - 14) { held.insert(n.seq); tails.push_back(std::move(n)); }
                continue;
            }
            if (int(open.size()) >= beam) continue;
            const auto key = std::make_pair(n.seq, n.token);
            auto it = placed.find(key);
            if (it == placed.end()) {
                const int b = batch.n_tokens++;
                it = placed.emplace(key, std::make_pair(next_seq, b)).first;
                fresh.push_back(next_seq);
                whisper_kv_cache_seq_cp(kv, n.seq, next_seq, -1, -1);
                batch.token[b] = n.token; batch.pos[b] = n.pos;
                batch.n_seq_id[b] = 1; batch.seq_id[b][0] = next_seq++; batch.logits[b] = 1;
            }
            n.seq = it->second.first; n.row = it->second.second; n.pos++;
            open.push_back(std::move(n));
        }
        for (int q : live) if (!held.count(q)) whisper_kv_cache_seq_rm(kv, q, -1, -1);
        live.swap(fresh);
        if (!open.empty() && !whisper_decode_internal(*ctx, *state, batch, n_threads, false, nullptr, nullptr)) return fail(-4);
    }
    // Score the fixed endings of the most promising readings in shared batches.
    std::sort(tails.begin(), tails.end(), [&](const path & a, const path & b) {
        return (a.program >= pin) != (b.program >= pin) ? a.program >= pin : a.rank > b.rank; });
    if (int(tails.size()) > std::max(endings, pinned)) tails.erase(tails.begin() + std::max(endings, pinned), tails.end());
    float done = -INFINITY, lead = -INFINITY;
    for (size_t i = 0; i < tails.size();) {
        batch.n_tokens = 0;
        std::vector<std::pair<size_t, std::vector<whisper_token>>> group;
        const int first_seq = next_seq;
        for (; i < tails.size(); ++i) {
            const auto & n = tails[i];
            // Endings cost much the same, so compare readings at the point they were fixed.
            if (n.program < pin && n.rank < lead - 7) continue;
            std::vector<whisper_token> words(1, n.token);
            for (int s = n.slot; s < int(grammar[n.program].size()); ++s) {
                const auto & e = grammar[n.program][s].items[s == n.slot ? n.lo : 0];
                words.insert(words.end(), e.tokens.begin() + (s == n.slot ? n.depth : 0), e.tokens.end());
            }
            if (batch.n_tokens && batch.n_tokens + int(words.size()) > together) break;
            if (int(words.size()) > 100) return fail(-3);
            whisper_kv_cache_seq_cp(kv, n.seq, next_seq, -1, -1);
            for (size_t w = 0; w + 1 < words.size(); ++w) {
                const int b = batch.n_tokens++;
                batch.token[b] = words[w]; batch.pos[b] = n.pos + int(w);
                batch.n_seq_id[b] = 1; batch.seq_id[b][0] = next_seq; batch.logits[b] = 1;
            }
            ++next_seq;
            group.push_back({i, std::move(words)});
        }
        if (batch.n_tokens && !whisper_decode_internal(*ctx, *state, batch, n_threads, false, nullptr, nullptr)) return fail(-4);
        int b = 0;
        for (const auto & g : group) {
            auto & n = tails[g.first];
            for (size_t w = 0; w + 1 < g.second.size(); ++w, ++b) {
                const float * l = state->logits.data() + size_t(n_vocab) * b;
                n.acoustic += l[g.second[w + 1]] - normal(l);
            }
            for (int s = n.slot; s < int(grammar[n.program].size()); ++s) {
                const auto & e = grammar[n.program][s].items[s == n.slot ? n.lo : 0];
                n.picks.push_back(e.index); n.bias += e.bias;
            }
            found.push_back({n.acoustic, n.acoustic + n.bias, n.program, n.picks});
            if (n.program < pin && found.back().total > done) { done = found.back().total; lead = n.rank; }
        }
        for (int q = first_seq; q < next_seq; ++q) whisper_kv_cache_seq_rm(kv, q, -1, -1);
    }
    clean();
    if (end) for (auto & r : found) r.picks.pop_back();
    std::sort(found.begin(), found.end(), [&](const whisper_voice_path & a, const whisper_voice_path & b) {
        return (a.program >= pin) != (b.program >= pin) ? a.program >= pin : a.total > b.total; });
    if (int(found.size()) > best) found.resize(best);
    if (!prior) return 0;
    // How likely the decoder is to write the same words without hearing anything. Common
    // words score far above medicine names, whatever was said.
    std::vector<whisper_token> head = voice_opening(ctx, prompt, false), tail = voice_tokens(ctx->vocab, before);
    head.insert(head.end(), tail.end() - std::min<size_t>(tail.size(), 24), tail.end());
    // Later readings must hear the recording again, whichever way this returns.
    struct restore { bool & blind; ~restore() { blind = false; } } guard{state->voice_blind};
    state->voice_blind = true;
    const int last = voice_feed(ctx, head, 0, 1, n_threads);
    if (last < 0) return fail(-4);
    const float * first = state->logits.data() + size_t(n_vocab) * last;
    const std::vector<float> opening(first, first + n_vocab);
    const float opening_norm = normal(opening.data());
    const size_t wanted = std::min(found.size(), size_t(pinned) + 6);
    for (size_t i = 0; i < wanted;) {
        batch.n_tokens = 0;
        std::vector<std::pair<size_t, std::vector<whisper_token>>> group;
        const int first_seq = next_seq;
        for (; i < wanted; ++i) {
            std::vector<whisper_token> words;
            for (size_t s = 0; s < found[i].picks.size(); ++s) {
                const auto & t = tokens_of(programs[found[i].program][s].text[found[i].picks[s]]);
                words.insert(words.end(), t.begin(), t.end());
            }
            if (batch.n_tokens && batch.n_tokens + int(words.size()) > together) break;
            whisper_kv_cache_seq_cp(kv, 1, next_seq, -1, -1);
            for (size_t w = 0; w + 1 < words.size(); ++w) {
                const int b = batch.n_tokens++;
                batch.token[b] = words[w]; batch.pos[b] = int(head.size() + w);
                batch.n_seq_id[b] = 1; batch.seq_id[b][0] = next_seq; batch.logits[b] = 1;
            }
            ++next_seq;
            group.push_back({i, std::move(words)});
        }
        if (batch.n_tokens && !whisper_decode_internal(*ctx, *state, batch, n_threads, false, nullptr, nullptr)) return fail(-4);
        int b = 0;
        for (const auto & g : group) {
            float prior_score = opening[g.second[0]] - opening_norm;
            for (size_t w = 0; w + 1 < g.second.size(); ++w, ++b) {
                const float * l = state->logits.data() + size_t(n_vocab) * b;
                prior_score += l[g.second[w + 1]] - normal(l);
            }
            found[g.first].prior = prior_score;
        }
        for (int q = first_seq; q < next_seq; ++q) whisper_kv_cache_seq_rm(kv, q, -1, -1);
    }
    clean();
    return 0;
}
