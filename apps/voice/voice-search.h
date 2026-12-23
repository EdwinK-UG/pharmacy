#pragma once
// Rechecks one order against the recording that whisper_full just read.
// Not thread safe. The helper serializes every call.
#include <string>
#include <vector>
struct whisper_context;

// One position in an order. Each allowed text has an optional bias of at most zero.
struct whisper_voice_slot { std::vector<std::string> text; std::vector<float> bias; };
using whisper_voice_program = std::vector<whisper_voice_slot>;
struct whisper_voice_path { float acoustic; float total; int program; std::vector<int> picks;
    // Score of the same words without the recording. Above zero when not measured.
    float prior = 1; };

// Forget the last recording. Call before every whisper_full.
void whisper_voice_drop();
// Retain the last recording. Call after a greedy whisper_full of at most 30 seconds.
bool whisper_voice_keep(whisper_context * ctx, const std::string & prompt);
// Seconds from the start of the recording to the end of the given opening words, or -1.
float whisper_voice_time(whisper_context * ctx, const std::string & prompt, const std::string & before, int threads);
// Score every path through the programs as a complete reading, so results are directly
// comparable. The last `pinned` programs hold one text per slot and are never pruned.
// With `prior` the best paths are scored again with the recording left out.
int whisper_voice_search(whisper_context * ctx, const std::string & prompt, const std::string & before,
    const std::vector<whisper_voice_program> & programs, int pinned, bool end, bool prior, int threads,
    std::vector<whisper_voice_path> & found);
