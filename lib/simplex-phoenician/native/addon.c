#define _GNU_SOURCE
#include <dlfcn.h>
#include <libgen.h>
#include <node_api.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef long *chat_ctrl;
static void (*hs_init_with_rtsopts)(int *argc, char **argv[]);
static char *(*chat_migrate_init)(const char *path, const char *key, const char *confirm, chat_ctrl *ctrl);
static char *(*chat_close_store)(chat_ctrl ctrl);
static char *(*chat_send_cmd_retry)(chat_ctrl ctrl, const char *cmd, const int retryNum);
static char *(*chat_recv_msg_wait)(chat_ctrl ctrl, const int wait);
// Strings from libsimplex come from its own malloc: under RTLD_DEEPBIND that is libc's, not the host's (Electron's PartitionAlloc).
static void (*simplex_free)(void *ptr);

#define CHECK(call)                                                        \
  do {                                                                     \
    if ((call) != napi_ok) return NULL;                                    \
  } while (0)

#define RECV_WAIT_USEC 200000
#define MAX_RESPONSE_BYTES (8u * 1024u * 1024u)
#define MAX_COMMAND_BYTES (1u * 1024u * 1024u)
#define MAX_KEY_BYTES 256u

typedef struct {
  chat_ctrl ctrl;
  pthread_mutex_t lock;
  pthread_cond_t idle;
  unsigned in_flight;
  bool closing;
  bool closed;
  atomic_bool stop_recv;
  bool recv_started;
  pthread_t recv_thread;
  napi_threadsafe_function on_event;
} Handle;

static atomic_bool hs_ready = false;
static void *libsimplex = NULL;
static char load_error[512];

static bool load_libsimplex(void) {
  Dl_info self;
  if (!dladdr((void *)load_libsimplex, &self) || !self.dli_fname) {
    snprintf(load_error, sizeof load_error, "cannot locate simplex.node");
    return false;
  }
  char dir[4096];
  snprintf(dir, sizeof dir, "%s", self.dli_fname);
  char path[4096 + 32];
#ifdef __ANDROID__
  snprintf(path, sizeof path, "%s/libsimplex.so", dirname(dir));
  libsimplex = dlopen(path, RTLD_NOW | RTLD_LOCAL);
#else
  snprintf(path, sizeof path, "%s/libsimplex/libsimplex.so", dirname(dir));
  // RTLD_DEEPBIND: a host's own libsqlite3/libcrypto must not replace SQLCipher's symbols (docs/DESIGN.md, "The library and the addon").
  libsimplex = dlopen(path, RTLD_NOW | RTLD_LOCAL | RTLD_DEEPBIND);
#endif
  if (!libsimplex) {
    snprintf(load_error, sizeof load_error, "%s", dlerror());
    return false;
  }
  struct { const char *name; void **slot; } fns[] = {
      {"hs_init_with_rtsopts", (void **)&hs_init_with_rtsopts},
      {"chat_migrate_init", (void **)&chat_migrate_init},
      {"chat_close_store", (void **)&chat_close_store},
      {"chat_send_cmd_retry", (void **)&chat_send_cmd_retry},
      {"chat_recv_msg_wait", (void **)&chat_recv_msg_wait},
      {"free", (void **)&simplex_free},
  };
  for (size_t i = 0; i < sizeof fns / sizeof fns[0]; i++) {
    *fns[i].slot = dlsym(libsimplex, fns[i].name);
    if (!*fns[i].slot) {
      snprintf(load_error, sizeof load_error, "libsimplex.so has no %s", fns[i].name);
      return false;
    }
  }
  return true;
}

static napi_value throw_code(napi_env env, const char *where, const char *code) {
  char message[256];
  snprintf(message, sizeof message, "%s failed: %s", where, code);
  napi_value msg, err, code_value;
  if (napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &msg) == napi_ok &&
      napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &code_value) == napi_ok &&
      napi_create_error(env, NULL, msg, &err) == napi_ok) {
    napi_set_named_property(env, err, "code", code_value);
    napi_throw(env, err);
  } else {
    napi_throw_error(env, NULL, message);
  }
  return NULL;
}

static napi_value throw_type(napi_env env, const char *message) {
  napi_throw_type_error(env, NULL, message);
  return NULL;
}

static napi_value make_error(napi_env env, const char *where, const char *code) {
  char message[256];
  snprintf(message, sizeof message, "%s failed: %s", where, code);
  napi_value msg, err, code_value;
  if (napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &msg) != napi_ok) return NULL;
  if (napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &code_value) != napi_ok) return NULL;
  if (napi_create_error(env, NULL, msg, &err) != napi_ok) return NULL;
  napi_set_named_property(env, err, "code", code_value);
  return err;
}

static void wipe(void *p, size_t n) {
  volatile unsigned char *v = p;
  while (n--) *v++ = 0;
}

static bool get_args(napi_env env, napi_callback_info info, size_t max, napi_value *argv) {
  size_t argc = max;
  return napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok;
}

static char *get_string(napi_env env, napi_value value, size_t max) {
  size_t length;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok) return NULL;
  if (length > max) return NULL;
  char *s = malloc(length + 1);
  if (!s) return NULL;
  if (napi_get_value_string_utf8(env, value, s, length + 1, &length) != napi_ok) {
    free(s);
    return NULL;
  }
  return s;
}

static Handle *get_handle(napi_env env, napi_value value) {
  void *data = NULL;
  if (napi_get_value_external(env, value, &data) != napi_ok || data == NULL) {
    throw_type(env, "expected a simplex handle");
    return NULL;
  }
  return data;
}

static bool begin_call(Handle *h) {
  pthread_mutex_lock(&h->lock);
  bool ok = !h->closing && !h->closed;
  if (ok) h->in_flight++;
  pthread_mutex_unlock(&h->lock);
  return ok;
}

static void end_call(Handle *h) {
  pthread_mutex_lock(&h->lock);
  if (--h->in_flight == 0) pthread_cond_broadcast(&h->idle);
  pthread_mutex_unlock(&h->lock);
}

static void stop_recv_thread(Handle *h) {
  if (!h->recv_started) return;
  atomic_store(&h->stop_recv, true);
  pthread_join(h->recv_thread, NULL);
  h->recv_started = false;
}

static void finalize_handle(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  Handle *h = data;
  if (!h->closed) {
    stop_recv_thread(h);
    return;
  }
  pthread_mutex_destroy(&h->lock);
  pthread_cond_destroy(&h->idle);
  free(h);
}

static napi_value js_init(napi_env env, napi_callback_info info) {
  (void)info;
  if (!libsimplex && !load_libsimplex()) {
    napi_throw_error(env, "libsimplexNotLoaded", load_error);
    return NULL;
  }
  bool expected = false;
  if (atomic_compare_exchange_strong(&hs_ready, &expected, true)) {
    static char *argv_store[] = {"simplex-phoenician", "+RTS", "-A16m", "-H64m", "-xn", "-RTS", NULL};
    int argc = 6;
    char **argv = argv_store;
    hs_init_with_rtsopts(&argc, &argv);
  }
  napi_value undefined;
  CHECK(napi_get_undefined(env, &undefined));
  return undefined;
}

typedef enum { WORK_OPEN, WORK_SEND, WORK_CLOSE } WorkKind;

typedef struct {
  WorkKind kind;
  napi_async_work work;
  napi_deferred deferred;
  napi_ref handle_ref;
  Handle *handle;
  char *path;
  char *key;
  size_t key_length;
  char *confirm;
  char *command;
  char *result;
  char *stopped;
  const char *error;
} Work;

static void free_work(napi_env env, Work *w) {
  if (w->key) {
    wipe(w->key, w->key_length);
    free(w->key);
  }
  free(w->path);
  free(w->confirm);
  free(w->command);
  if (w->result) simplex_free(w->result);
  if (w->stopped) simplex_free(w->stopped);
  if (w->handle_ref) napi_delete_reference(env, w->handle_ref);
  if (w->work) napi_delete_async_work(env, w->work);
  free(w);
}

static bool is_too_large(const char *text) { return text && strlen(text) > MAX_RESPONSE_BYTES; }

static void close_rejected_open(Work *w) {
  Handle *h = w->handle;
  if (h->ctrl) {
    bool stopped = w->stopped && !is_too_large(w->stopped) && strstr(w->stopped, "chatStopped") != NULL;
    char *left = chat_close_store(h->ctrl);
    bool closed = !left || !*left;
    if (left) simplex_free(left);
    if (!stopped) {
      w->error = "controllerNotStopped";
    } else if (!closed) {
      w->error = "closeFailed";
    }
  }
  pthread_mutex_lock(&h->lock);
  h->closed = true;
  h->ctrl = NULL;
  pthread_mutex_unlock(&h->lock);
}

static void execute(napi_env env, void *data) {
  (void)env;
  Work *w = data;
  Handle *h = w->handle;
  switch (w->kind) {
    case WORK_OPEN: {
      chat_ctrl ctrl = NULL;
      w->result = chat_migrate_init(w->path, w->key, w->confirm, &ctrl);
      wipe(w->key, w->key_length);
      h->ctrl = ctrl;
      if (ctrl) w->stopped = chat_send_cmd_retry(ctrl, "/_stop", 1);
      break;
    }
    case WORK_SEND:
      w->result = chat_send_cmd_retry(h->ctrl, w->command, 1);
      end_call(h);
      break;
    case WORK_CLOSE:
      pthread_mutex_lock(&h->lock);
      while (h->in_flight > 0) pthread_cond_wait(&h->idle, &h->lock);
      pthread_mutex_unlock(&h->lock);
      stop_recv_thread(h);
      if (h->ctrl) w->result = chat_close_store(h->ctrl);
      pthread_mutex_lock(&h->lock);
      h->closed = true;
      h->ctrl = NULL;
      pthread_mutex_unlock(&h->lock);
      break;
  }
  if (is_too_large(w->result)) {
    simplex_free(w->result);
    w->result = NULL;
    w->error = "responseTooLarge";
  } else if (!w->result && w->kind != WORK_CLOSE) {
    w->error = "noResponse";
  }
  if (w->kind != WORK_OPEN) return;
  if (!w->error && h->ctrl && (!w->stopped || is_too_large(w->stopped))) w->error = "controllerNotStopped";
  if (w->error) close_rejected_open(w);
}

static void complete(napi_env env, napi_status status, void *data) {
  Work *w = data;
  napi_value outcome = NULL;
  bool ok = status == napi_ok && w->error == NULL;
  if (ok) {
    napi_value text;
    if (napi_create_string_utf8(env, w->result ? w->result : "", NAPI_AUTO_LENGTH, &text) != napi_ok) {
      ok = false;
      w->error = "badResponseEncoding";
    } else if (w->kind == WORK_OPEN) {
      napi_value handle, stopped;
      if (napi_create_string_utf8(env, w->stopped ? w->stopped : "", NAPI_AUTO_LENGTH, &stopped) != napi_ok ||
          napi_get_reference_value(env, w->handle_ref, &handle) != napi_ok ||
          napi_create_object(env, &outcome) != napi_ok ||
          napi_set_named_property(env, outcome, "handle", handle) != napi_ok ||
          napi_set_named_property(env, outcome, "result", text) != napi_ok ||
          napi_set_named_property(env, outcome, "stopped", stopped) != napi_ok) {
        ok = false;
        w->error = "badResponseEncoding";
      }
    } else {
      outcome = text;
    }
  }
  if (!ok && w->kind == WORK_OPEN && status == napi_ok && !w->handle->closed) close_rejected_open(w);
  if (ok) {
    napi_resolve_deferred(env, w->deferred, outcome);
  } else {
    napi_value err = make_error(env, w->kind == WORK_OPEN ? "chat_migrate_init"
                                     : w->kind == WORK_SEND ? "chat_send_cmd" : "chat_close_store",
                                w->error ? w->error : "cancelled");
    napi_reject_deferred(env, w->deferred, err);
  }
  free_work(env, w);
}

static napi_value queue(napi_env env, Work *w, const char *name) {
  napi_value promise, resource_name;
  if (napi_create_promise(env, &w->deferred, &promise) != napi_ok ||
      napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &resource_name) != napi_ok ||
      napi_create_async_work(env, NULL, resource_name, execute, complete, w, &w->work) != napi_ok ||
      napi_queue_async_work(env, w->work) != napi_ok) {
    if (w->kind == WORK_SEND) end_call(w->handle);
    free_work(env, w);
    napi_throw_error(env, NULL, "could not queue simplex work");
    return NULL;
  }
  return promise;
}

static napi_value js_open(napi_env env, napi_callback_info info) {
  if (!atomic_load(&hs_ready)) return throw_code(env, "open", "notInitialized");
  napi_value argv[3];
  if (!get_args(env, info, 3, argv)) return NULL;
  bool is_typed = false;
  napi_typedarray_type type;
  size_t key_length = 0;
  void *key_data = NULL;
  if (napi_is_typedarray(env, argv[1], &is_typed) != napi_ok || !is_typed ||
      napi_get_typedarray_info(env, argv[1], &type, &key_length, &key_data, NULL, NULL) != napi_ok ||
      type != napi_uint8_array || key_length == 0 || key_length > MAX_KEY_BYTES ||
      memchr(key_data, 0, key_length) != NULL) {
    return throw_type(env, "key must be non-empty text bytes");
  }
  Work *w = calloc(1, sizeof *w);
  Handle *h = calloc(1, sizeof *h);
  if (!w || !h) {
    free(w);
    free(h);
    napi_throw_error(env, NULL, "out of memory");
    return NULL;
  }
  w->kind = WORK_OPEN;
  w->handle = h;
  pthread_mutex_init(&h->lock, NULL);
  pthread_cond_init(&h->idle, NULL);
  w->path = get_string(env, argv[0], 4096);
  w->confirm = get_string(env, argv[2], 64);
  w->key = malloc(key_length + 1);
  if (!w->path || !w->confirm || !w->key) {
    h->closed = true;
    finalize_handle(env, h, NULL);
    free_work(env, w);
    return throw_type(env, "bad path, key or confirm");
  }
  memcpy(w->key, key_data, key_length);
  w->key[key_length] = 0;
  w->key_length = key_length + 1;
  napi_value handle;
  if (napi_create_external(env, h, finalize_handle, NULL, &handle) != napi_ok ||
      napi_create_reference(env, handle, 1, &w->handle_ref) != napi_ok) {
    free_work(env, w);
    napi_throw_error(env, NULL, "could not create handle");
    return NULL;
  }
  return queue(env, w, "simplexOpen");
}

static napi_value js_send_cmd(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  if (!get_args(env, info, 2, argv)) return NULL;
  Handle *h = get_handle(env, argv[0]);
  if (!h) return NULL;
  if (!h->ctrl) return throw_code(env, "sendCmd", "notOpen");
  char *command = get_string(env, argv[1], MAX_COMMAND_BYTES);
  if (!command) return throw_type(env, "command must be a string under 1 MB");
  if (!begin_call(h)) {
    free(command);
    return throw_code(env, "sendCmd", "closed");
  }
  Work *w = calloc(1, sizeof *w);
  if (!w) {
    end_call(h);
    free(command);
    napi_throw_error(env, NULL, "out of memory");
    return NULL;
  }
  w->kind = WORK_SEND;
  w->handle = h;
  w->command = command;
  if (napi_create_reference(env, argv[0], 1, &w->handle_ref) != napi_ok) {
    end_call(h);
    free_work(env, w);
    return NULL;
  }
  return queue(env, w, "simplexSendCmd");
}

static void call_on_event(napi_env env, napi_value callback, void *context, void *data) {
  (void)context;
  char *text = data;
  if (env != NULL && callback != NULL) {
    napi_value undefined, arg;
    if (napi_get_undefined(env, &undefined) == napi_ok &&
        napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &arg) == napi_ok) {
      napi_call_function(env, undefined, callback, 1, &arg, NULL);
    }
  }
  simplex_free(text);
}

static void *recv_loop(void *arg) {
  Handle *h = arg;
  while (!atomic_load(&h->stop_recv)) {
    char *msg = chat_recv_msg_wait(h->ctrl, RECV_WAIT_USEC);
    if (msg == NULL) continue;
    size_t length = strlen(msg);
    if (length == 0 || length > MAX_RESPONSE_BYTES ||
        napi_call_threadsafe_function(h->on_event, msg, napi_tsfn_blocking) != napi_ok) {
      simplex_free(msg);
    }
  }
  napi_release_threadsafe_function(h->on_event, napi_tsfn_release);
  return NULL;
}

static napi_value js_start_recv(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  if (!get_args(env, info, 2, argv)) return NULL;
  Handle *h = get_handle(env, argv[0]);
  if (!h) return NULL;
  if (!h->ctrl || h->closing || h->closed) return throw_code(env, "startRecv", "notOpen");
  if (h->recv_started) return throw_code(env, "startRecv", "alreadyStarted");
  napi_valuetype t;
  if (napi_typeof(env, argv[1], &t) != napi_ok || t != napi_function) return throw_type(env, "expected a callback");
  napi_value name;
  CHECK(napi_create_string_utf8(env, "simplexRecv", NAPI_AUTO_LENGTH, &name));
  CHECK(napi_create_threadsafe_function(env, argv[1], NULL, name, 64, 1, NULL, NULL, NULL,
                                        call_on_event, &h->on_event));
  atomic_store(&h->stop_recv, false);
  if (pthread_create(&h->recv_thread, NULL, recv_loop, h) != 0) {
    napi_release_threadsafe_function(h->on_event, napi_tsfn_abort);
    return throw_code(env, "startRecv", "threadFailed");
  }
  h->recv_started = true;
  napi_value undefined;
  CHECK(napi_get_undefined(env, &undefined));
  return undefined;
}

static napi_value js_close(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!get_args(env, info, 1, argv)) return NULL;
  Handle *h = get_handle(env, argv[0]);
  if (!h) return NULL;
  pthread_mutex_lock(&h->lock);
  bool already = h->closing || h->closed;
  h->closing = true;
  pthread_mutex_unlock(&h->lock);
  if (already) return throw_code(env, "close", "closed");
  Work *w = calloc(1, sizeof *w);
  if (!w) {
    napi_throw_error(env, NULL, "out of memory");
    return NULL;
  }
  w->kind = WORK_CLOSE;
  w->handle = h;
  if (napi_create_reference(env, argv[0], 1, &w->handle_ref) != napi_ok) {
    free_work(env, w);
    return NULL;
  }
  return queue(env, w, "simplexClose");
}

static napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor fns[] = {
      {"init", NULL, js_init, NULL, NULL, NULL, napi_enumerable, NULL},
      {"open", NULL, js_open, NULL, NULL, NULL, napi_enumerable, NULL},
      {"sendCmd", NULL, js_send_cmd, NULL, NULL, NULL, napi_enumerable, NULL},
      {"startRecv", NULL, js_start_recv, NULL, NULL, NULL, napi_enumerable, NULL},
      {"close", NULL, js_close, NULL, NULL, NULL, napi_enumerable, NULL},
  };
  CHECK(napi_define_properties(env, exports, sizeof fns / sizeof fns[0], fns));
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
