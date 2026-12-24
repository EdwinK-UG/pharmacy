# The voice engine for the phone app: a library for each kind of processor, or (on the build
# computer) a small program that checks it. The engine, its pinned source and its patches are ../.
cmake_minimum_required(VERSION 3.20)
project(DawaVoiceAndroid LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
set(VOICE_LIBRARY "dawa_voice" CACHE STRING "Name of the library for this processor")
add_subdirectory(${CMAKE_CURRENT_SOURCE_DIR}/.. voice EXCLUDE_FROM_ALL)
include(FetchContent)
FetchContent_GetProperties(whisper_src SOURCE_DIR whisper)
# A reading that is no longer needed ends at once (engine.cpp).
target_compile_definitions(whisper PRIVATE ggml_backend_sched_graph_compute=dawa_voice_compute)
if(ANDROID)
  add_library(phone SHARED engine.cpp jni.cpp)
  set_target_properties(phone PROPERTIES OUTPUT_NAME ${VOICE_LIBRARY})
  # Phones with 16 KB memory pages need this. Symbols of whisper.cpp stay inside.
  target_link_options(phone PRIVATE -Wl,-z,max-page-size=16384 -Wl,--exclude-libs,ALL -Wl,--gc-sections -s)
else()
  add_executable(phone engine.cpp check.cpp)
  set_target_properties(phone PROPERTIES OUTPUT_NAME voice-check)
endif()
# Before the real httplib.h, which only the program for computers uses.
target_include_directories(phone BEFORE PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
target_include_directories(phone PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/.. ${whisper}/examples)
target_link_libraries(phone PRIVATE whisper)
