// Sends one recording through the phone's engine on the build computer, as the page does:
// voice-check <model> <16 kHz mono 16-bit samples> <words after the name> <name in stock>...
#include "engine.h"
#include "json.hpp"
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <fcntl.h>
#include <fstream>
#include <iterator>
#include <vector>
#include <sys/resource.h>
#include <sys/stat.h>

static int problem(const char * what) {
    fprintf(stderr, "voice-check: %s\n", what);
    return 1;
}

static int check(int argc, char ** argv) {
    if (argc < 5) return problem("usage: voice-check model samples words-after name...");
    const int file = open(argv[1], O_RDONLY);
    struct stat info {};
    if (file < 0 || fstat(file, &info)) return problem("no model");
    voice_start(file, 0, info.st_size);
    const auto ready = voice_ask("/ready", "", "");
    if (ready.status != 200 || ready.body != "dawa-native-1" || !ready.search) return problem("not ready");
    if (voice_ask("/elsewhere", "", "").status != 404) return problem("an unknown call was answered");
    if (voice_ask("/orders", "", "x").status != 400) return problem("a broken recording was taken");

    std::ifstream in(argv[2], std::ios::binary);
    const std::string samples((std::istreambuf_iterator<char>(in)), {});
    const auto began = std::chrono::steady_clock::now();
    const auto heard = voice_ask("/orders", "", samples);
    if (heard.status != 200) return problem("the recording was not read");
    const auto order = nlohmann::json::parse(heard.body);
    const int take = order.at("take");
    const auto read = std::chrono::steady_clock::now();

    using nlohmann::json;
    const auto slot = [](std::vector<std::string> texts) { return json{ { "t", texts } }; };
    std::vector<std::string> names, stock;
    for (int i = 4; i < argc; ++i) {
        names.push_back(argv[i]);
        stock.push_back(std::string(" ") + argv[i] + argv[3]);
    }
    // Every name in stock in the spoken order, next to the words first heard, as the page asks it.
    json query = { { "take", take }, { "before", "" }, { "names", names }, { "pinned", 1 },
        { "end", true }, { "prior", false } };
    query["programs"] = json::array({ json::array({ slot(stock) }),
        json::array({ slot({ order.at("text").get<std::string>() }) }) });
    const auto found = voice_ask("/orders/search", "", query.dump());
    if (found.status != 200) return problem("the stock check did not run");
    const auto paths = json::parse(found.body).at("paths");
    if (paths.empty()) return problem("the stock check found nothing");
    query["take"] = take + 1;
    if (voice_ask("/orders/search", "", query.dump()).status != 409) return problem("an old recording was searched");
    const auto time = voice_ask("/orders/time", "", json{ { "take", take }, { "before", order.at("text") } }.dump());
    if (time.status != 200) return problem("no time was found");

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
    const auto ms = [](auto a, auto b) { return (long long) std::chrono::duration_cast<std::chrono::milliseconds>(b - a).count(); };
    const json result = { { "text", order.at("text") }, { "best", names.at(best->at("k").at(0).get<size_t>()) },
        { "end", json::parse(time.body).at("at") }, { "readMs", ms(began, read) },
        { "stockMs", ms(read, std::chrono::steady_clock::now()) }, { "peakMB", megabytes } };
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
