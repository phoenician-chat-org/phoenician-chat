#include <node_api.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "tox.h"

#define CHECK(call)                                                        \
  do {                                                                     \
    if ((call) != napi_ok) return NULL;                                    \
  } while (0)

#define MAX_FILE_SIZE (1024 * 1024)
#define MAX_STREAM_FILE_SIZE (16ULL * 1024 * 1024 * 1024)
#define STREAM_FILE_KIND 0x50480001u
#define STREAM_READ_BYTES 65536u
#define STREAM_BUFFER_BYTES (2u * STREAM_READ_BYTES)
#define MAX_SAFE_JS_INTEGER 9007199254740991.0

typedef struct Transfer {
  struct Transfer *next;
  uint32_t friend_number;
  uint32_t file_number;
  uint64_t size;
  uint64_t expected_position;
  bool outgoing;
  uint8_t *outgoing_data;
  uint8_t *stream_buffer;
  size_t stream_start;
  size_t stream_buffered;
  uint64_t stream_sent;
  uint64_t stream_requested;
  size_t stream_piece;
  bool stream_started;
  bool read_pending;
  uint64_t read_position;
  uint32_t read_length;
  const char *stream_failure;
} Transfer;

typedef struct {
  Tox *tox;
  Transfer *transfers;
} Handle;

typedef struct {
  napi_env env;
  napi_value events;
  uint32_t count;
  bool failed;
  Handle *h;
} IterateCtx;

static Transfer **find_transfer(Handle *h, uint32_t friend_number, uint32_t file_number) {
  for (Transfer **slot = &h->transfers; *slot; slot = &(*slot)->next) {
    if ((*slot)->friend_number == friend_number && (*slot)->file_number == file_number) return slot;
  }
  return NULL;
}

static void drop_transfer(Transfer **slot) {
  Transfer *t = *slot;
  *slot = t->next;
  free(t->outgoing_data);
  free(t->stream_buffer);
  free(t);
}

static void drop_all_transfers(Handle *h) {
  while (h->transfers) drop_transfer(&h->transfers);
}

static Transfer *add_transfer(Handle *h, uint32_t friend_number, uint32_t file_number, uint64_t size,
                              bool outgoing, uint8_t *outgoing_data, uint8_t *stream_buffer) {
  Transfer **stale = find_transfer(h, friend_number, file_number);
  if (stale) drop_transfer(stale);
  Transfer *t = malloc(sizeof *t);
  if (!t) return NULL;
  *t = (Transfer){.next = h->transfers,
                  .friend_number = friend_number,
                  .file_number = file_number,
                  .size = size,
                  .expected_position = 0,
                  .outgoing = outgoing,
                  .outgoing_data = outgoing_data,
                  .stream_buffer = stream_buffer};
  h->transfers = t;
  return t;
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

static void finalize_handle(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  Handle *h = data;
  if (h->tox) tox_kill(h->tox);
  drop_all_transfers(h);
  free(h);
}

static bool get_args(napi_env env, napi_callback_info info, size_t max, napi_value *argv) {
  size_t argc = max;
  return napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok;
}

static Handle *get_handle(napi_env env, napi_value value) {
  void *data = NULL;
  if (napi_get_value_external(env, value, &data) != napi_ok || data == NULL) {
    throw_type(env, "expected a tox handle");
    return NULL;
  }
  Handle *h = data;
  if (h->tox == NULL) {
    napi_throw_error(env, NULL, "tox instance was killed");
    return NULL;
  }
  return h;
}

static Tox *get_tox(napi_env env, napi_value value) {
  Handle *h = get_handle(env, value);
  return h ? h->tox : NULL;
}

static bool get_bytes(napi_env env, napi_value value, const uint8_t **data, size_t *length) {
  bool is_typed = false;
  if (napi_is_typedarray(env, value, &is_typed) != napi_ok || !is_typed) return false;
  napi_typedarray_type type;
  void *ptr;
  if (napi_get_typedarray_info(env, value, &type, length, &ptr, NULL, NULL) != napi_ok) return false;
  if (type != napi_uint8_array) return false;
  // Never NULL for an empty array: toxcore must report EMPTY, not NULL.
  static const uint8_t empty = 0;
  *data = ptr ? ptr : &empty;
  return true;
}

static bool get_fixed(napi_env env, napi_value value, size_t size, const uint8_t **data) {
  size_t length = 0;
  return get_bytes(env, value, data, &length) && length == size;
}

static bool get_u32(napi_env env, napi_value value, uint32_t *out) {
  napi_valuetype t;
  if (napi_typeof(env, value, &t) != napi_ok || t != napi_number) return false;
  return napi_get_value_uint32(env, value, out) == napi_ok;
}

static bool get_u64(napi_env env, napi_value value, uint64_t *out) {
  napi_valuetype t;
  double d;
  if (napi_typeof(env, value, &t) != napi_ok || t != napi_number) return false;
  if (napi_get_value_double(env, value, &d) != napi_ok) return false;
  if (!(d >= 0 && d <= MAX_SAFE_JS_INTEGER) || d != (double)(uint64_t)d) return false;
  *out = (uint64_t)d;
  return true;
}

static char *get_string(napi_env env, napi_value value) {
  size_t length = 0;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok) return NULL;
  char *s = malloc(length + 1);
  if (!s) return NULL;
  if (napi_get_value_string_utf8(env, value, s, length + 1, &length) != napi_ok) {
    free(s);
    return NULL;
  }
  return s;
}

static napi_value make_buffer(napi_env env, const uint8_t *data, size_t length) {
  napi_value out;
  void *copy;
  CHECK(napi_create_buffer_copy(env, length, data, &copy, &out));
  return out;
}

static napi_value make_u32(napi_env env, uint32_t value) {
  napi_value out;
  CHECK(napi_create_uint32(env, value, &out));
  return out;
}

static napi_value make_u64(napi_env env, uint64_t value) {
  napi_value out;
  CHECK(napi_create_double(env, (double)value, &out));
  return out;
}

static napi_value make_null(napi_env env) {
  napi_value out;
  CHECK(napi_get_null(env, &out));
  return out;
}

static napi_value make_string(napi_env env, const char *value) {
  napi_value out;
  CHECK(napi_create_string_utf8(env, value, NAPI_AUTO_LENGTH, &out));
  return out;
}

static napi_value make_bool(napi_env env, bool value) {
  napi_value out;
  CHECK(napi_get_boolean(env, value, &out));
  return out;
}

static napi_value make_undefined(napi_env env) {
  napi_value out;
  CHECK(napi_get_undefined(env, &out));
  return out;
}

static bool prop(napi_env env, napi_value obj, const char *name, napi_value *out) {
  bool has = false;
  if (napi_has_named_property(env, obj, name, &has) != napi_ok || !has) return false;
  if (napi_get_named_property(env, obj, name, out) != napi_ok) return false;
  napi_valuetype t;
  if (napi_typeof(env, *out, &t) != napi_ok) return false;
  return t != napi_undefined && t != napi_null;
}

static bool opt_bool(napi_env env, napi_value obj, const char *name, bool fallback) {
  napi_value v;
  bool b = fallback;
  if (prop(env, obj, name, &v)) napi_get_value_bool(env, v, &b);
  return b;
}

static uint32_t opt_u32(napi_env env, napi_value obj, const char *name, uint32_t fallback) {
  napi_value v;
  uint32_t n = fallback;
  if (prop(env, obj, name, &v)) napi_get_value_uint32(env, v, &n);
  return n;
}

static void push_event(IterateCtx *ctx, const char *name, napi_value *args, size_t argc) {
  if (ctx->failed) return;
  napi_env env = ctx->env;
  napi_value event, name_value;
  if (napi_create_array_with_length(env, argc + 1, &event) != napi_ok ||
      napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &name_value) != napi_ok ||
      napi_set_element(env, event, 0, name_value) != napi_ok) {
    ctx->failed = true;
    return;
  }
  for (size_t i = 0; i < argc; i++) {
    if (args[i] == NULL || napi_set_element(env, event, (uint32_t)(i + 1), args[i]) != napi_ok) {
      ctx->failed = true;
      return;
    }
  }
  if (napi_set_element(env, ctx->events, ctx->count, event) != napi_ok) {
    ctx->failed = true;
    return;
  }
  ctx->count++;
}

static void push_file_event(IterateCtx *ctx, const char *name, uint32_t friend_number, uint32_t file_number) {
  napi_value args[] = {make_u32(ctx->env, friend_number), make_u32(ctx->env, file_number)};
  push_event(ctx, name, args, 2);
}

static void push_file_cancel(IterateCtx *ctx, uint32_t friend_number, uint32_t file_number, const char *reason) {
  napi_value args[] = {make_u32(ctx->env, friend_number), make_u32(ctx->env, file_number),
                       make_string(ctx->env, reason)};
  push_event(ctx, "file-cancel", args, 3);
}

static void cancel_friend_transfers(IterateCtx *ctx, uint32_t friend_number) {
  Transfer **slot = &ctx->h->transfers;
  while (*slot) {
    if ((*slot)->friend_number == friend_number) {
      push_file_cancel(ctx, friend_number, (*slot)->file_number, "offline");
      drop_transfer(slot);
    } else {
      slot = &(*slot)->next;
    }
  }
}

static void cancel_transfer(IterateCtx *ctx, Transfer **slot, const char *reason) {
  uint32_t friend_number = (*slot)->friend_number;
  uint32_t file_number = (*slot)->file_number;
  tox_file_control(ctx->h->tox, friend_number, file_number, TOX_FILE_CONTROL_CANCEL, NULL);
  drop_transfer(slot);
  push_file_cancel(ctx, friend_number, file_number, reason);
}

static void on_file_recv(Tox *tox, Tox_Friend_Number friend_number, Tox_File_Number file_number, uint32_t kind,
                         uint64_t file_size, const uint8_t filename[], size_t filename_length, void *user_data) {
  IterateCtx *ctx = user_data;
  bool streamed = kind == STREAM_FILE_KIND;
  uint64_t limit = streamed ? MAX_STREAM_FILE_SIZE : MAX_FILE_SIZE;
  uint8_t file_id[TOX_FILE_ID_LENGTH];
  if ((kind != TOX_FILE_KIND_DATA && !streamed) || file_size == 0 || file_size > limit ||
      (streamed && !tox_file_get_file_id(tox, friend_number, file_number, file_id, NULL)) ||
      !add_transfer(ctx->h, friend_number, file_number, file_size, false, NULL, NULL)) {
    tox_file_control(tox, friend_number, file_number, TOX_FILE_CONTROL_CANCEL, NULL);
    return;
  }
  napi_value args[] = {make_u32(ctx->env, friend_number), make_u32(ctx->env, file_number),
                       make_u64(ctx->env, file_size), make_buffer(ctx->env, filename, filename_length),
                       streamed ? make_buffer(ctx->env, file_id, TOX_FILE_ID_LENGTH) : make_null(ctx->env)};
  push_event(ctx, "file-request", args, 5);
}

static void on_file_recv_chunk(Tox *tox, Tox_Friend_Number friend_number, Tox_File_Number file_number,
                               uint64_t position, const uint8_t data[], size_t length, void *user_data) {
  (void)tox;
  IterateCtx *ctx = user_data;
  Transfer **slot = find_transfer(ctx->h, friend_number, file_number);
  if (!slot || (*slot)->outgoing) return;
  Transfer *t = *slot;
  if (position != t->expected_position || length > t->size - t->expected_position) {
    cancel_transfer(ctx, slot, "bad-position");
    return;
  }
  if (length == 0) {
    bool complete = t->expected_position == t->size;
    drop_transfer(slot);
    if (complete) push_file_event(ctx, "file-done", friend_number, file_number);
    else push_file_cancel(ctx, friend_number, file_number, "truncated");
    return;
  }
  t->expected_position += length;
  napi_value args[] = {make_u32(ctx->env, friend_number), make_u32(ctx->env, file_number),
                       make_u64(ctx->env, position), make_buffer(ctx->env, data, length)};
  push_event(ctx, "file-chunk", args, 4);
}

static void pump_stream(Tox *tox, Transfer *t) {
  while (!t->stream_failure && t->stream_sent < t->stream_requested) {
    uint64_t remaining = t->size - t->stream_sent;
    size_t length = remaining < t->stream_piece ? (size_t)remaining : t->stream_piece;
    if (length == 0 || length > t->stream_requested - t->stream_sent || length > t->stream_buffered) return;
    Tox_Err_File_Send_Chunk err;
    if (!tox_file_send_chunk(tox, t->friend_number, t->file_number, t->stream_sent,
                             t->stream_buffer + t->stream_start, length, &err)) {
      if (err != TOX_ERR_FILE_SEND_CHUNK_SENDQ) t->stream_failure = "send-failed";
      return;
    }
    t->stream_sent += length;
    t->stream_start += length;
    t->stream_buffered -= length;
  }
}

static void request_stream_read(IterateCtx *ctx, Transfer *t) {
  if (t->read_pending || !t->stream_started || t->stream_buffered > STREAM_READ_BYTES) return;
  uint64_t buffered_end = t->stream_sent + t->stream_buffered;
  if (buffered_end >= t->size || buffered_end >= t->stream_requested) return;
  uint64_t remaining = t->size - buffered_end;
  t->read_length = remaining < STREAM_READ_BYTES ? (uint32_t)remaining : STREAM_READ_BYTES;
  t->read_position = buffered_end;
  t->read_pending = true;
  napi_value args[] = {make_u32(ctx->env, t->friend_number), make_u32(ctx->env, t->file_number),
                       make_u64(ctx->env, t->read_position), make_u32(ctx->env, t->read_length)};
  push_event(ctx, "file-read", args, 4);
}

static void service_streams(IterateCtx *ctx) {
  Transfer **slot = &ctx->h->transfers;
  while (*slot) {
    Transfer *t = *slot;
    if (t->stream_buffer) {
      if (!t->stream_failure) pump_stream(ctx->h->tox, t);
      if (t->stream_failure) {
        cancel_transfer(ctx, slot, t->stream_failure);
        continue;
      }
      request_stream_read(ctx, t);
    }
    slot = &(*slot)->next;
  }
}

static void on_file_chunk_request(Tox *tox, Tox_Friend_Number friend_number, Tox_File_Number file_number,
                                  uint64_t position, size_t length, void *user_data) {
  IterateCtx *ctx = user_data;
  Transfer **slot = find_transfer(ctx->h, friend_number, file_number);
  if (!slot || !(*slot)->outgoing) return;
  Transfer *t = *slot;
  if (length == 0) {
    drop_transfer(slot);
    push_file_event(ctx, "file-done", friend_number, file_number);
    return;
  }
  if (position > t->size || length > t->size - position) {
    cancel_transfer(ctx, slot, "bad-position");
    return;
  }
  if (t->stream_buffer) {
    if (!t->stream_started) {
      t->stream_started = true;
      t->stream_sent = position;
      t->stream_requested = position;
    }
    if (position != t->stream_requested) {
      cancel_transfer(ctx, slot, "bad-position");
      return;
    }
    t->stream_requested += length;
    if (length > t->stream_piece) t->stream_piece = length;
    pump_stream(tox, t);
    return;
  }
  Tox_Err_File_Send_Chunk err;
  if (!tox_file_send_chunk(tox, friend_number, file_number, position, t->outgoing_data + position, length, &err)) {
    cancel_transfer(ctx, slot, "send-failed");
  }
}

static void on_file_recv_control(Tox *tox, Tox_Friend_Number friend_number, Tox_File_Number file_number,
                                 Tox_File_Control control, void *user_data) {
  (void)tox;
  IterateCtx *ctx = user_data;
  if (control != TOX_FILE_CONTROL_CANCEL) return;
  Transfer **slot = find_transfer(ctx->h, friend_number, file_number);
  if (!slot) return;
  drop_transfer(slot);
  push_file_cancel(ctx, friend_number, file_number, "peer");
}

static void on_self_connection(Tox *tox, Tox_Connection status, void *user_data) {
  (void)tox;
  IterateCtx *ctx = user_data;
  napi_value args[] = {make_bool(ctx->env, status != TOX_CONNECTION_NONE)};
  push_event(ctx, "selfConnection", args, 1);
}

static void on_friend_request(Tox *tox, const Tox_Public_Key public_key, const uint8_t message[],
                              size_t length, void *user_data) {
  (void)tox;
  IterateCtx *ctx = user_data;
  napi_value args[] = {make_buffer(ctx->env, public_key, TOX_PUBLIC_KEY_SIZE),
                       make_buffer(ctx->env, message, length)};
  push_event(ctx, "friendRequest", args, 2);
}

static void on_friend_connection(Tox *tox, Tox_Friend_Number friend_number, Tox_Connection status,
                                 void *user_data) {
  (void)tox;
  IterateCtx *ctx = user_data;
  napi_value args[] = {make_u32(ctx->env, friend_number),
                       make_bool(ctx->env, status != TOX_CONNECTION_NONE)};
  push_event(ctx, "friendConnection", args, 2);
  if (status == TOX_CONNECTION_NONE) cancel_friend_transfers(ctx, friend_number);
}

static void on_friend_message(Tox *tox, Tox_Friend_Number friend_number, Tox_Message_Type type,
                              const uint8_t message[], size_t length, void *user_data) {
  (void)tox;
  (void)type;  // actions arrive as ordinary text; the engine warns them as unsealed text
  IterateCtx *ctx = user_data;
  napi_value args[] = {make_u32(ctx->env, friend_number), make_buffer(ctx->env, message, length)};
  push_event(ctx, "friendMessage", args, 2);
}

static void on_read_receipt(Tox *tox, Tox_Friend_Number friend_number,
                            Tox_Friend_Message_Id message_id, void *user_data) {
  (void)tox;
  IterateCtx *ctx = user_data;
  napi_value args[] = {make_u32(ctx->env, friend_number), make_u32(ctx->env, message_id)};
  push_event(ctx, "readReceipt", args, 2);
}

static void on_lossless(Tox *tox, Tox_Friend_Number friend_number, const uint8_t data[],
                        size_t length, void *user_data) {
  (void)tox;
  IterateCtx *ctx = user_data;
  napi_value args[] = {make_u32(ctx->env, friend_number), make_buffer(ctx->env, data, length)};
  push_event(ctx, "lossless", args, 2);
}

static napi_value js_create(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!get_args(env, info, 1, argv)) return NULL;
  napi_valuetype t;
  CHECK(napi_typeof(env, argv[0], &t));
  if (t != napi_object) return throw_type(env, "create: options object required");
  napi_value opts = argv[0];

  Tox_Err_Options_New opt_err;
  Tox_Options *options = tox_options_new(&opt_err);
  if (!options) return throw_code(env, "tox_options_new", "MALLOC");

  tox_options_set_ipv6_enabled(options, opt_bool(env, opts, "ipv6", true));
  tox_options_set_udp_enabled(options, opt_bool(env, opts, "udp", true));
  tox_options_set_local_discovery_enabled(options, opt_bool(env, opts, "localDiscovery", false));
  tox_options_set_hole_punching_enabled(options, opt_bool(env, opts, "holePunching", true));
  tox_options_set_start_port(options, (uint16_t)opt_u32(env, opts, "startPort", 0));
  tox_options_set_end_port(options, (uint16_t)opt_u32(env, opts, "endPort", 0));
  // DNS off: a name would be resolved outside the proxy (docs/DESIGN.md, "Native addon").
  tox_options_set_experimental_disable_dns(options, true);

  char *proxy_host = NULL;
  napi_value v;
  if (prop(env, opts, "proxyType", &v)) {
    char *type = get_string(env, v);
    Tox_Proxy_Type proxy = TOX_PROXY_TYPE_NONE;
    bool ok = type != NULL;
    if (ok && strcmp(type, "socks5") == 0) proxy = TOX_PROXY_TYPE_SOCKS5;
    else if (ok && strcmp(type, "http") == 0) proxy = TOX_PROXY_TYPE_HTTP;
    else if (!ok || strcmp(type, "none") != 0) ok = false;
    free(type);
    if (!ok) {
      tox_options_free(options);
      return throw_type(env, "create: proxyType must be 'none', 'http' or 'socks5'");
    }
    tox_options_set_proxy_type(options, proxy);
    if (proxy != TOX_PROXY_TYPE_NONE) {
      if (!prop(env, opts, "proxyHost", &v) || !(proxy_host = get_string(env, v))) {
        tox_options_free(options);
        return throw_type(env, "create: proxyHost required with a proxy");
      }
      tox_options_set_proxy_host(options, proxy_host);
      tox_options_set_proxy_port(options, (uint16_t)opt_u32(env, opts, "proxyPort", 0));
    }
  }

  // savedata is only read by tox_new, so pointing at the JS buffer is fine.
  if (prop(env, opts, "savedata", &v)) {
    const uint8_t *data;
    size_t length;
    if (!get_bytes(env, v, &data, &length)) {
      tox_options_free(options);
      free(proxy_host);
      return throw_type(env, "create: savedata must be a Uint8Array");
    }
    if (length > 0) {
      tox_options_set_savedata_type(options, TOX_SAVEDATA_TYPE_TOX_SAVE);
      tox_options_set_savedata_data(options, data, length);
    }
  }

  Tox_Err_New err;
  Tox *tox = tox_new(options, &err);
  tox_options_free(options);
  free(proxy_host);
  if (!tox) return throw_code(env, "tox_new", tox_err_new_to_string(err));

  tox_callback_self_connection_status(tox, on_self_connection);
  tox_callback_friend_request(tox, on_friend_request);
  tox_callback_friend_connection_status(tox, on_friend_connection);
  tox_callback_friend_message(tox, on_friend_message);
  tox_callback_friend_read_receipt(tox, on_read_receipt);
  tox_callback_friend_lossless_packet(tox, on_lossless);
  tox_callback_file_recv(tox, on_file_recv);
  tox_callback_file_recv_chunk(tox, on_file_recv_chunk);
  tox_callback_file_chunk_request(tox, on_file_chunk_request);
  tox_callback_file_recv_control(tox, on_file_recv_control);

  Handle *h = malloc(sizeof *h);
  if (!h) {
    tox_kill(tox);
    return throw_code(env, "create", "MALLOC");
  }
  h->tox = tox;
  h->transfers = NULL;
  napi_value handle;
  if (napi_create_external(env, h, finalize_handle, NULL, &handle) != napi_ok) {
    tox_kill(tox);
    free(h);
    return NULL;
  }
  return handle;
}

static napi_value js_kill(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!get_args(env, info, 1, argv)) return NULL;
  void *data = NULL;
  if (napi_get_value_external(env, argv[0], &data) != napi_ok || !data) {
    return throw_type(env, "expected a tox handle");
  }
  Handle *h = data;
  if (h->tox) {
    tox_kill(h->tox);
    h->tox = NULL;
  }
  drop_all_transfers(h);
  return make_undefined(env);
}

static napi_value js_iterate(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!get_args(env, info, 1, argv)) return NULL;
  Handle *h = get_handle(env, argv[0]);
  if (!h) return NULL;
  Tox *tox = h->tox;
  IterateCtx ctx = {.env = env, .count = 0, .failed = false, .h = h};
  CHECK(napi_create_array(env, &ctx.events));
  tox_iterate(tox, &ctx);
  service_streams(&ctx);
  if (ctx.failed) {
    napi_throw_error(env, NULL, "tox iterate: could not record an event");
    return NULL;
  }
  return ctx.events;
}

static napi_value js_iteration_interval(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!get_args(env, info, 1, argv)) return NULL;
  Tox *tox = get_tox(env, argv[0]);
  return tox ? make_u32(env, tox_iteration_interval(tox)) : NULL;
}

static napi_value bootstrap_like(napi_env env, napi_callback_info info, bool tcp) {
  napi_value argv[4];
  if (!get_args(env, info, 4, argv)) return NULL;
  Tox *tox = get_tox(env, argv[0]);
  if (!tox) return NULL;
  uint32_t port;
  const uint8_t *key;
  if (!get_u32(env, argv[2], &port) || port == 0 || port > 65535) return throw_type(env, "bad port");
  if (!get_fixed(env, argv[3], TOX_PUBLIC_KEY_SIZE, &key)) return throw_type(env, "bad node key");
  char *host = get_string(env, argv[1]);
  if (!host) return throw_type(env, "bad host");
  Tox_Err_Bootstrap err;
  bool ok = tcp ? tox_add_tcp_relay(tox, host, (uint16_t)port, key, &err)
                : tox_bootstrap(tox, host, (uint16_t)port, key, &err);
  free(host);
  if (!ok) return throw_code(env, tcp ? "tox_add_tcp_relay" : "tox_bootstrap", tox_err_bootstrap_to_string(err));
  return make_undefined(env);
}

static napi_value js_bootstrap(napi_env env, napi_callback_info info) {
  return bootstrap_like(env, info, false);
}

static napi_value js_add_tcp_relay(napi_env env, napi_callback_info info) {
  return bootstrap_like(env, info, true);
}

static napi_value js_self_address(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!get_args(env, info, 1, argv)) return NULL;
  Tox *tox = get_tox(env, argv[0]);
  if (!tox) return NULL;
  uint8_t address[TOX_ADDRESS_SIZE];
  tox_self_get_address(tox, address);
  return make_buffer(env, address, sizeof address);
}

static napi_value js_self_public_key(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!get_args(env, info, 1, argv)) return NULL;
  Tox *tox = get_tox(env, argv[0]);
  if (!tox) return NULL;
  uint8_t key[TOX_PUBLIC_KEY_SIZE];
  tox_self_get_public_key(tox, key);
  return make_buffer(env, key, sizeof key);
}

static napi_value js_self_dht_id(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!get_args(env, info, 1, argv)) return NULL;
  Tox *tox = get_tox(env, argv[0]);
  if (!tox) return NULL;
  uint8_t key[TOX_PUBLIC_KEY_SIZE];
  tox_self_get_dht_id(tox, key);
  return make_buffer(env, key, sizeof key);
}

static napi_value js_self_udp_port(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!get_args(env, info, 1, argv)) return NULL;
  Tox *tox = get_tox(env, argv[0]);
  if (!tox) return NULL;
  Tox_Err_Get_Port err;
  uint16_t port = tox_self_get_udp_port(tox, &err);
  if (err != TOX_ERR_GET_PORT_OK) return throw_code(env, "tox_self_get_udp_port", tox_err_get_port_to_string(err));
  return make_u32(env, port);
}

static napi_value js_self_connected(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!get_args(env, info, 1, argv)) return NULL;
  Tox *tox = get_tox(env, argv[0]);
  return tox ? make_bool(env, tox_self_get_connection_status(tox) != TOX_CONNECTION_NONE) : NULL;
}

static napi_value js_savedata(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!get_args(env, info, 1, argv)) return NULL;
  Tox *tox = get_tox(env, argv[0]);
  if (!tox) return NULL;
  size_t size = tox_get_savedata_size(tox);
  napi_value out;
  void *data;
  CHECK(napi_create_buffer(env, size, &data, &out));
  tox_get_savedata(tox, data);
  return out;
}

static napi_value js_friend_add(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  if (!get_args(env, info, 3, argv)) return NULL;
  Tox *tox = get_tox(env, argv[0]);
  if (!tox) return NULL;
  const uint8_t *address, *message;
  size_t length;
  if (!get_fixed(env, argv[1], TOX_ADDRESS_SIZE, &address)) return throw_type(env, "bad tox address");
  if (!get_bytes(env, argv[2], &message, &length)) return throw_type(env, "bad request message");
  Tox_Err_Friend_Add err;
  Tox_Friend_Number n = tox_friend_add(tox, address, message, length, &err);
  if (err != TOX_ERR_FRIEND_ADD_OK) return throw_code(env, "tox_friend_add", tox_err_friend_add_to_string(err));
  return make_u32(env, n);
}

static napi_value js_friend_add_norequest(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  if (!get_args(env, info, 2, argv)) return NULL;
  Tox *tox = get_tox(env, argv[0]);
  if (!tox) return NULL;
  const uint8_t *key;
  if (!get_fixed(env, argv[1], TOX_PUBLIC_KEY_SIZE, &key)) return throw_type(env, "bad public key");
  Tox_Err_Friend_Add err;
  Tox_Friend_Number n = tox_friend_add_norequest(tox, key, &err);
  if (err != TOX_ERR_FRIEND_ADD_OK) return throw_code(env, "tox_friend_add_norequest", tox_err_friend_add_to_string(err));
  return make_u32(env, n);
}

static napi_value js_friend_delete(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  if (!get_args(env, info, 2, argv)) return NULL;
  Handle *h = get_handle(env, argv[0]);
  if (!h) return NULL;
  uint32_t n;
  if (!get_u32(env, argv[1], &n)) return throw_type(env, "bad friend number");
  Tox_Err_Friend_Delete err;
  if (!tox_friend_delete(h->tox, n, &err)) return throw_code(env, "tox_friend_delete", tox_err_friend_delete_to_string(err));
  Transfer **slot = &h->transfers;
  while (*slot) {
    if ((*slot)->friend_number == n) drop_transfer(slot);
    else slot = &(*slot)->next;
  }
  return make_undefined(env);
}

static napi_value js_friend_list(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  if (!get_args(env, info, 1, argv)) return NULL;
  Tox *tox = get_tox(env, argv[0]);
  if (!tox) return NULL;
  size_t size = tox_self_get_friend_list_size(tox);
  Tox_Friend_Number *list = malloc((size ? size : 1) * sizeof *list);
  if (!list) return throw_code(env, "friendList", "MALLOC");
  tox_self_get_friend_list(tox, list);
  napi_value out;
  if (napi_create_array_with_length(env, size, &out) != napi_ok) {
    free(list);
    return NULL;
  }
  for (size_t i = 0; i < size; i++) {
    napi_value n = make_u32(env, list[i]);
    if (!n || napi_set_element(env, out, (uint32_t)i, n) != napi_ok) {
      free(list);
      return NULL;
    }
  }
  free(list);
  return out;
}

static napi_value js_friend_public_key(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  if (!get_args(env, info, 2, argv)) return NULL;
  Tox *tox = get_tox(env, argv[0]);
  if (!tox) return NULL;
  uint32_t n;
  if (!get_u32(env, argv[1], &n)) return throw_type(env, "bad friend number");
  uint8_t key[TOX_PUBLIC_KEY_SIZE];
  Tox_Err_Friend_Get_Public_Key err;
  if (!tox_friend_get_public_key(tox, n, key, &err)) {
    return throw_code(env, "tox_friend_get_public_key", tox_err_friend_get_public_key_to_string(err));
  }
  return make_buffer(env, key, sizeof key);
}

static napi_value js_friend_by_public_key(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  if (!get_args(env, info, 2, argv)) return NULL;
  Tox *tox = get_tox(env, argv[0]);
  if (!tox) return NULL;
  const uint8_t *key;
  if (!get_fixed(env, argv[1], TOX_PUBLIC_KEY_SIZE, &key)) return throw_type(env, "bad public key");
  Tox_Err_Friend_By_Public_Key err;
  Tox_Friend_Number n = tox_friend_by_public_key(tox, key, &err);
  if (err == TOX_ERR_FRIEND_BY_PUBLIC_KEY_NOT_FOUND) {
    napi_value out;
    CHECK(napi_get_null(env, &out));
    return out;
  }
  if (err != TOX_ERR_FRIEND_BY_PUBLIC_KEY_OK) {
    return throw_code(env, "tox_friend_by_public_key", tox_err_friend_by_public_key_to_string(err));
  }
  return make_u32(env, n);
}

static napi_value js_friend_connected(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  if (!get_args(env, info, 2, argv)) return NULL;
  Tox *tox = get_tox(env, argv[0]);
  if (!tox) return NULL;
  uint32_t n;
  if (!get_u32(env, argv[1], &n)) return throw_type(env, "bad friend number");
  Tox_Err_Friend_Query err;
  Tox_Connection status = tox_friend_get_connection_status(tox, n, &err);
  if (err != TOX_ERR_FRIEND_QUERY_OK) return throw_code(env, "tox_friend_get_connection_status", tox_err_friend_query_to_string(err));
  return make_bool(env, status != TOX_CONNECTION_NONE);
}

static napi_value js_send_message(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  if (!get_args(env, info, 3, argv)) return NULL;
  Tox *tox = get_tox(env, argv[0]);
  if (!tox) return NULL;
  uint32_t n;
  const uint8_t *text;
  size_t length;
  if (!get_u32(env, argv[1], &n)) return throw_type(env, "bad friend number");
  if (!get_bytes(env, argv[2], &text, &length)) return throw_type(env, "bad message");
  Tox_Err_Friend_Send_Message err;
  Tox_Friend_Message_Id id = tox_friend_send_message(tox, n, TOX_MESSAGE_TYPE_NORMAL, text, length, &err);
  if (err != TOX_ERR_FRIEND_SEND_MESSAGE_OK) {
    return throw_code(env, "tox_friend_send_message", tox_err_friend_send_message_to_string(err));
  }
  return make_u32(env, id);
}

static napi_value js_send_lossless(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  if (!get_args(env, info, 3, argv)) return NULL;
  Tox *tox = get_tox(env, argv[0]);
  if (!tox) return NULL;
  uint32_t n;
  const uint8_t *data;
  size_t length;
  if (!get_u32(env, argv[1], &n)) return throw_type(env, "bad friend number");
  if (!get_bytes(env, argv[2], &data, &length)) return throw_type(env, "bad packet");
  Tox_Err_Friend_Custom_Packet err;
  if (!tox_friend_send_lossless_packet(tox, n, data, length, &err)) {
    return throw_code(env, "tox_friend_send_lossless_packet", tox_err_friend_custom_packet_to_string(err));
  }
  return make_undefined(env);
}

static napi_value js_file_send(napi_env env, napi_callback_info info) {
  napi_value argv[4];
  if (!get_args(env, info, 4, argv)) return NULL;
  Handle *h = get_handle(env, argv[0]);
  if (!h) return NULL;
  uint32_t n;
  const uint8_t *name, *data;
  size_t name_length, size;
  if (!get_u32(env, argv[1], &n)) return throw_type(env, "bad friend number");
  if (!get_bytes(env, argv[2], &name, &name_length)) return throw_type(env, "bad file name");
  if (!get_bytes(env, argv[3], &data, &size)) return throw_type(env, "bad file data");
  if (size == 0 || size > MAX_FILE_SIZE) return throw_code(env, "fileSend", "FILE_SIZE");
  uint8_t *copy = malloc(size);
  if (!copy) return throw_code(env, "fileSend", "MALLOC");
  memcpy(copy, data, size);
  Tox_Err_File_Send err;
  Tox_File_Number file_number = tox_file_send(h->tox, n, TOX_FILE_KIND_DATA, size, NULL, name, name_length, &err);
  if (err != TOX_ERR_FILE_SEND_OK) {
    free(copy);
    return throw_code(env, "tox_file_send", tox_err_file_send_to_string(err));
  }
  if (!add_transfer(h, n, file_number, size, true, copy, NULL)) {
    free(copy);
    tox_file_control(h->tox, n, file_number, TOX_FILE_CONTROL_CANCEL, NULL);
    return throw_code(env, "fileSend", "MALLOC");
  }
  return make_u32(env, file_number);
}

static napi_value js_file_control(napi_env env, napi_callback_info info) {
  napi_value argv[4];
  if (!get_args(env, info, 4, argv)) return NULL;
  Handle *h = get_handle(env, argv[0]);
  if (!h) return NULL;
  uint32_t n, file_number;
  if (!get_u32(env, argv[1], &n)) return throw_type(env, "bad friend number");
  if (!get_u32(env, argv[2], &file_number)) return throw_type(env, "bad file number");
  char *action = get_string(env, argv[3]);
  if (!action) return throw_type(env, "bad file control");
  bool resume = strcmp(action, "resume") == 0;
  bool cancel = strcmp(action, "cancel") == 0;
  free(action);
  if (!resume && !cancel) return throw_type(env, "file control must be 'resume' or 'cancel'");
  Transfer **slot = find_transfer(h, n, file_number);
  if (!slot) return throw_code(env, "fileControl", "NOT_FOUND");
  if (resume && (*slot)->outgoing) return throw_code(env, "fileControl", "DENIED");
  Tox_Err_File_Control err;
  bool ok = tox_file_control(h->tox, n, file_number, resume ? TOX_FILE_CONTROL_RESUME : TOX_FILE_CONTROL_CANCEL, &err);
  if (cancel) drop_transfer(slot);
  if (!ok) return throw_code(env, "tox_file_control", tox_err_file_control_to_string(err));
  return make_undefined(env);
}

static napi_value js_file_send_stream(napi_env env, napi_callback_info info) {
  napi_value argv[4];
  if (!get_args(env, info, 4, argv)) return NULL;
  Handle *h = get_handle(env, argv[0]);
  if (!h) return NULL;
  uint32_t n;
  const uint8_t *file_id;
  uint64_t size;
  if (!get_u32(env, argv[1], &n)) return throw_type(env, "bad friend number");
  if (!get_fixed(env, argv[2], TOX_FILE_ID_LENGTH, &file_id)) return throw_type(env, "bad file id");
  if (!get_u64(env, argv[3], &size)) return throw_type(env, "bad file size");
  if (size == 0 || size > MAX_STREAM_FILE_SIZE) return throw_code(env, "fileSendStream", "FILE_SIZE");
  uint8_t *buffer = malloc(STREAM_BUFFER_BYTES);
  if (!buffer) return throw_code(env, "fileSendStream", "MALLOC");
  static const uint8_t no_name = 0;
  Tox_Err_File_Send err;
  Tox_File_Number file_number = tox_file_send(h->tox, n, STREAM_FILE_KIND, size, file_id, &no_name, 0, &err);
  if (err != TOX_ERR_FILE_SEND_OK) {
    free(buffer);
    return throw_code(env, "tox_file_send", tox_err_file_send_to_string(err));
  }
  if (!add_transfer(h, n, file_number, size, true, NULL, buffer)) {
    free(buffer);
    tox_file_control(h->tox, n, file_number, TOX_FILE_CONTROL_CANCEL, NULL);
    return throw_code(env, "fileSendStream", "MALLOC");
  }
  return make_u32(env, file_number);
}

static napi_value refuse_stream_write(napi_env env, Handle *h, Transfer **slot, const char *code) {
  tox_file_control(h->tox, (*slot)->friend_number, (*slot)->file_number, TOX_FILE_CONTROL_CANCEL, NULL);
  drop_transfer(slot);
  return throw_code(env, "fileStreamWrite", code);
}

static napi_value js_file_stream_write(napi_env env, napi_callback_info info) {
  napi_value argv[5];
  if (!get_args(env, info, 5, argv)) return NULL;
  Handle *h = get_handle(env, argv[0]);
  if (!h) return NULL;
  uint32_t n, file_number;
  uint64_t position;
  const uint8_t *data;
  size_t length;
  if (!get_u32(env, argv[1], &n)) return throw_type(env, "bad friend number");
  if (!get_u32(env, argv[2], &file_number)) return throw_type(env, "bad file number");
  if (!get_u64(env, argv[3], &position)) return throw_type(env, "bad position");
  if (!get_bytes(env, argv[4], &data, &length)) return throw_type(env, "bad file data");
  Transfer **slot = find_transfer(h, n, file_number);
  if (!slot) return throw_code(env, "fileStreamWrite", "NOT_FOUND");
  Transfer *t = *slot;
  if (!t->stream_buffer) return throw_code(env, "fileStreamWrite", "DENIED");
  if (!t->read_pending || position != t->read_position) return refuse_stream_write(env, h, slot, "POSITION");
  if (length != t->read_length) return refuse_stream_write(env, h, slot, "LENGTH");
  if (t->stream_start + t->stream_buffered + length > STREAM_BUFFER_BYTES) {
    memmove(t->stream_buffer, t->stream_buffer + t->stream_start, t->stream_buffered);
    t->stream_start = 0;
  }
  if (t->stream_buffered + length > STREAM_BUFFER_BYTES) return refuse_stream_write(env, h, slot, "LENGTH");
  memcpy(t->stream_buffer + t->stream_start + t->stream_buffered, data, length);
  t->stream_buffered += length;
  t->read_pending = false;
  pump_stream(h->tox, t);
  return make_undefined(env);
}

static napi_value js_file_seek(napi_env env, napi_callback_info info) {
  napi_value argv[4];
  if (!get_args(env, info, 4, argv)) return NULL;
  Handle *h = get_handle(env, argv[0]);
  if (!h) return NULL;
  uint32_t n, file_number;
  uint64_t position;
  if (!get_u32(env, argv[1], &n)) return throw_type(env, "bad friend number");
  if (!get_u32(env, argv[2], &file_number)) return throw_type(env, "bad file number");
  if (!get_u64(env, argv[3], &position)) return throw_type(env, "bad position");
  Transfer **slot = find_transfer(h, n, file_number);
  if (!slot) return throw_code(env, "fileSeek", "NOT_FOUND");
  if ((*slot)->outgoing) return throw_code(env, "fileSeek", "DENIED");
  Tox_Err_File_Seek err;
  if (!tox_file_seek(h->tox, n, file_number, position, &err)) {
    return throw_code(env, "tox_file_seek", tox_err_file_seek_to_string(err));
  }
  (*slot)->expected_position = position;
  return make_undefined(env);
}

static napi_value js_constants(napi_env env) {
  napi_value obj;
  CHECK(napi_create_object(env, &obj));
  struct { const char *name; uint32_t value; } items[] = {
      {"versionMajor", tox_version_major()},
      {"versionMinor", tox_version_minor()},
      {"versionPatch", tox_version_patch()},
      {"maxMessageLength", tox_max_message_length()},
      {"maxCustomPacketSize", tox_max_custom_packet_size()},
      {"maxFriendRequestLength", tox_max_friend_request_length()},
      {"addressSize", tox_address_size()},
      {"publicKeySize", tox_public_key_size()},
      {"maxFilenameLength", tox_max_filename_length()},
      {"maxFileSize", MAX_FILE_SIZE},
  };
  for (size_t i = 0; i < sizeof items / sizeof items[0]; i++) {
    napi_value v = make_u32(env, items[i].value);
    if (!v) return NULL;
    CHECK(napi_set_named_property(env, obj, items[i].name, v));
  }
  napi_value stream_max = make_u64(env, MAX_STREAM_FILE_SIZE);
  if (!stream_max) return NULL;
  CHECK(napi_set_named_property(env, obj, "maxStreamFileSize", stream_max));
  napi_value file_id_length = make_u32(env, TOX_FILE_ID_LENGTH);
  if (!file_id_length) return NULL;
  CHECK(napi_set_named_property(env, obj, "fileIdLength", file_id_length));
  return obj;
}

static napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor fns[] = {
      {"create", NULL, js_create, NULL, NULL, NULL, napi_enumerable, NULL},
      {"kill", NULL, js_kill, NULL, NULL, NULL, napi_enumerable, NULL},
      {"iterate", NULL, js_iterate, NULL, NULL, NULL, napi_enumerable, NULL},
      {"iterationInterval", NULL, js_iteration_interval, NULL, NULL, NULL, napi_enumerable, NULL},
      {"bootstrap", NULL, js_bootstrap, NULL, NULL, NULL, napi_enumerable, NULL},
      {"addTcpRelay", NULL, js_add_tcp_relay, NULL, NULL, NULL, napi_enumerable, NULL},
      {"selfAddress", NULL, js_self_address, NULL, NULL, NULL, napi_enumerable, NULL},
      {"selfPublicKey", NULL, js_self_public_key, NULL, NULL, NULL, napi_enumerable, NULL},
      {"selfDhtId", NULL, js_self_dht_id, NULL, NULL, NULL, napi_enumerable, NULL},
      {"selfUdpPort", NULL, js_self_udp_port, NULL, NULL, NULL, napi_enumerable, NULL},
      {"selfConnected", NULL, js_self_connected, NULL, NULL, NULL, napi_enumerable, NULL},
      {"savedata", NULL, js_savedata, NULL, NULL, NULL, napi_enumerable, NULL},
      {"friendAdd", NULL, js_friend_add, NULL, NULL, NULL, napi_enumerable, NULL},
      {"friendAddNorequest", NULL, js_friend_add_norequest, NULL, NULL, NULL, napi_enumerable, NULL},
      {"friendDelete", NULL, js_friend_delete, NULL, NULL, NULL, napi_enumerable, NULL},
      {"friendList", NULL, js_friend_list, NULL, NULL, NULL, napi_enumerable, NULL},
      {"friendPublicKey", NULL, js_friend_public_key, NULL, NULL, NULL, napi_enumerable, NULL},
      {"friendByPublicKey", NULL, js_friend_by_public_key, NULL, NULL, NULL, napi_enumerable, NULL},
      {"friendConnected", NULL, js_friend_connected, NULL, NULL, NULL, napi_enumerable, NULL},
      {"sendMessage", NULL, js_send_message, NULL, NULL, NULL, napi_enumerable, NULL},
      {"sendLossless", NULL, js_send_lossless, NULL, NULL, NULL, napi_enumerable, NULL},
      {"fileSend", NULL, js_file_send, NULL, NULL, NULL, napi_enumerable, NULL},
      {"fileControl", NULL, js_file_control, NULL, NULL, NULL, napi_enumerable, NULL},
      {"fileSeek", NULL, js_file_seek, NULL, NULL, NULL, napi_enumerable, NULL},
      {"fileSendStream", NULL, js_file_send_stream, NULL, NULL, NULL, napi_enumerable, NULL},
      {"fileStreamWrite", NULL, js_file_stream_write, NULL, NULL, NULL, napi_enumerable, NULL},
  };
  CHECK(napi_define_properties(env, exports, sizeof fns / sizeof fns[0], fns));
  napi_value constants = js_constants(env);
  if (!constants) return NULL;
  CHECK(napi_set_named_property(env, exports, "constants", constants));
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
