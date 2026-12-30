#include <jni.h>
#include <node_api.h>
#include <node.h>

#include <atomic>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

namespace {

JavaVM *g_vm = nullptr;
jclass g_runtime = nullptr;
jmethodID g_on_reply = nullptr;
jmethodID g_on_event = nullptr;
jmethodID g_on_ready = nullptr;
jmethodID g_hw_wrap = nullptr;
jmethodID g_hw_unwrap = nullptr;
jmethodID g_hw_commit = nullptr;
jmethodID g_hw_ring_wrap = nullptr;
jmethodID g_hw_ring_unwrap = nullptr;
jmethodID g_hw_ring_commit = nullptr;
jmethodID g_hw_key = nullptr;
std::atomic<napi_threadsafe_function> g_tsfn{nullptr};

struct Call {
  int id;
  std::string channel;
  std::string json;
  std::vector<unsigned char> secret;
  bool has_secret;
};

void wipe(std::vector<unsigned char> &v) {
  volatile unsigned char *p = v.data();
  for (size_t i = 0; i < v.size(); i++) p[i] = 0;
  v.clear();
}

JNIEnv *env_for_thread() {
  JNIEnv *env = nullptr;
  if (g_vm->GetEnv(reinterpret_cast<void **>(&env), JNI_VERSION_1_6) == JNI_OK) return env;
  if (g_vm->AttachCurrentThread(&env, nullptr) != JNI_OK) return nullptr;
  return env;
}

// Java strings are modified UTF-8: go through byte[] so emoji survive.
jstring to_jstring(JNIEnv *env, const std::string &s) {
  jbyteArray bytes = env->NewByteArray(static_cast<jsize>(s.size()));
  env->SetByteArrayRegion(bytes, 0, static_cast<jsize>(s.size()), reinterpret_cast<const jbyte *>(s.data()));
  jclass string_class = env->FindClass("java/lang/String");
  jmethodID ctor = env->GetMethodID(string_class, "<init>", "([BLjava/lang/String;)V");
  jstring charset = env->NewStringUTF("UTF-8");
  auto result = static_cast<jstring>(env->NewObject(string_class, ctor, bytes, charset));
  env->DeleteLocalRef(bytes);
  env->DeleteLocalRef(charset);
  env->DeleteLocalRef(string_class);
  return result;
}

std::string from_jstring(JNIEnv *env, jstring s) {
  if (!s) return {};
  jclass string_class = env->GetObjectClass(s);
  jmethodID get_bytes = env->GetMethodID(string_class, "getBytes", "(Ljava/lang/String;)[B");
  jstring charset = env->NewStringUTF("UTF-8");
  auto bytes = static_cast<jbyteArray>(env->CallObjectMethod(s, get_bytes, charset));
  jsize n = env->GetArrayLength(bytes);
  std::string out(static_cast<size_t>(n), '\0');
  env->GetByteArrayRegion(bytes, 0, n, reinterpret_cast<jbyte *>(out.data()));
  env->DeleteLocalRef(bytes);
  env->DeleteLocalRef(charset);
  env->DeleteLocalRef(string_class);
  return out;
}

std::string napi_string(napi_env env, napi_value v) {
  size_t len = 0;
  if (napi_get_value_string_utf8(env, v, nullptr, 0, &len) != napi_ok) return {};
  std::string out(len, '\0');
  napi_get_value_string_utf8(env, v, out.data(), len + 1, &len);
  return out;
}

napi_value js_reply(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  int32_t id = 0;
  if (argc < 2 || napi_get_value_int32(env, argv[0], &id) != napi_ok) return nullptr;
  std::string json = napi_string(env, argv[1]);
  JNIEnv *jenv = env_for_thread();
  if (!jenv) return nullptr;
  jstring js = to_jstring(jenv, json);
  jenv->CallStaticVoidMethod(g_runtime, g_on_reply, static_cast<jint>(id), js);
  jenv->DeleteLocalRef(js);
  if (jenv->ExceptionCheck()) jenv->ExceptionClear();
  return nullptr;
}

napi_value js_emit(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1) return nullptr;
  std::string json = napi_string(env, argv[0]);
  JNIEnv *jenv = env_for_thread();
  if (!jenv) return nullptr;
  jstring js = to_jstring(jenv, json);
  jenv->CallStaticVoidMethod(g_runtime, g_on_event, js);
  jenv->DeleteLocalRef(js);
  if (jenv->ExceptionCheck()) jenv->ExceptionClear();
  return nullptr;
}

void call_js(napi_env env, napi_value fn, void * /*context*/, void *data) {
  auto *call = static_cast<Call *>(data);
  if (env && fn) {
    napi_value argv[4];
    napi_create_int32(env, call->id, &argv[0]);
    napi_create_string_utf8(env, call->channel.data(), call->channel.size(), &argv[1]);
    napi_create_string_utf8(env, call->json.data(), call->json.size(), &argv[2]);
    if (call->has_secret) {
      void *buf = nullptr;
      napi_value ab;
      napi_create_arraybuffer(env, call->secret.size(), &buf, &ab);
      if (!call->secret.empty()) std::memcpy(buf, call->secret.data(), call->secret.size());
      napi_create_typedarray(env, napi_uint8_array, call->secret.size(), ab, 0, &argv[3]);
    } else {
      napi_get_undefined(env, &argv[3]);
    }
    napi_value global;
    napi_get_global(env, &global);
    napi_call_function(env, global, fn, 4, argv, nullptr);
  }
  wipe(call->secret);
  delete call;
}

napi_value js_listen(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  if (argc < 1 || g_tsfn.load()) return nullptr;  // once
  napi_value name;
  napi_create_string_utf8(env, "phoenician_bridge", NAPI_AUTO_LENGTH, &name);
  napi_threadsafe_function tsfn = nullptr;
  // Max queue 0 = unbounded; the referenced tsfn keeps the event loop alive.
  if (napi_create_threadsafe_function(env, argv[0], nullptr, name, 0, 1, nullptr, nullptr, nullptr, call_js, &tsfn) != napi_ok) {
    return nullptr;
  }
  g_tsfn.store(tsfn);
  JNIEnv *jenv = env_for_thread();
  if (jenv) {
    jenv->CallStaticVoidMethod(g_runtime, g_on_ready);
    if (jenv->ExceptionCheck()) jenv->ExceptionClear();
  }
  return nullptr;
}

// Zero every intermediate copy of key material.

void wipe_java(JNIEnv *jenv, jbyteArray array) {
  if (!array) return;
  jsize n = jenv->GetArrayLength(array);
  std::vector<jbyte> zeros(static_cast<size_t>(n), 0);
  jenv->SetByteArrayRegion(array, 0, n, zeros.data());
}

napi_value call_bytes(napi_env env, napi_callback_info info, jmethodID method, bool returns) {
  size_t argc = 1;
  napi_value argv[1];
  napi_value null_value;
  napi_get_null(env, &null_value);
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_typedarray_type type;
  size_t length = 0;
  void *data = nullptr;
  if (argc < 1 || napi_get_typedarray_info(env, argv[0], &type, &length, &data, nullptr, nullptr) != napi_ok ||
      type != napi_uint8_array) {
    return null_value;
  }
  JNIEnv *jenv = env_for_thread();
  if (!jenv) return null_value;
  jbyteArray in = jenv->NewByteArray(static_cast<jsize>(length));
  jenv->SetByteArrayRegion(in, 0, static_cast<jsize>(length), static_cast<const jbyte *>(data));
  napi_value result = null_value;
  if (returns) {
    auto out = static_cast<jbyteArray>(jenv->CallStaticObjectMethod(g_runtime, method, in));
    if (jenv->ExceptionCheck()) {
      jenv->ExceptionClear();
      out = nullptr;
    }
    if (out) {
      jsize n = jenv->GetArrayLength(out);
      void *dest = nullptr;
      napi_value buffer;
      if (napi_create_arraybuffer(env, static_cast<size_t>(n), &dest, &buffer) == napi_ok) {
        jenv->GetByteArrayRegion(out, 0, n, static_cast<jbyte *>(dest));
        napi_create_typedarray(env, napi_uint8_array, static_cast<size_t>(n), buffer, 0, &result);
      }
      wipe_java(jenv, out);
      jenv->DeleteLocalRef(out);
    }
  } else {
    jenv->CallStaticVoidMethod(g_runtime, method, in);
    if (jenv->ExceptionCheck()) jenv->ExceptionClear();
  }
  wipe_java(jenv, in);
  jenv->DeleteLocalRef(in);
  return result;
}

napi_value js_hw_key(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  napi_value null_value;
  napi_get_null(env, &null_value);
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_typedarray_type type;
  size_t length = 0;
  void *data = nullptr;
  if (argc < 2 || napi_get_typedarray_info(env, argv[1], &type, &length, &data, nullptr, nullptr) != napi_ok ||
      type != napi_uint8_array) {
    return null_value;
  }
  std::string op = napi_string(env, argv[0]);
  JNIEnv *jenv = env_for_thread();
  if (!jenv) return null_value;
  jstring jop = jenv->NewStringUTF(op.c_str());
  jbyteArray in = jop ? jenv->NewByteArray(static_cast<jsize>(length)) : nullptr;
  if (!jop || !in) {
    if (jenv->ExceptionCheck()) jenv->ExceptionClear();
    if (jop) jenv->DeleteLocalRef(jop);
    return null_value;
  }
  jenv->SetByteArrayRegion(in, 0, static_cast<jsize>(length), static_cast<const jbyte *>(data));
  auto out = static_cast<jbyteArray>(jenv->CallStaticObjectMethod(g_runtime, g_hw_key, jop, in));
  if (jenv->ExceptionCheck()) {
    jenv->ExceptionClear();
    out = nullptr;
  }
  napi_value result = null_value;
  if (out) {
    jsize n = jenv->GetArrayLength(out);
    void *dest = nullptr;
    napi_value buffer;
    if (napi_create_arraybuffer(env, static_cast<size_t>(n), &dest, &buffer) == napi_ok) {
      jenv->GetByteArrayRegion(out, 0, n, static_cast<jbyte *>(dest));
      napi_create_typedarray(env, napi_uint8_array, static_cast<size_t>(n), buffer, 0, &result);
    }
    wipe_java(jenv, out);
    jenv->DeleteLocalRef(out);
  }
  wipe_java(jenv, in);
  jenv->DeleteLocalRef(in);
  jenv->DeleteLocalRef(jop);
  return result;
}

napi_value js_hw_wrap(napi_env env, napi_callback_info info) { return call_bytes(env, info, g_hw_wrap, true); }
napi_value js_hw_unwrap(napi_env env, napi_callback_info info) { return call_bytes(env, info, g_hw_unwrap, true); }
napi_value js_hw_commit(napi_env env, napi_callback_info info) { return call_bytes(env, info, g_hw_commit, false); }
napi_value js_hw_ring_wrap(napi_env env, napi_callback_info info) { return call_bytes(env, info, g_hw_ring_wrap, true); }
napi_value js_hw_ring_unwrap(napi_env env, napi_callback_info info) { return call_bytes(env, info, g_hw_ring_unwrap, true); }
napi_value js_hw_ring_commit(napi_env env, napi_callback_info info) { return call_bytes(env, info, g_hw_ring_commit, false); }

napi_value init_bridge(napi_env env, napi_value exports) {
  napi_property_descriptor fns[] = {
      {"listen", nullptr, js_listen, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
      {"reply", nullptr, js_reply, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
      {"emit", nullptr, js_emit, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
      {"hwWrap", nullptr, js_hw_wrap, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
      {"hwUnwrap", nullptr, js_hw_unwrap, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
      {"hwCommit", nullptr, js_hw_commit, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
      {"hwRingWrap", nullptr, js_hw_ring_wrap, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
      {"hwRingUnwrap", nullptr, js_hw_ring_unwrap, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
      {"hwRingCommit", nullptr, js_hw_ring_commit, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
      {"hwKey", nullptr, js_hw_key, nullptr, nullptr, nullptr, napi_enumerable, nullptr},
  };
  napi_define_properties(env, exports, sizeof fns / sizeof fns[0], fns);
  return exports;
}

napi_module g_bridge_module = {
    NAPI_MODULE_VERSION, 0, __FILE__, init_bridge, "phoenician_bridge", nullptr, {nullptr},
};

}  // namespace

extern "C" {

JNIEXPORT jint JNI_OnLoad(JavaVM *vm, void * /*reserved*/) {
  g_vm = vm;
  JNIEnv *env = nullptr;
  if (vm->GetEnv(reinterpret_cast<void **>(&env), JNI_VERSION_1_6) != JNI_OK) return JNI_ERR;
  jclass local = env->FindClass("chat/phoenician/engine/NodeRuntime");
  if (!local) return JNI_ERR;
  g_runtime = static_cast<jclass>(env->NewGlobalRef(local));
  env->DeleteLocalRef(local);
  g_on_reply = env->GetStaticMethodID(g_runtime, "onReply", "(ILjava/lang/String;)V");
  g_on_event = env->GetStaticMethodID(g_runtime, "onEvent", "(Ljava/lang/String;)V");
  g_on_ready = env->GetStaticMethodID(g_runtime, "onReady", "()V");
  g_hw_wrap = env->GetStaticMethodID(g_runtime, "hwWrap", "([B)[B");
  g_hw_unwrap = env->GetStaticMethodID(g_runtime, "hwUnwrap", "([B)[B");
  g_hw_commit = env->GetStaticMethodID(g_runtime, "hwCommit", "([B)V");
  g_hw_ring_wrap = env->GetStaticMethodID(g_runtime, "hwRingWrap", "([B)[B");
  g_hw_ring_unwrap = env->GetStaticMethodID(g_runtime, "hwRingUnwrap", "([B)[B");
  g_hw_ring_commit = env->GetStaticMethodID(g_runtime, "hwRingCommit", "([B)V");
  g_hw_key = env->GetStaticMethodID(g_runtime, "hwKey", "(Ljava/lang/String;[B)[B");
  if (!g_on_reply || !g_on_event || !g_on_ready || !g_hw_wrap || !g_hw_unwrap || !g_hw_commit
      || !g_hw_ring_wrap || !g_hw_ring_unwrap || !g_hw_ring_commit || !g_hw_key) return JNI_ERR;
  napi_module_register(&g_bridge_module);  // before node::Start: a linked module
  return JNI_VERSION_1_6;
}

// libuv wants argv in one contiguous block.
JNIEXPORT jint JNICALL Java_chat_phoenician_engine_NodeRuntime_startNode(JNIEnv *env, jclass, jobjectArray args) {
  jsize n = env->GetArrayLength(args);
  std::vector<std::string> parts;
  size_t total = 0;
  for (jsize i = 0; i < n; i++) {
    auto s = static_cast<jstring>(env->GetObjectArrayElement(args, i));
    parts.push_back(from_jstring(env, s));
    env->DeleteLocalRef(s);
    total += parts.back().size() + 1;
  }
  char *block = static_cast<char *>(std::calloc(total, 1));
  std::vector<char *> argv;
  char *p = block;
  for (auto &part : parts) {
    std::memcpy(p, part.c_str(), part.size() + 1);
    argv.push_back(p);
    p += part.size() + 1;
  }
  argv.push_back(nullptr);
  int code = node::Start(static_cast<int>(parts.size()), argv.data());
  std::free(block);
  return code;
}

JNIEXPORT jboolean JNICALL Java_chat_phoenician_engine_NodeRuntime_call(
    JNIEnv *env, jclass, jint id, jstring channel, jstring json, jbyteArray secret) {
  napi_threadsafe_function tsfn = g_tsfn.load();
  if (!tsfn) return JNI_FALSE;
  auto *call = new Call{static_cast<int>(id), from_jstring(env, channel), from_jstring(env, json), {}, secret != nullptr};
  if (secret) {
    jsize n = env->GetArrayLength(secret);
    call->secret.resize(static_cast<size_t>(n));
    env->GetByteArrayRegion(secret, 0, n, reinterpret_cast<jbyte *>(call->secret.data()));
  }
  if (napi_call_threadsafe_function(tsfn, call, napi_tsfn_nonblocking) != napi_ok) {
    wipe(call->secret);
    delete call;
    return JNI_FALSE;
  }
  return JNI_TRUE;
}

}  // extern "C"
