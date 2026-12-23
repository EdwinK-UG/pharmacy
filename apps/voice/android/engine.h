#pragma once
// The voice engine as the phone app calls it.
#include <cstdint>
#include <string>

struct VoiceAnswer {
    int status;
    bool search; // Rechecks against stock are available (the X-Dawa-Search header of /ready).
    std::string body;
};

// Starts the engine for this process with the model at `offset` in an open file (the APK). The model
// itself is read when the first recording starts. Call once. The file must stay open.
void voice_start(int file, int64_t offset, int64_t length);
// One call of the page: /ready, /orders..., /orders/time or /orders/search. Waits for the answer.
VoiceAnswer voice_ask(const std::string & path, const std::string & hint, std::string body);
