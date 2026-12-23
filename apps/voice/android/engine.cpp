// The same program as on a computer (../main.cpp), built into the phone app: every route, limit and
// recheck is that file. Two things differ. Calls arrive through ./httplib.h instead of a local port,
// and the model is read straight from the installed APK, so no second copy of it is stored.
#include "engine.h"
#include <unistd.h>
#include <whisper.h>

namespace {
struct Model {
    int file = -1;
    int64_t offset = 0, length = 0, at = 0;
} model;

whisper_context * open_model(const char *, whisper_context_params params) {
    if (model.file < 0) return nullptr;
    model.at = 0;
    whisper_model_loader loader = {};
    loader.context = &model;
    loader.read = [](void * from, void * out, size_t size) -> size_t {
        auto & m = *static_cast<Model *>(from);
        size_t done = 0;
        while (done < size && m.at < m.length) {
            const auto want = std::min<int64_t>(int64_t(size - done), m.length - m.at);
            const auto got = pread(m.file, static_cast<char *>(out) + done, size_t(want), off_t(m.offset + m.at));
            if (got <= 0) break;
            done += size_t(got);
            m.at += got;
        }
        return done;
    };
    loader.eof = [](void * from) {
        const auto & m = *static_cast<Model *>(from);
        return m.at >= m.length;
    };
    loader.close = [](void *) {};
    return whisper_init_with_params_no_state(&loader, params);
}
}

#define whisper_init_from_file_with_params_no_state open_model
#define main voice_main
#include "../main.cpp"
#undef main

void voice_start(int file, int64_t offset, int64_t length) {
    model = { file, offset, length, 0 };
    std::thread([] {
        static char name[] = "dawa-voice", unused[] = "in the APK";
        static char * arguments[] = { name, unused, nullptr };
        voice_main(2, arguments);
    }).detach();
}

VoiceAnswer voice_ask(const std::string & path, const std::string & hint, std::string body) {
    Request request;
    request.method = path == "/ready" ? "GET" : "POST";
    request.path = path;
    request.headers = {
        { "Host", "127.0.0.1:18796" },
        { "Origin", "http://tauri.localhost" },
        { "Content-Type", path == "/orders/search" || path == "/orders/time" ? "application/json" : "application/octet-stream" },
    };
    if (!hint.empty()) request.headers["X-Dawa-Hint"] = hint;
    request.body = std::move(body);
    const auto answer = Server::ask(request);
    const auto search = answer.headers.find("X-Dawa-Search");
    return { answer.status, search != answer.headers.end() && search->second == "1", answer.body };
}
