// The same program as on a computer (../main.cpp), built into the phone app: every route, limit and
// recheck is that file. Three things differ. Calls arrive through ./httplib.h instead of a local port,
// the model is read straight from the installed APK, so no second copy of it is stored, and a reading
// that is no longer needed ends at once.
#include "engine.h"
#include <unistd.h>
#include <ggml-backend.h>
#include <whisper.h>

namespace {
struct Model {
    int file = -1;
    int64_t offset = 0, length = 0, at = 0;
} model;

whisper_context * model_in_apk(const char *, whisper_context_params params) {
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

// Whether the reading that is going on is still wanted. Only one runs at a time (../main.cpp).
ggml_abort_callback unwanted = nullptr;
void * unwanted_data = nullptr;

int read_while_wanted(whisper_context * ctx, whisper_full_params params, const float * samples, int count) {
    unwanted = params.abort_callback;
    unwanted_data = params.abort_callback_user_data;
    const int status = whisper_full(ctx, params, samples, count);
    unwanted = nullptr;
    return status;
}
}

// whisper.cpp looks for that only between its stages, and the first one is most of a reading: seconds
// on a phone, in which the next reading waits. It calls this instead (CMakeLists.txt), so the
// processor looks between any two steps.
extern "C" enum ggml_status dawa_voice_compute(ggml_backend_sched_t sched, ggml_cgraph * graph) {
    for (int i = 0; i < ggml_backend_sched_get_n_backends(sched); ++i) {
        const auto backend = ggml_backend_sched_get_backend(sched, i);
        const auto device = ggml_backend_get_device(backend);
        const auto set = !device ? nullptr : reinterpret_cast<ggml_backend_set_abort_callback_t>(
            ggml_backend_reg_get_proc_address(ggml_backend_dev_backend_reg(device), "ggml_backend_set_abort_callback"));
        if (set) set(backend, unwanted, unwanted_data);
    }
    return ggml_backend_sched_graph_compute(sched, graph);
}

#define whisper_full read_while_wanted
#define whisper_init_from_file_with_params_no_state model_in_apk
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
    const auto can = [&answer](const char * what) {
        const auto found = answer.headers.find(what);
        return found != answer.headers.end() && found->second == "1";
    };
    return { answer.status, can("X-Dawa-Search"), can("X-Dawa-Stop"), answer.body };
}
