//! The C API (see `include/syra.h`). Two ways in:
//!
//!  - `syra_*`: the engine on one thread. The WebAssembly build inside the AudioWorklet (messages
//!    and rendering both happen on the audio thread there) and offline rendering.
//!  - `syra_host_*`: the engine behind a realtime audio callback, with messages posted from
//!    another thread (the iOS app). See `host`.
//!
//! Messages in and reports out are JSON text: the protocol of `engine::message` and
//! `engine::events`, the same one the web app speaks to its worklet.

use std::alloc::{alloc, dealloc, Layout};
use std::slice;

use crate::engine::events::EventSink;
use crate::engine::message;
use crate::engine::render::RenderPlan;
use crate::engine::SynthCore;

pub struct Engine {
    core: SynthCore,
    sink: EventSink,
    events: String,
    plan: Option<RenderPlan>,
}

const ALIGN: usize = 8;

/// Memory for the caller to fill (a message, or audio buffers), aligned for floats and doubles.
/// The WebAssembly host has no other way to get at memory.
#[no_mangle]
pub extern "C" fn syra_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    match Layout::from_size_align(len, ALIGN) {
        Ok(layout) => unsafe { alloc(layout) },
        Err(_) => std::ptr::null_mut(),
    }
}

/// # Safety
/// `ptr` must come from `syra_alloc(len)` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn syra_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, ALIGN) {
        dealloc(ptr, layout);
    }
}

/// A new engine, or null if the sample rate is not a positive finite number.
#[no_mangle]
pub extern "C" fn syra_new(sample_rate: f64) -> *mut Engine {
    match SynthCore::new(sample_rate) {
        Some(core) => Box::into_raw(Box::new(Engine {
            core,
            sink: EventSink::new(),
            events: String::with_capacity(16 * 1024),
            plan: None,
        })),
        None => std::ptr::null_mut(),
    }
}

/// # Safety
/// `engine` must come from `syra_new` and not have been freed.
#[no_mangle]
pub unsafe extern "C" fn syra_free(engine: *mut Engine) {
    if !engine.is_null() {
        drop(Box::from_raw(engine));
    }
}

/// Apply one message (JSON text). Returns 1, or 0 if it is not valid JSON.
///
/// # Safety
/// `engine` must be a live engine, `json` must point to `len` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn syra_message(engine: *mut Engine, json: *const u8, len: usize) -> i32 {
    let e = match engine.as_mut() {
        Some(e) => e,
        None => return 0,
    };
    if json.is_null() {
        return 0;
    }
    message::handle_json(&mut e.core, slice::from_raw_parts(json, len)) as i32
}

/// Render the next `frames` frames.
///
/// # Safety
/// `engine` must be a live engine, `left` and `right` must each point to `frames` writable floats
/// and must not overlap.
#[no_mangle]
pub unsafe extern "C" fn syra_process(engine: *mut Engine, left: *mut f32, right: *mut f32, frames: usize) {
    let e = match engine.as_mut() {
        Some(e) => e,
        None => return,
    };
    if left.is_null() || right.is_null() {
        return;
    }
    e.core.process(slice::from_raw_parts_mut(left, frames), slice::from_raw_parts_mut(right, frames), frames);
}

/// Collect what the engine has to report since the last call, as a JSON array, and return its
/// length in bytes (0 = nothing). Read it at `syra_events_ptr` before the next call.
///
/// # Safety
/// `engine` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn syra_events(engine: *mut Engine) -> usize {
    let e = match engine.as_mut() {
        Some(e) => e,
        None => return 0,
    };
    e.sink.drain_from(&mut e.core);
    e.events.clear();
    if e.sink.is_empty() {
        return 0;
    }
    e.events.push('[');
    e.sink.write_json(&mut e.events);
    e.events.push(']');
    e.events.len()
}

/// # Safety
/// `engine` must be a live engine.
#[no_mangle]
pub unsafe extern "C" fn syra_events_ptr(engine: *const Engine) -> *const u8 {
    match engine.as_ref() {
        Some(e) => e.events.as_ptr(),
        None => std::ptr::null(),
    }
}

/// Offline rendering, on a fresh engine: load `song` (JSON text), start it playing and return the
/// number of frames the whole render has. `pattern_mode` != 0: `bars` bars of the selected
/// patterns (NaN = the default, 4); otherwise the whole arrangement once. `tail_seconds` more are
/// rendered after the last bar (NaN = the default, 2). Then call `syra_render` until it returns 0.
///
/// # Safety
/// `engine` must be a live engine, `song` must point to `len` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn syra_render_start(
    engine: *mut Engine,
    song: *const u8,
    len: usize,
    pattern_mode: i32,
    bars: f64,
    tail_seconds: f64,
) -> f64 {
    let e = match engine.as_mut() {
        Some(e) => e,
        None => return 0.0,
    };
    let song: Option<serde_json::Value> =
        if song.is_null() { None } else { serde_json::from_slice(slice::from_raw_parts(song, len)).ok() };
    let plan = RenderPlan::start(&mut e.core, song.as_ref(), pattern_mode != 0, bars, tail_seconds);
    let total = plan.total_frames as f64;
    e.plan = Some(plan);
    total
}

/// Render the next frames of the plan (at most `frames`); returns how many were written, 0 when
/// the render is complete.
///
/// # Safety
/// `engine` must be a live engine, `left` and `right` must each point to `frames` writable floats
/// and must not overlap.
#[no_mangle]
pub unsafe extern "C" fn syra_render(engine: *mut Engine, left: *mut f32, right: *mut f32, frames: usize) -> usize {
    let e = match engine.as_mut() {
        Some(e) => e,
        None => return 0,
    };
    if left.is_null() || right.is_null() {
        return 0;
    }
    match e.plan.as_mut() {
        Some(plan) => {
            plan.render(&mut e.core, slice::from_raw_parts_mut(left, frames), slice::from_raw_parts_mut(right, frames))
        }
        None => 0,
    }
}

// ---------------------------------------------------------------------------------------------
// The engine behind an audio callback. Not in the WebAssembly build: there is one thread there.
// ---------------------------------------------------------------------------------------------

#[cfg(not(target_family = "wasm"))]
pub use threaded::*;

#[cfg(not(target_family = "wasm"))]
mod threaded {
    use std::slice;

    use crate::host::Host;

    pub struct HostHandle {
        host: Host,
        events: std::sync::Mutex<String>,
    }

    /// A new engine for a realtime host, or null if the sample rate is not a positive finite number.
    #[no_mangle]
    pub extern "C" fn syra_host_new(sample_rate: f64) -> *mut HostHandle {
        match Host::new(sample_rate) {
            Some(host) => Box::into_raw(Box::new(HostHandle {
                host,
                events: std::sync::Mutex::new(String::with_capacity(16 * 1024)),
            })),
            None => std::ptr::null_mut(),
        }
    }

    /// # Safety
    /// `host` must come from `syra_host_new`, not have been freed, and no other call on it may be
    /// under way or follow.
    #[no_mangle]
    pub unsafe extern "C" fn syra_host_free(host: *mut HostHandle) {
        if !host.is_null() {
            drop(Box::from_raw(host));
        }
    }

    /// Queue one message (JSON text) for the audio thread. Returns 1, or 0 if it is not valid JSON.
    /// Any thread but the audio thread.
    ///
    /// # Safety
    /// `host` must be a live host, `json` must point to `len` readable bytes.
    #[no_mangle]
    pub unsafe extern "C" fn syra_host_post(host: *const HostHandle, json: *const u8, len: usize) -> i32 {
        match host.as_ref() {
            Some(h) if !json.is_null() => h.host.post(slice::from_raw_parts(json, len)) as i32,
            _ => 0,
        }
    }

    /// Render the next `frames` frames. The audio thread; never blocks.
    ///
    /// # Safety
    /// `host` must be a live host, `left` and `right` must each point to `frames` writable floats and
    /// must not overlap.
    #[no_mangle]
    pub unsafe extern "C" fn syra_host_render(host: *const HostHandle, left: *mut f32, right: *mut f32, frames: usize) {
        if let Some(h) = host.as_ref() {
            if !left.is_null() && !right.is_null() {
                h.host.render(slice::from_raw_parts_mut(left, frames), slice::from_raw_parts_mut(right, frames));
            }
        }
    }

    /// Apply the queued messages now, without rendering: call after posting while the audio callback
    /// is not running. Any thread but the audio thread.
    ///
    /// # Safety
    /// `host` must be a live host.
    #[no_mangle]
    pub unsafe extern "C" fn syra_host_flush(host: *const HostHandle) {
        if let Some(h) = host.as_ref() {
            h.host.flush();
        }
    }

    /// What the engine has reported since the last call, as a JSON array: returns its length in
    /// bytes (0 = nothing) and points `*out` at the text, which stays valid until the next call.
    /// One thread at a time, never the audio thread.
    ///
    /// # Safety
    /// `host` must be a live host, `out` must be writable.
    #[no_mangle]
    pub unsafe extern "C" fn syra_host_poll(host: *const HostHandle, out: *mut *const u8) -> usize {
        let h = match host.as_ref() {
            Some(h) => h,
            None => return 0,
        };
        let mut buf = h.events.lock().unwrap_or_else(|p| p.into_inner());
        buf.clear();
        buf.push('[');
        let n = h.host.poll(&mut buf);
        if n == 0 {
            buf.clear();
            return 0;
        }
        buf.push(']');
        if !out.is_null() {
            *out = buf.as_ptr();
        }
        buf.len()
    }
}
