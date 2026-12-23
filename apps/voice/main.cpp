#include "httplib.h"
#include "json.hpp"
#include <whisper.h>
#include "voice-search.h"
#include <atomic>
#include <chrono>
#include <mutex>
#include <thread>
#include <stdexcept>
#include <set>
#include <cmath>
#include <cstring>
#ifdef _WIN32
#include <windows.h>
#endif
using namespace httplib;
using nlohmann::json;
static const char* const vocabulary="Pharmacy orders. Tablets, capsules, bottles, strips, vials, tubes, inhalers and sachets.";
// Seconds without a request after which the model is released.
static const long long rest=600;
// Bounds for one order. A larger request is a mistake, not a bigger stock.
static std::string words(const json&v,size_t limit){
 auto s=v.get<std::string>();
 if(s.size()>limit)throw std::length_error("text");
 for(unsigned char c:s)if(c<32)throw std::invalid_argument("text");
 return s;
}
static std::vector<whisper_voice_program> programs(const json&v){
 std::vector<whisper_voice_program> out;size_t total=0;
 if(!v.is_array()||v.empty()||v.size()>12)throw std::length_error("programs");
 for(const auto&p:v){
  if(!p.is_array()||p.empty()||p.size()>4)throw std::length_error("slots");
  whisper_voice_program program;
  for(const auto&z:p){
   whisper_voice_slot slot;const auto&t=z.at("t");
   if(!t.is_array()||t.empty()||(total+=t.size())>8000)throw std::length_error("texts");
   for(const auto&x:t)slot.text.push_back(words(x,400));
   if(z.contains("b"))for(const auto&x:z["b"]){
    float b=x.get<float>();
    if(!std::isfinite(b)||b>0)throw std::invalid_argument("bias");
    slot.bias.push_back(b);
   }
   if(slot.bias.size()>slot.text.size())throw std::length_error("bias");
   program.push_back(std::move(slot));
  }
  out.push_back(std::move(program));
 }
 return out;
}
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
 std::atomic<whisper_context*> ctx{nullptr};
 // The model is loaded when a recording starts and released after a quiet while, so a till that
 // is not using Voice Sale gets the memory back. The gate is held wherever the model is used.
 // Loading has its own lock, so an order that arrives while it loads waits instead of failing.
 std::mutex loading;
 auto load=[&]{
  std::lock_guard<std::mutex> lock(loading);
  if(ctx)return true;
  auto cp=whisper_context_default_params();cp.use_gpu=false;cp.flash_attn=true;
  ctx=whisper_init_from_file_with_params_no_state(argv[1],cp);
  return ctx!=nullptr;
 };
 const auto now=[]{return std::chrono::duration_cast<std::chrono::seconds>(std::chrono::steady_clock::now().time_since_epoch()).count();};
 std::atomic<long long> used{now()};
 std::atomic<bool> warming{false};
 // Number of the recording that can be searched. A later recording replaces it.
 int take=0;bool kept=false;
 const std::set<std::string> origins={"https://app.dawatill.app","https://feature-voice-sale.pharmacy-64p.pages.dev","https://dev-phase-1.pharmacy-64p.pages.dev","https://experiment-voice-stock-accur.pharmacy-64p.pages.dev","https://staging.dawatill.app","http://tauri.localhost","https://tauri.localhost","http://127.0.0.1:4186","http://localhost:5173"};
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
 s.set_header("Access-Control-Max-Age","600");
 if(r.method=="OPTIONS"){s.status=204;return Server::HandlerResponse::Handled;}
 return Server::HandlerResponse::Unhandled;
 });
 server.Get("/ready",[&](const Request&,Response&s){
 used=now();
 // The page asks this when a recording starts. The model is then ready when it ends.
 if(!warming.exchange(true))std::thread([&]{load();warming=false;}).detach();
 // Older pages read only the text. Newer pages use the header to offer rechecks.
 s.set_header("Access-Control-Expose-Headers","X-Dawa-Search");
 s.set_header("X-Dawa-Search","1");
 s.set_content("dawa-native-1","text/plain");});
 server.Post(R"(/orders(?:/plain|/strength|/hint)?)",[&](const Request&r,Response&s){
 if(r.get_header_value("Content-Type")!="application/octet-stream"||r.body.size()%2||r.body.size()<6400){s.status=400;return;}
 std::unique_lock<std::mutex> lock(gate,std::try_to_lock);
 if(!lock){s.status=429;return;}
 used=now();
 if(!load()){s.status=503;return;}
 std::vector<float>x(r.body.size()/2);
 for(size_t i=0;i<x.size();i++){int16_t v;memcpy(&v,&r.body[i*2],2);x[i]=v/32768.f;}
 auto p=whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
 p.n_threads=4;p.language="en";p.no_context=true;p.print_progress=false;p.print_realtime=false;p.print_timestamps=false;
 p.no_timestamps=true;p.greedy.best_of=1;p.temperature_inc=0;p.temperature=0;
 p.initial_prompt=vocabulary;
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
 whisper_voice_drop();kept=false;++take;
 if(whisper_full(ctx,p,x.data(),int(x.size()))){s.status=500;return;}
 kept=r.path=="/orders"&&x.size()<=16000*30&&whisper_voice_keep(ctx,vocabulary);
 std::string result;
 for(int i=0;i<whisper_full_n_segments(ctx);++i)result+=whisper_full_get_segment_text(ctx,i);
 json reply={{"text",result}};
 if(kept)reply["take"]=take;
 s.set_content(reply.dump(),"application/json");
 });
 // Both calls below only read the recording that produced the given take.
 server.Post(R"(/orders/(?:search|time))",[&](const Request&r,Response&s){
 if(r.get_header_value("Content-Type")!="application/json"||r.body.size()>1000000){s.status=400;return;}
 try{
  const auto q=json::parse(r.body);
  const auto before=words(q.at("before"),1500);
  std::unique_lock<std::mutex> lock(gate,std::try_to_lock);
  if(!lock){s.status=429;return;}
  used=now();
  if(!ctx||!kept||q.at("take").get<int>()!=take){s.status=409;return;}
  if(r.path=="/orders/time"){
   const float at=whisper_voice_time(ctx,vocabulary,before,4);
   if(at<0){s.status=422;return;}
   s.set_content(json({{"at",at}}).dump(),"application/json");return;
  }
  std::string prompt=vocabulary;const auto&names=q.at("names");
  if(!names.is_array()||names.size()>12)throw std::length_error("names");
  for(size_t i=0;i<names.size();++i)prompt+=(i?", ":" ")+words(names[i],80);
  if(!names.empty())prompt+=".";
  std::vector<whisper_voice_path> found;
  if(whisper_voice_search(ctx,prompt,before,programs(q.at("programs")),q.at("pinned").get<int>(),q.at("end").get<bool>(),q.at("prior").get<bool>(),4,found)){s.status=422;return;}
  json paths=json::array();
  for(const auto&v:found){
   paths.push_back({{"a",v.acoustic},{"t",v.total},{"p",v.program},{"k",v.picks}});
   if(v.prior<=0)paths.back()["l"]=v.prior;
  }
  s.set_content(json({{"paths",paths}}).dump(),"application/json");
 }catch(const std::exception&){s.status=400;}
 });
 std::thread([&]{
  for(;;){
   std::this_thread::sleep_for(std::chrono::seconds(15));
   if(now()-used<rest)continue;
   std::unique_lock<std::mutex> lock(gate,std::try_to_lock);
   if(!lock)continue;
   std::lock_guard<std::mutex> loaded(loading);
   if(!ctx||now()-used<rest)continue;
   whisper_voice_drop();kept=false;
   whisper_free(ctx);ctx=nullptr;
  }
 }).detach();
 bool ok=server.listen("127.0.0.1",18796);
 if(ctx)whisper_free(ctx);
 return ok?0:1;
}
