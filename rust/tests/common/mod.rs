//! Helpers for the engine's tests: load the scenarios that `rust/scenarios/*.gen.ts` write, and
//! check what the engine renders from them against the fingerprints kept in `rust/tests/golden`.
//! See `rust/TESTING.md`.
#![allow(dead_code)]

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

/// `rust/scenarios/out`, where the scenario generators write.
pub fn out_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("scenarios").join("out")
}

fn read(name: &str) -> Vec<u8> {
    let path = out_dir().join(name);
    std::fs::read(&path).unwrap_or_else(|e| {
        panic!(
            "cannot read {}: {e}\nWrite the scenarios first: npx vitest run --config rust/scenarios/vitest.config.ts",
            path.display()
        )
    })
}

/// A signal written by `writeF32(name, data)`: little-endian f32 samples.
pub fn load_f32(name: &str) -> Vec<f32> {
    let bytes = read(&format!("{name}.f32"));
    assert!(bytes.len().is_multiple_of(4), "{name}.f32: length is not a multiple of 4");
    bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect()
}

/// A signal written by `writeF64(name, data)`: little-endian f64.
pub fn load_f64(name: &str) -> Vec<f64> {
    let bytes = read(&format!("{name}.f64"));
    assert!(bytes.len().is_multiple_of(8), "{name}.f64: length is not a multiple of 8");
    bytes.chunks_exact(8).map(|b| f64::from_le_bytes(b.try_into().expect("8 bytes"))).collect()
}

/// A scenario written by `writeJson(name, value)`.
pub fn load_json(name: &str) -> serde_json::Value {
    serde_json::from_slice(&read(&format!("{name}.json"))).unwrap_or_else(|e| panic!("{name}.json: {e}"))
}

// ---- golden fingerprints -------------------------------------------------------------------------
//
// The engine renders the same samples on every target (its arithmetic is IEEE 754 and its library
// functions are the `libm` crate's: see src/math.rs), so a render is pinned by a hash of its bits.
// `rust/tests/golden/<suite>.txt` has a line per render:
//
//     name  values  hash  peak  rms
//
// The hash decides. Peak and RMS are there for people: when a render changes they tell a
// difference in the last place from another sound.

/// What a golden line says about a render.
#[derive(Debug, Clone, PartialEq)]
pub struct Golden {
    /// Number of values.
    pub len: usize,
    /// FNV-1a (64 bits) of the values' bits, little-endian.
    pub hash: u64,
    /// Largest magnitude, and the RMS, as written in the file.
    pub peak: String,
    pub rms: String,
}

impl Golden {
    fn of(len: usize, hash: u64, peak: f64, sum_of_squares: f64) -> Self {
        let rms = (sum_of_squares / len.max(1) as f64).sqrt();
        Golden { len, hash, peak: format!("{peak:.6e}"), rms: format!("{rms:.6e}") }
    }

    fn line(&self, name: &str) -> String {
        format!("{name} {} {:016x} {} {}", self.len, self.hash, self.peak, self.rms)
    }
}

const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

fn fnv(mut hash: u64, bytes: &[u8]) -> u64 {
    for &b in bytes {
        hash = (hash ^ b as u64).wrapping_mul(FNV_PRIME);
    }
    hash
}

fn fingerprint32(label: &str, x: &[f32]) -> Golden {
    let (mut hash, mut peak, mut sum) = (FNV_OFFSET, 0.0f64, 0.0f64);
    for (i, &v) in x.iter().enumerate() {
        assert!(v.is_finite(), "{label}: not finite at {i}: {v}");
        hash = fnv(hash, &v.to_bits().to_le_bytes());
        peak = peak.max((v as f64).abs());
        sum += (v as f64) * (v as f64);
    }
    Golden::of(x.len(), hash, peak, sum)
}

fn fingerprint64(label: &str, x: &[f64]) -> Golden {
    let (mut hash, mut peak, mut sum) = (FNV_OFFSET, 0.0f64, 0.0f64);
    for (i, &v) in x.iter().enumerate() {
        assert!(v.is_finite(), "{label}: not finite at {i}: {v}");
        hash = fnv(hash, &v.to_bits().to_le_bytes());
        peak = peak.max(v.abs());
        sum += v * v;
    }
    Golden::of(x.len(), hash, peak, sum)
}

fn golden_path(suite: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join("golden").join(format!("{suite}.txt"))
}

type Suite = BTreeMap<String, Golden>;

/// The golden files read so far, by suite. (Tests of one file run on several threads.)
static SUITES: Mutex<BTreeMap<String, Suite>> = Mutex::new(BTreeMap::new());

fn parse(suite: &str, text: &str) -> Suite {
    let mut entries = Suite::new();
    for (n, line) in text.lines().enumerate() {
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let f: Vec<&str> = line.split(' ').collect();
        let fields =
            if f.len() == 5 { f[1].parse::<usize>().ok().zip(u64::from_str_radix(f[2], 16).ok()) } else { None };
        let Some((len, hash)) = fields else {
            panic!("{}: line {} is not `name values hash peak rms`", golden_path(suite).display(), n + 1);
        };
        entries.insert(f[0].to_string(), Golden { len, hash, peak: f[3].to_string(), rms: f[4].to_string() });
    }
    entries
}

fn write(suite: &str, entries: &Suite) {
    let mut text = String::from(
        "# What the engine renders from each scenario: name, number of values, hash of their bits, peak, RMS.\n\
         # Written by the tests with SYRA_BLESS=1. See rust/TESTING.md.\n",
    );
    for (name, g) in entries {
        text.push_str(&g.line(name));
        text.push('\n');
    }
    let path = golden_path(suite);
    std::fs::create_dir_all(path.parent().expect("a folder")).expect("the golden folder");
    std::fs::write(&path, text).unwrap_or_else(|e| panic!("cannot write {}: {e}", path.display()));
}

/// True when the tests are to write the golden files instead of failing on a difference.
fn blessing() -> bool {
    std::env::var("SYRA_BLESS").is_ok_and(|v| !v.is_empty() && v != "0")
}

fn check(suite: &str, name: &str, actual: Golden) -> Golden {
    assert!(!name.contains(char::is_whitespace), "a golden name cannot have spaces: {name:?}");
    let mut suites = SUITES.lock().unwrap_or_else(|e| e.into_inner());
    let entries = suites.entry(suite.to_string()).or_insert_with(|| {
        // No file yet: every render of the suite is new.
        parse(suite, &std::fs::read_to_string(golden_path(suite)).unwrap_or_default())
    });
    let expected = entries.get(name).cloned();
    if expected.as_ref() == Some(&actual) {
        return actual;
    }
    if blessing() {
        match &expected {
            Some(e) => println!("golden {suite}: {name} changed\n  was {}\n  now {}", e.line(name), actual.line(name)),
            None => println!("golden {suite}: {name} is new\n  {}", actual.line(name)),
        }
        entries.insert(name.to_string(), actual.clone());
        write(suite, entries);
        return actual;
    }
    // Let go of the lock first: a panic while holding it would fail the other tests with it.
    drop(suites);
    match expected {
        Some(e) => panic!(
            "golden {suite}: {name} does not render what it did\n  expected {}\n  rendered {}\n\
             If the change is meant, write the golden files again: SYRA_BLESS=1 npm run test:engine",
            e.line(name),
            actual.line(name)
        ),
        None => panic!(
            "golden {suite}: nothing is known about {name}\n  rendered {}\n\
             If it is new, write the golden files: SYRA_BLESS=1 npm run test:engine",
            actual.line(name)
        ),
    }
}

/// Check a render (f32 samples) against the suite's golden file; every sample must be finite.
/// Returns what was rendered, for the tests' own summaries.
pub fn assert_golden(suite: &str, name: &str, actual: &[f32]) -> Golden {
    check(suite, name, fingerprint32(name, actual))
}

/// The same for doubles.
pub fn assert_golden64(suite: &str, name: &str, actual: &[f64]) -> Golden {
    check(suite, name, fingerprint64(name, actual))
}
