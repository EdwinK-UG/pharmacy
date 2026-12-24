// Ends a reading that is no longer wanted at once. whisper.cpp looks for that only between its
// stages, and the first one is most of a reading: seconds on a slow processor, in which the next
// reading waits. It computes through this instead (CMakeLists.txt), so the processor looks between
// any two steps. The graphics chip has no such check and is fast enough without.
#undef ggml_backend_sched_graph_compute
#include "drop.h"
#include "ggml-backend.h"

static std::atomic<bool>*unwanted=nullptr;
static bool is_unwanted(void*){return unwanted->load();}

extern "C" enum ggml_status dawa_voice_compute(ggml_backend_sched_t sched,ggml_cgraph*graph){
 for(int i=0;i<ggml_backend_sched_get_n_backends(sched);++i){
  const auto backend=ggml_backend_sched_get_backend(sched,i);
  const auto device=ggml_backend_get_device(backend);
  const auto set=!device?nullptr:reinterpret_cast<ggml_backend_set_abort_callback_t>(
   ggml_backend_reg_get_proc_address(ggml_backend_dev_backend_reg(device),"ggml_backend_set_abort_callback"));
  // Rechecks compute here too, and nothing may drop those.
  if(set)set(backend,unwanted?is_unwanted:nullptr,nullptr);
 }
 return ggml_backend_sched_graph_compute(sched,graph);
}

int read_unless_dropped(whisper_context*ctx,const whisper_full_params&params,const std::vector<float>&samples,std::atomic<bool>&dropped){
 unwanted=&dropped;
 const int status=whisper_full(ctx,params,samples.data(),int(samples.size()));
 unwanted=nullptr;
 return status;
}
