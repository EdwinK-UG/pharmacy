#pragma once
#include <atomic>
#include <vector>
#include "whisper.h"
// Like whisper_full, but ends as soon as `dropped` is set. Only one reading runs at a time.
int read_unless_dropped(whisper_context*ctx,const whisper_full_params&params,const std::vector<float>&samples,std::atomic<bool>&dropped);
