// VoiceService.kt calls these. The answer is one status number, what the engine can do and the text.
#include "engine.h"
#include <jni.h>

extern "C" JNIEXPORT void JNICALL Java_ug_dawa_pharmacy_pos_VoiceService_start(
    JNIEnv *, jobject, jint file, jlong offset, jlong length) {
    voice_start(file, offset, length);
}

static std::string bytes(JNIEnv * env, jbyteArray from) {
    std::string out(size_t(env->GetArrayLength(from)), '\0');
    env->GetByteArrayRegion(from, 0, jsize(out.size()), reinterpret_cast<jbyte *>(&out[0]));
    return out;
}

extern "C" JNIEXPORT jbyteArray JNICALL Java_ug_dawa_pharmacy_pos_VoiceService_ask(
    JNIEnv * env, jobject, jbyteArray path, jbyteArray hint, jbyteArray body) {
    const auto answer = voice_ask(bytes(env, path), bytes(env, hint), bytes(env, body));
    std::string out;
    out += char(answer.status >> 8);
    out += char(answer.status & 255);
    out += char((answer.search ? 1 : 0) | (answer.stop ? 2 : 0));
    out += answer.body;
    const auto result = env->NewByteArray(jsize(out.size()));
    if (result) env->SetByteArrayRegion(result, 0, jsize(out.size()), reinterpret_cast<const jbyte *>(out.data()));
    return result;
}
