//! Automation as the engine plays it (port of `expandRamps` in `src/model/automation.ts`).

use super::params::{ParamKind, Params};

/// One automation event: song time in steps, dense param index, value.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AutoEvent {
    pub t: f64,
    pub p: usize,
    pub v: f64,
}

/// How far apart, in steps, the values are that the engine plays along a ramp.
pub const RAMP_RESOLUTION: f64 = 0.125;

/// The value a ramp from (t0, v0) to (t1, v1) has at t.
fn lerp_at(t0: f64, v0: f64, t1: f64, v1: f64, t: f64) -> f64 {
    if t1 > t0 {
        v0 + ((v1 - v0) * (t - t0)) / (t1 - t0)
    } else {
        v1
    }
}

/// The automation as values that hold (what the engine plays): every ramp of a knob is cut into
/// values RAMP_RESOLUTION steps apart, on a grid counted from the ramp's start. Sorted by time;
/// events at the same time keep their order. Knobs glide from point to point; switches and menus
/// jump.
pub fn expand_ramps(events: &[AutoEvent], params: &Params) -> Vec<AutoEvent> {
    let n = events.len();
    // next[i] = the next event of the same param, or -1.
    let mut next = vec![-1isize; n];
    let mut seen = vec![-1isize; params.len()];
    for i in (0..n).rev() {
        let p = events[i].p;
        next[i] = seen[p];
        seen[p] = i as isize;
    }
    let mut out: Vec<AutoEvent> = Vec::with_capacity(n);
    for i in 0..n {
        let e = events[i];
        out.push(e);
        let j = next[i];
        if j < 0 {
            continue;
        }
        let nx = events[j as usize];
        if nx.t <= e.t || nx.v == e.v {
            continue;
        }
        if params.specs[e.p].kind != ParamKind::Knob {
            continue;
        }
        let mut k = 1.0f64;
        loop {
            let t = e.t + k * RAMP_RESOLUTION;
            if t >= nx.t - 1e-9 {
                break;
            }
            out.push(AutoEvent { t, p: e.p, v: lerp_at(e.t, e.v, nx.t, nx.v, t) });
            k += 1.0;
        }
    }
    // Stable: a ramp's values come after the point they start from, before later ones.
    out.sort_by(|a, b| a.t.partial_cmp(&b.t).unwrap_or(std::cmp::Ordering::Equal));
    out
}
