// The bridge between the app and Node.
//
// Android will not let an app execute a binary from its own storage, so the
// relay does not run as a program here: Node is a library the app loads, and
// this file is the whole of the seam — arguments in, output out, and one call
// to `node::Start` that does not return until the relay is stopped.

#include <jni.h>

#include <android/log.h>
#include <pthread.h>
#include <unistd.h>

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "node.h"

#define LOG_TAG "VeyraNode"

namespace {

// Node prints progress and failures to stdout and stderr. On a phone there is
// no console to read, so both are piped into a file the app can show and tail.
int outputPipe[2] = {-1, -1};
FILE* outputFile = nullptr;

void* pumpOutput(void*) {
  char buffer[4096];
  ssize_t read_size;
  while ((read_size = read(outputPipe[0], buffer, sizeof buffer)) > 0) {
    if (outputFile) {
      fwrite(buffer, 1, static_cast<size_t>(read_size), outputFile);
      fflush(outputFile);
    }
  }
  return nullptr;
}

void startOutputPump(const char* logPath) {
  outputFile = fopen(logPath, "a");
  if (outputFile == nullptr) {
    __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, "could not open %s", logPath);
    return;
  }
  // Everything the C library writes goes to the file first, because Node's own
  // `console.log` ends up there rather than in Java.
  setvbuf(outputFile, nullptr, _IOLBF, 0);
  if (pipe(outputPipe) != 0) return;
  dup2(outputPipe[1], STDOUT_FILENO);
  dup2(outputPipe[1], STDERR_FILENO);
  pthread_t thread;
  pthread_create(&thread, nullptr, pumpOutput, nullptr);
  pthread_detach(thread);
}

}  // namespace

extern "C" JNIEXPORT jint JNICALL
Java_app_veyra_relay_NodeRuntime_startNode(JNIEnv* env, jclass, jobjectArray arguments,
                                           jstring workingDirectory, jstring logPath) {
  const char* directory = env->GetStringUTFChars(workingDirectory, nullptr);
  const char* log = env->GetStringUTFChars(logPath, nullptr);
  chdir(directory);
  startOutputPump(log);

  // libuv expects the whole argv in one contiguous block, so the strings are
  // copied into a single buffer with their terminators intact.
  const jsize count = env->GetArrayLength(arguments);
  std::vector<std::string> owned;
  owned.reserve(static_cast<size_t>(count));
  for (jsize index = 0; index < count; index += 1) {
    auto item = static_cast<jstring>(env->GetObjectArrayElement(arguments, index));
    const char* text = env->GetStringUTFChars(item, nullptr);
    owned.emplace_back(text);
    env->ReleaseStringUTFChars(item, text);
    env->DeleteLocalRef(item);
  }

  size_t total = 0;
  for (const auto& item : owned) total += item.size() + 1;
  char* block = static_cast<char*>(calloc(total, 1));
  std::vector<char*> argv(owned.size() + 1, nullptr);
  char* cursor = block;
  for (size_t index = 0; index < owned.size(); index += 1) {
    memcpy(cursor, owned[index].c_str(), owned[index].size());
    argv[index] = cursor;
    cursor += owned[index].size() + 1;
  }

  env->ReleaseStringUTFChars(workingDirectory, directory);
  env->ReleaseStringUTFChars(logPath, log);

  __android_log_print(ANDROID_LOG_INFO, LOG_TAG, "starting node with %d arguments", count);
  const int code = node::Start(static_cast<int>(argv.size() - 1), argv.data());
  __android_log_print(ANDROID_LOG_INFO, LOG_TAG, "node stopped with %d", code);
  free(block);
  return code;
}
