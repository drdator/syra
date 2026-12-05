//! Helpers for the parity tests: load what the TypeScript engine rendered (see
//! `rust/parity/README` in PORTING.md) and compare a Rust render against it.
#![allow(dead_code)]

use std::path::PathBuf;

/// `rust/parity/out`, where the reference generators write.
pub fn out_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("parity").join("out")
}

fn read(name: &str) -> Vec<u8> {
    let path = out_dir().join(name);
    std::fs::read(&path).unwrap_or_else(|e| {
        panic!(
            "cannot read {}: {e}\nGenerate the references first: npx vitest run --config rust/parity/vitest.config.ts",
            path.display()
        )
    })
}

/// A reference written by `writeF32(name, data)`: little-endian f32 samples.
pub fn load_f32(name: &str) -> Vec<f32> {
    let bytes = read(&format!("{name}.f32"));
    assert!(bytes.len() % 4 == 0, "{name}.f32: length is not a multiple of 4");
    bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect()
}

/// A scenario written by `writeJson(name, value)`.
pub fn load_json(name: &str) -> serde_json::Value {
    serde_json::from_slice(&read(&format!("{name}.json"))).unwrap_or_else(|e| panic!("{name}.json: {e}"))
}

#[derive(Debug, Clone, Copy)]
pub struct Diff {
    pub len: usize,
    /// Largest absolute difference and where.
    pub max_abs: f64,
    pub at: usize,
    /// First index where the two differ by more than 1e-9, if any.
    pub first: Option<usize>,
    /// RMS of the difference, and of the reference.
    pub rms: f64,
    pub ref_rms: f64,
    /// Samples that are not bit-identical.
    pub inexact: usize,
}

pub fn diff(actual: &[f32], expected: &[f32]) -> Diff {
    assert_eq!(actual.len(), expected.len(), "lengths differ: rust {} vs reference {}", actual.len(), expected.len());
    let mut d = Diff { len: actual.len(), max_abs: 0.0, at: 0, first: None, rms: 0.0, ref_rms: 0.0, inexact: 0 };
    let mut sum = 0.0f64;
    let mut ref_sum = 0.0f64;
    for (i, (&a, &e)) in actual.iter().zip(expected).enumerate() {
        assert!(a.is_finite(), "rust output is not finite at {i}: {a}");
        let x = (a as f64 - e as f64).abs();
        if a.to_bits() != e.to_bits() {
            d.inexact += 1;
        }
        if x > 1e-9 && d.first.is_none() {
            d.first = Some(i);
        }
        if x > d.max_abs {
            d.max_abs = x;
            d.at = i;
        }
        sum += x * x;
        ref_sum += (e as f64) * (e as f64);
    }
    let n = actual.len().max(1) as f64;
    d.rms = (sum / n).sqrt();
    d.ref_rms = (ref_sum / n).sqrt();
    d
}

/// Compare and fail if the largest difference exceeds `tol`. Prints a line per comparison (run
/// tests with `-- --nocapture` to see them).
pub fn assert_close(label: &str, actual: &[f32], expected: &[f32], tol: f64) -> Diff {
    let d = diff(actual, expected);
    println!(
        "parity {label}: {} samples, max |diff| {:.3e} at {}, rms diff {:.3e} (reference rms {:.3e}), {} not bit-identical",
        d.len, d.max_abs, d.at, d.rms, d.ref_rms, d.inexact
    );
    if d.max_abs > tol {
        let from = d.first.unwrap_or(d.at);
        let lo = from.saturating_sub(2);
        let hi = (from + 6).min(actual.len());
        panic!(
            "parity {label}: max |diff| {:.3e} > {:.1e}; first deviation at {from}\n  rust      {:?}\n  reference {:?}",
            d.max_abs,
            tol,
            &actual[lo..hi],
            &expected[lo..hi]
        );
    }
    d
}
