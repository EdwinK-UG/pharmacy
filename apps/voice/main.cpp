#include "httplib.h"
#include "json.hpp"
#include <whisper.h>
#include <mutex>
#include <set>
#include <cmath>
#include <cstring>
#ifdef _WIN32
#include <windows.h>
#include <thread>
#endif
using namespace httplib;
int main(int argc,char**argv){
#ifdef _WIN32
 // Exercise the same mapped weights and CPU graph before packaging.
 if(argc==2 && std::string(argv[1])=="--check-model"){
   auto cp=whisper_context_default_params();
   cp.use_gpu=false;cp.flash_attn=true;
   auto test=whisper_init_from_file_with_params_no_state("small.meta",cp);
   if(!test)return 2;
   auto opt=whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
   opt.n_threads=4;opt.audio_ctx=300;opt.language="en";
   opt.no_timestamps=true;opt.temperature_inc=0;opt.greedy.best_of=1;
   std::vector<float> silence(16000,0.0f);
   int status=whisper_full(test,opt,silence.data(),int(silence.size()));
   whisper_free(test);
   return status==0?0:3;
 }
 // Release the installed executable and model even if the updater terminates the shell.
 if(argc!=3)return 1;
 HANDLE parent=OpenProcess(SYNCHRONIZE,FALSE,static_cast<DWORD>(std::stoul(argv[2])));
 if(!parent)return 1;
 std::thread([parent]{
   WaitForSingleObject(parent,INFINITE);
   CloseHandle(parent);
   ExitProcess(0);
 }).detach();
#else
 if(argc!=2)return 1;
#endif
 Server server;
 std::mutex gate;
 whisper_context* ctx=nullptr;
 const std::set<std::string> origins={"https://app.dawatill.app","https://feature-voice-sale.pharmacy-64p.pages.dev","https://dev-phase-1.pharmacy-64p.pages.dev","https://staging.dawatill.app","http://tauri.localhost","https://tauri.localhost","http://127.0.0.1:4186","http://localhost:5173"};
 server.set_payload_max_length(16000*2*91);
 server.set_pre_routing_handler([&](const Request&r,Response&s){
 auto o=r.get_header_value("Origin");
 if(!origins.count(o)||r.get_header_value("Host")!="127.0.0.1:18796"){
 s.status=403;return Server::HandlerResponse::Handled;}
 s.set_header("Access-Control-Allow-Origin",o);
 s.set_header("Cache-Control","no-store");
 s.set_header("Access-Control-Allow-Private-Network","true");
 s.set_header("Access-Control-Allow-Headers","Content-Type, X-Dawa-Hint");
 s.set_header("Access-Control-Allow-Methods","POST, GET, OPTIONS");
 if(r.method=="OPTIONS"){s.status=204;return Server::HandlerResponse::Handled;}
 return Server::HandlerResponse::Unhandled;
 });
 server.Get("/ready",[](const Request&,Response&s){s.set_content("dawa-native-1","text/plain");});
 server.Post(R"(/orders(?:/plain|/strength|/hint)?)",[&](const Request&r,Response&s){
 if(r.get_header_value("Content-Type")!="application/octet-stream"||r.body.size()%2||r.body.size()<6400){s.status=400;return;}
 std::unique_lock<std::mutex> lock(gate,std::try_to_lock);
 if(!lock){s.status=429;return;}
 if(!ctx){
 auto cp=whisper_context_default_params();cp.use_gpu=false;cp.flash_attn=true;
 ctx=whisper_init_from_file_with_params_no_state(argv[1],cp);
 if(!ctx){s.status=503;return;}
 }
 std::vector<float>x(r.body.size()/2);
 for(size_t i=0;i<x.size();i++){int16_t v;memcpy(&v,&r.body[i*2],2);x[i]=v/32768.f;}
 auto p=whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
 p.n_threads=4;p.language="en";p.no_context=true;p.print_progress=false;p.print_realtime=false;p.print_timestamps=false;
 p.no_timestamps=true;p.greedy.best_of=1;p.temperature_inc=0;p.temperature=0;
 p.initial_prompt="Pharmacy orders. Tablets, capsules, bottles, strips, vials, tubes, inhalers and sachets.";
 // Encoder windows use 50 frames per second. Retain context for quiet final syllables.
 p.audio_ctx=std::min(1500,std::max(300,int((x.size()+319)/320)+64));
 if(r.path=="/orders/plain")p.initial_prompt="";
 std::string hint;
 if(r.path=="/orders/strength"){
  p.audio_ctx=std::min(1500,std::max(300,int((x.size()+319)/320)+128));
  p.initial_prompt="Pharmacy orders. Tablets, capsules, strips, bottles and tubes. Strengths in mg, mcg, mg per 5 mL and percent. Write decimal numbers in digits.";
 }
 if(r.path=="/orders/hint"){
  hint=r.get_header_value("X-Dawa-Hint");
  if(hint.empty()||hint.size()>200||hint.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ .,-")!=std::string::npos){s.status=400;return;}
  p.initial_prompt=hint.c_str();
 }
 if(whisper_full(ctx,p,x.data(),int(x.size()))){s.status=500;return;}
 std::string result;
 for(int i=0;i<whisper_full_n_segments(ctx);++i)result+=whisper_full_get_segment_text(ctx,i);
 s.set_content(nlohmann::json({{"text",result}}).dump(),"application/json");
 });
 bool ok=server.listen("127.0.0.1",18796);
 if(ctx)whisper_free(ctx);
 return ok?0:1;
}
