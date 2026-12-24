// Sends one recording through the phone's engine on the build computer, as the page does:
// voice-check <model> <narrow|wide> <16 kHz mono 16-bit samples> <words after the name> <name in stock>...
// and compares the model's numbers in both formats (wide.h): voice-check <model> numbers
#include "engine.h"
#include "json.hpp"
#include "wide.h"
#include <ggml.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <fcntl.h>
#include <fstream>
#include <iterator>
#include <map>
#include <random>
#include <thread>
#include <vector>
#include <sys/resource.h>
#include <sys/stat.h>

static int problem(const char * what) {
    fprintf(stderr, "voice-check: %s\n", what);
    return 1;
}

// The numbers of one row, as whisper.cpp itself understands them.
static std::vector<float> numbers(ggml_type type, const std::vector<uint8_t> & bytes) {
    std::vector<float> out(bytes.size() / ggml_type_size(type) * size_t(ggml_blck_size(type)));
    if (type == GGML_TYPE_F32) memcpy(out.data(), bytes.data(), bytes.size());
    else ggml_get_type_traits(type)->to_float(bytes.data(), out.data(), int64_t(out.size()));
    return out;
}
static bool same(const std::vector<float> & a, const std::vector<float> & b) {
    return a.size() == b.size() && !memcmp(a.data(), b.data(), a.size() * sizeof(float));
}

// Reads a model in the pieces whisper.cpp asks for. Whether it was whole.
static bool loads(WideModel & model) {
    std::vector<char> bytes;
    const auto take = [&](size_t size) {
        bytes.resize(size);
        return model.read(bytes.data(), size) == size;
    };
    const auto number = [&](size_t at = 0) {
        int32_t value = 0;
        if (bytes.size() >= at + 4) memcpy(&value, &bytes[at], 4);
        return value;
    };
    take(48);
    take(8);
    take(size_t(number(0) * number(4) * 4));
    take(4);
    for (int words = number(); words > 0 && take(4) && take(size_t(number())); --words) {}
    while (take(12)) {
        const int dimensions = number(0), name = number(4), type = number(8);
        int64_t count = 1;
        for (int i = 0; i < dimensions && take(4); ++i) count *= number();
        if (!take(size_t(name)) || !take(ggml_row_size(ggml_type(type), count))) break;
    }
    return model.whole();
}

static int compare(const char * path) {
    // Every value at every place, with scales of either sign.
    std::mt19937 random(1);
    std::vector<uint8_t> narrow(NARROW_BLOCK * 100000), wide(WIDE_BLOCK * 100000);
    for (auto & byte : narrow) byte = uint8_t(random());
    for (size_t i = 1; i < narrow.size(); i += NARROW_BLOCK) narrow[i] = uint8_t(narrow[i] % 2 ? 0x2c : 0xac);
    widen(narrow.data(), wide.data(), 100000);
    if (!same(numbers(GGML_TYPE_Q5_0, narrow), numbers(GGML_TYPE_Q8_0, wide))) return problem("a number changed");
    std::map<std::pair<size_t, int>, bool> seen;
    for (size_t i = 0; i < wide.size(); ++i)
        if (i % WIDE_BLOCK > 1) seen[{ i % WIDE_BLOCK, int8_t(wide[i]) }] = true;
    if (seen.size() != 32 * 32) return problem("not every number was tried");

    // The model itself, read once as it is and once as the engine reads it.
    std::ifstream first(path, std::ios::binary), second(path, std::ios::binary);
    const auto from = [](std::ifstream & file) {
        return [&file](void * out, size_t size) { return size_t(file.read(static_cast<char *>(out), std::streamsize(size)).gcount()); };
    };
    const auto file = from(first);
    WideModel model(from(second));
    const auto take = [&](size_t size, bool widened) {
        std::vector<uint8_t> bytes(size);
        bytes.resize(widened ? model.read(bytes.data(), size) : file(bytes.data(), size));
        return bytes;
    };
    const auto number = [](const std::vector<uint8_t> & bytes, size_t at) {
        int32_t value = -1;
        if (bytes.size() >= at + 4) memcpy(&value, &bytes[at], 4);
        return value;
    };
    // The same bytes in both. Only the format's own number differs.
    const auto next = [&](size_t size, int at = -1, int32_t was = 0, int32_t is = 0) {
        const auto a = take(size, false);
        auto b = take(size, true);
        if (at >= 0 && number(a, size_t(at)) == was) {
            if (number(b, size_t(at)) != is) return std::vector<uint8_t>();
            memcpy(&b[size_t(at)], &was, 4);
        }
        return a == b && a.size() == size ? a : std::vector<uint8_t>();
    };
    if (next(48, 44, 2008, 2007).empty()) return problem("the model begins differently");
    const auto filters = next(8);
    if (next(size_t(number(filters, 0)) * size_t(number(filters, 4)) * 4).empty()) return problem("the filters differ");
    for (int words = number(next(4), 0); words > 0; --words) {
        const auto length = number(next(4), 0);
        if (length < 0 || (length && next(size_t(length)).empty())) return problem("a word differs");
    }
    size_t parts = 0, widened = 0, bytes = 0;
    for (;;) {
        const auto a = take(12, false), b = take(12, true);
        if (a.empty() && b.empty()) break;
        const int type = number(a, 8), other = number(b, 8);
        if (number(a, 0) != number(b, 0) || number(a, 4) != number(b, 4) || other != (type == GGML_TYPE_Q5_0 ? int(GGML_TYPE_Q8_0) : type))
            return problem("a part has another form");
        const auto sizes = next(size_t(number(a, 0)) * 4);
        size_t count = 1;
        for (size_t i = 0; i < sizes.size(); i += 4) count *= size_t(number(sizes, i));
        if (sizes.empty() || next(size_t(number(a, 4))).empty()) return problem("a part has another name");
        // Row by row, so this needs little memory.
        const auto row = size_t(number(sizes, 0));
        for (size_t done = 0; done < count; done += row) {
            const auto x = take(ggml_row_size(ggml_type(type), int64_t(row)), false);
            const auto y = take(ggml_row_size(ggml_type(other), int64_t(row)), true);
            bytes += y.size();
            if (x.empty() || !same(numbers(ggml_type(type), x), numbers(ggml_type(other), y))) return problem("a number of the model changed");
        }
        ++parts;
        widened += type != other;
    }
    if (!model.whole() || !first.eof() || !widened) return problem("the model was not read to its end");

    // A damaged file is noticed: cut off in the words, in the numbers, and one byte before its end.
    first.clear();
    first.seekg(0, std::ios::end);
    const auto length = size_t(first.tellg());
    for (const size_t cut : { size_t(300000), length / 2, length - 1, length }) {
        std::ifstream part(path, std::ios::binary);
        auto left = cut;
        WideModel damaged([&, read = from(part)](void * out, size_t size) {
            const auto got = read(out, std::min(size, left));
            left -= got;
            return got;
        });
        if (loads(damaged) != (cut == length)) return problem("a damaged model was not noticed");
    }

    // Phones sold with 4 GB, 4 GB and busy, and 3 GB. Without an answer from Android: as in the file.
    if (!room_for_wide("MemTotal:        3737464 kB\nMemFree:  90000 kB\nMemAvailable:    1500000 kB\n") ||
        room_for_wide("MemTotal:        3737464 kB\nMemFree:  90000 kB\nMemAvailable:     700000 kB\n") ||
        room_for_wide("MemTotal:        2911000 kB\nMemFree:  90000 kB\nMemAvailable:    1500000 kB\n") || room_for_wide(""))
        return problem("the wrong phones get the larger model");
    printf("%s\n", nlohmann::json({ { "parts", parts }, { "widened", widened }, { "modelMB", bytes / 1000000 } }).dump().c_str());
    return 0;
}

static int check(int argc, char ** argv) {
    if (argc == 3 && std::string(argv[2]) == "numbers") return compare(argv[1]);
    if (argc < 6) return problem("usage: voice-check model narrow|wide samples words-after name...");
    const std::string room = argv[2];
    const int file = open(argv[1], O_RDONLY);
    struct stat info {};
    if (file < 0 || fstat(file, &info)) return problem("no model");
    voice_start(file, 0, info.st_size);
    const auto ready = voice_ask("/ready", room, "");
    if (ready.status != 200 || ready.body != "dawa-native-1" || !ready.search || !ready.stop) return problem("not ready");
    if (voice_ask("/elsewhere", room, "").status != 404) return problem("an unknown call was answered");
    if (voice_ask("/orders", room, "x").status != 400) return problem("a broken recording was taken");

    std::ifstream in(argv[3], std::ios::binary);
    const std::string samples((std::istreambuf_iterator<char>(in)), {});
    const auto ms = [](auto a, auto b) { return (long long) std::chrono::duration_cast<std::chrono::milliseconds>(b - a).count(); };
    const auto began = std::chrono::steady_clock::now();
    const auto heard = voice_ask("/orders", room, samples);
    if (heard.status != 200) return problem("the recording was not read");
    if (voice_wide() != (room == "wide")) return problem("the model was loaded in the other format");
    const auto order = nlohmann::json::parse(heard.body);
    const int take = order.at("take");
    const auto first = ms(began, std::chrono::steady_clock::now());

    using nlohmann::json;
    const auto slot = [](std::vector<std::string> texts) { return json{ { "t", texts } }; };
    std::vector<std::string> names, stock;
    for (int i = 5; i < argc; ++i) {
        names.push_back(argv[i]);
        stock.push_back(std::string(" ") + argv[i] + argv[4]);
    }
    // Every name in stock in the spoken order, next to the words first heard, as the page asks it.
    json query = { { "take", take }, { "before", "" }, { "names", names }, { "pinned", 1 },
        { "end", true }, { "prior", false } };
    query["programs"] = json::array({ json::array({ slot(stock) }),
        json::array({ slot({ order.at("text").get<std::string>() }) }) });
    const auto asked = std::chrono::steady_clock::now();
    const auto found = voice_ask("/orders/search", "", query.dump());
    auto stock_time = ms(asked, std::chrono::steady_clock::now());
    if (found.status != 200) return problem("the stock check did not run");
    // The best of three counts here too.
    for (int i = 0; i < 2; ++i) {
        const auto again = std::chrono::steady_clock::now();
        if (voice_ask("/orders/search", "", query.dump()).body != found.body) return problem("the same stock check came out differently");
        stock_time = std::min(stock_time, ms(again, std::chrono::steady_clock::now()));
    }
    const auto paths = json::parse(found.body).at("paths");
    if (paths.empty()) return problem("the stock check found nothing");
    query["take"] = take + 1;
    if (voice_ask("/orders/search", "", query.dump()).status != 409) return problem("an old recording was searched");
    const auto time = voice_ask("/orders/time", "", json{ { "take", take }, { "before", order.at("text") } }.dump());
    if (time.status != 200) return problem("no time was found");

    // More was said: the page drops the reading that is going on, and the next one works as before.
    long long fastest = 0;
    const auto same = [&] {
        const auto started = std::chrono::steady_clock::now();
        const auto next = voice_ask("/orders", room, samples);
        const auto time = ms(started, std::chrono::steady_clock::now());
        fastest = fastest ? std::min(fastest, time) : time;
        return next.status == 200 && json::parse(next.body).at("text") == order.at("text");
    };
    if (!same()) return problem("the same recording was read differently");
    const long long whole = fastest;
    // Stopped after a tenth of its time, a reading must not go on to the end of its longest stage.
    // A busy computer can be late once, so the best of three counts.
    long long part = whole;
    for (int i = 0; i < 3; ++i) {
        std::atomic<int> status{ 0 };
        const auto started = std::chrono::steady_clock::now();
        std::thread reading([&] { status = voice_ask("/orders", room, samples).status; });
        std::this_thread::sleep_for(std::chrono::milliseconds(whole / 10));
        const int stop = voice_ask("/orders/stop", "", "").status;
        reading.join();
        if (stop != 204) return problem("the engine cannot be told to stop");
        if (status == 409) part = std::min(part, ms(started, std::chrono::steady_clock::now()));
        if (!same()) return problem("the reading after a dropped one was different");
    }
    if (part > whole * 3 / 10) {
        fprintf(stderr, "A reading takes %lld ms. Stopped after a tenth, it took %lld ms.\n", whole, part);
        return problem("a reading could not be dropped");
    }

    const json * best = nullptr;
    for (const auto & path : paths)
        if (path.at("p") == 0 && (!best || path.at("t").get<float>() > best->at("t").get<float>())) best = &path;
    if (!best) return problem("no name in stock was scored");
    rusage used {};
    getrusage(RUSAGE_SELF, &used);
#ifdef __APPLE__
    const long megabytes = used.ru_maxrss / 1000000;
#else
    const long megabytes = used.ru_maxrss / 1000;
#endif
    const json result = { { "text", order.at("text") }, { "best", names.at(best->at("k").at(0).get<size_t>()) },
        { "end", json::parse(time.body).at("at") }, { "firstMs", first },
        { "readMs", fastest }, { "stockMs", stock_time }, { "droppedMs", part },
        { "peakMB", megabytes } };
    printf("%s\n", result.dump().c_str());
    return 0;
}

// The engine's own thread never ends, and on Linux an ordinary exit waits for it for ever. The app does
// not end this way: Android ends the engine's process.
int main(int argc, char ** argv) {
    const int status = check(argc, argv);
    fflush(stdout);
    std::_Exit(status);
}
