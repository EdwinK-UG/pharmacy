#pragma once
// The voice engine as the phone app calls it.
#include <cstdint>
#include <string>

struct VoiceAnswer {
    int status;
    bool search; // Rechecks against stock are available (the X-Dawa-Search header of /ready).
    bool stop;   // A reading that is no longer needed can be dropped (the X-Dawa-Stop header).
    std::string body;
};

// Starts the engine for this process with the model at `offset` in an open file (the APK). The model
// itself is read when the first recording starts. Call once. The file must stay open.
void voice_start(int file, int64_t offset, int64_t length);
// One call of the page: /ready, /orders..., /orders/time, /orders/search or /orders/stop. Waits for
// the answer. /orders/stop is meant to come from another thread while a recording is read.
// `hint` belongs to /orders/hint. With /ready and /orders it can say how the model is kept in memory when
// it is loaded next: "narrow", "wide" (wide.h), or nothing to let the phone's memory decide.
VoiceAnswer voice_ask(const std::string & path, const std::string & hint, std::string body);
// Whether the model that was loaded last is a wide one.
bool voice_wide();
