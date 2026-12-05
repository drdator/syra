/*
 * SYRA's audio engine: the C API of the Rust crate in this folder (src/ffi.rs).
 *
 * Messages in and reports out are JSON text (UTF-8, not NUL-terminated): the protocol the web
 * app speaks to its AudioWorklet (src/engine/protocol.ts in the web app; rust/src/engine/message.rs
 * and events.rs here).
 *
 *   messages   {"t":"load","song":{...}}  {"t":"p","i":12,"v":0.5}  {"t":"play","bar":0}  {"t":"stop"}  ...
 *   reports    [{"t":"pos","playing":true,"mode":"song","step":17,"a":[0,0,1,0,-1,0]},
 *               {"t":"meter","d":[...5 device peaks...],"m":[left,right]},
 *               {"t":"pq","i":12,"v":0.5}]
 */
#ifndef SYRA_H
#define SYRA_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ---------------------------------------------------------------------------------------------
 * The engine behind a realtime audio callback, with messages posted from another thread.
 * ------------------------------------------------------------------------------------------ */

typedef struct SyraHost SyraHost;

/* A new engine, or NULL if the sample rate is not a positive finite number. */
SyraHost *syra_host_new(double sample_rate);

/* No other call on `host` may be under way or follow. */
void syra_host_free(SyraHost *host);

/* Queue one message for the audio thread. Returns 1, or 0 if it is not valid JSON.
 * Any thread but the audio thread. */
int32_t syra_host_post(const SyraHost *host, const uint8_t *json, size_t len);

/* Render the next `frames` frames into `left` and `right` (which must not overlap).
 * The audio thread; never blocks and, in the steady state, never allocates. */
void syra_host_render(const SyraHost *host, float *left, float *right, size_t frames);

/* Apply the queued messages now, without rendering: call after posting while the audio callback
 * is not running, so that edits do not pile up and their reports still come.
 * Any thread but the audio thread. */
void syra_host_flush(const SyraHost *host);

/* What the engine has reported since the last call, as a JSON array: returns its length in bytes
 * (0 = nothing) and points *out at the text, which stays valid until the next call.
 * One thread at a time, never the audio thread. */
size_t syra_host_poll(const SyraHost *host, const uint8_t **out);

/* ---------------------------------------------------------------------------------------------
 * The engine on one thread: messages, rendering and reports all from the same thread (the
 * WebAssembly build inside an AudioWorklet, and offline rendering).
 * ------------------------------------------------------------------------------------------ */

typedef struct SyraEngine SyraEngine;

/* A new engine, or NULL if the sample rate is not a positive finite number. */
SyraEngine *syra_new(double sample_rate);
void syra_free(SyraEngine *engine);

/* Apply one message. Returns 1, or 0 if it is not valid JSON. */
int32_t syra_message(SyraEngine *engine, const uint8_t *json, size_t len);

/* Render the next `frames` frames into `left` and `right` (which must not overlap). */
void syra_process(SyraEngine *engine, float *left, float *right, size_t frames);

/* Collect the reports since the last call as a JSON array and return its length in bytes
 * (0 = nothing); read it at syra_events_ptr before the next call. */
size_t syra_events(SyraEngine *engine);
const uint8_t *syra_events_ptr(const SyraEngine *engine);

/* Offline rendering, on a fresh engine: load `song` (JSON), start it playing and return the
 * number of frames the whole render has. pattern_mode != 0: `bars` bars of the selected patterns
 * (NaN = 4); otherwise the whole arrangement once. `tail_seconds` more are rendered after the
 * last bar (NaN = 2). Then call syra_render until it returns 0. */
double syra_render_start(SyraEngine *engine, const uint8_t *song, size_t len, int32_t pattern_mode, double bars, double tail_seconds);

/* Render the next frames of the plan (at most `frames`); returns how many were written. */
size_t syra_render(SyraEngine *engine, float *left, float *right, size_t frames);

/* Memory inside the library for the caller to fill, 8-byte aligned (WebAssembly hosts have no
 * other way to pass bytes in). */
uint8_t *syra_alloc(size_t len);
void syra_dealloc(uint8_t *ptr, size_t len);

#ifdef __cplusplus
}
#endif

#endif /* SYRA_H */
