//! The engine behind an audio callback: for hosts where messages arrive on one thread (the UI's)
//! and audio is rendered on another (a realtime one), as in the iOS app.
//!
//! The audio thread never waits for the other one. Messages are parsed where they are posted and
//! queued; `render` takes the queue with a `try_lock` and applies it before rendering (if the
//! lock is taken at that moment, the messages wait one more buffer). Reports go the other way
//! through the same door. A message that has been applied is handed back to be freed by the
//! posting thread, so the audio thread does not free memory either (as long as the queues stay
//! within their capacity).

use std::collections::VecDeque;
use std::sync::{Mutex, TryLockError};

use serde_json::Value;

use crate::engine::events::EventSink;
use crate::engine::message;
use crate::engine::scope::Scope;
use crate::engine::SynthCore;

/// Applied messages kept for the posting thread to free.
const TRASH: usize = 256;

/// What both threads touch, briefly.
struct Shared {
    inbox: VecDeque<Value>,
    sink: EventSink,
    trash: Vec<Value>,
    /// The core's scope as it was after the last buffer, if the host has one.
    scope: Option<Box<Scope>>,
}

/// What only the audio thread touches.
struct Audio {
    core: SynthCore,
    inbox: VecDeque<Value>,
    trash: Vec<Value>,
}

pub struct Host {
    shared: Mutex<Shared>,
    audio: Mutex<Audio>,
}

impl Host {
    /// `None` if the sample rate is not a positive finite number.
    pub fn new(sample_rate: f64) -> Option<Self> {
        Self::make(sample_rate, false)
    }

    /// As `new`, for a host that draws the sound: the engine keeps the last samples of every
    /// channel, and `read_scope` hands them out.
    pub fn with_scope(sample_rate: f64) -> Option<Self> {
        Self::make(sample_rate, true)
    }

    fn make(sample_rate: f64, scope: bool) -> Option<Self> {
        let mut core = SynthCore::new(sample_rate)?;
        if scope {
            core.enable_scope();
        }
        Some(Self {
            shared: Mutex::new(Shared {
                inbox: VecDeque::with_capacity(TRASH),
                sink: EventSink::new(),
                trash: Vec::with_capacity(TRASH),
                scope: scope.then(|| Box::new(Scope::new())),
            }),
            audio: Mutex::new(Audio { core, inbox: VecDeque::with_capacity(TRASH), trash: Vec::with_capacity(TRASH) }),
        })
    }

    /// Queue one message (JSON text, see `engine::message`) for the audio thread. Any thread but
    /// the audio thread. Returns false if it is not valid JSON.
    pub fn post(&self, json: &[u8]) -> bool {
        let m: Value = match serde_json::from_slice(json) {
            Ok(m) => m,
            Err(_) => return false,
        };
        let trash: Vec<Value> = {
            let mut s = lock(&self.shared);
            s.inbox.push_back(m);
            s.trash.drain(..).collect()
        };
        drop(trash); // freed here, outside the lock
        true
    }

    /// Render the next `left.len()` frames (the shorter of the two). The audio thread; never blocks.
    pub fn render(&self, left: &mut [f32], right: &mut [f32]) {
        let frames = left.len().min(right.len());
        let mut guard = match self.audio.try_lock() {
            Ok(g) => g,
            Err(TryLockError::Poisoned(p)) => p.into_inner(),
            Err(TryLockError::WouldBlock) => {
                // Someone else is rendering or flushing (never the case for a well-behaved host).
                left[..frames].fill(0.0);
                right[..frames].fill(0.0);
                return;
            }
        };
        let a = &mut *guard;
        self.exchange(a, true);
        a.core.process(left, right, frames);
        if let Some(mut s) = try_lock(&self.shared) {
            s.sink.drain_from(&mut a.core);
            if let (Some(to), Some(from)) = (s.scope.as_deref_mut(), a.core.scope()) {
                to.copy_from(from);
            }
        }
    }

    /// Apply the queued messages now, without rendering: for when the audio callback is not
    /// running (the host has paused its audio), so that edits made meanwhile do not pile up and
    /// their reports still come. Any thread but the audio thread; waits for a render under way.
    pub fn flush(&self) {
        let mut guard = lock(&self.audio);
        let a = &mut *guard;
        self.exchange(a, false);
        lock(&self.shared).sink.drain_from(&mut a.core);
    }

    /// Take the queued messages and apply them; hand applied ones back for freeing.
    fn exchange(&self, a: &mut Audio, realtime: bool) {
        let shared = if realtime { try_lock(&self.shared) } else { Some(lock(&self.shared)) };
        if let Some(mut s) = shared {
            if a.inbox.is_empty() {
                std::mem::swap(&mut a.inbox, &mut s.inbox);
            }
            while s.trash.len() < s.trash.capacity() {
                match a.trash.pop() {
                    Some(m) => s.trash.push(m),
                    None => break,
                }
            }
        }
        while let Some(m) = a.inbox.pop_front() {
            message::handle(&mut a.core, &m);
            if a.trash.len() < a.trash.capacity() {
                a.trash.push(m);
            }
        }
    }

    /// Copy the last samples of every channel, as they were after the latest buffer, into
    /// `into`. False (and nothing copied) for a host made without a scope. Any thread but the
    /// audio thread.
    pub fn read_scope(&self, into: &mut Scope) -> bool {
        match lock(&self.shared).scope.as_deref() {
            Some(scope) => {
                into.copy_from(scope);
                true
            }
            None => false,
        }
    }

    /// Append what the engine has reported since the last call to `out`, as JSON messages
    /// separated by commas (see `engine::events`). Returns how many. Any thread but the audio thread.
    pub fn poll(&self, out: &mut String) -> usize {
        lock(&self.shared).sink.write_json(out)
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn try_lock<T>(m: &Mutex<T>) -> Option<std::sync::MutexGuard<'_, T>> {
    match m.try_lock() {
        Ok(g) => Some(g),
        Err(TryLockError::Poisoned(p)) => Some(p.into_inner()),
        Err(TryLockError::WouldBlock) => None,
    }
}
