# Porting the engine from TypeScript to Rust

The Rust crate in this folder is a port of the TypeScript engine (`src/dsp`, `src/engine/core`).
The goal is **the same sound, sample for sample**: every unit is checked against what the
TypeScript version renders ("parity"). This file is the contract for that port.

## Layout

| TypeScript | Rust |
|---|---|
| `src/dsp/util.ts` | `rust/src/util.rs` |
| `src/dsp/bass/*.ts` | `rust/src/dsp/bass/` (`mod.rs`, `oscillator.rs`, `diode_ladder.rs`, `decimator.rs`, `bass_voice.rs`) |
| `src/dsp/chord/*.ts` | `rust/src/dsp/chord/` (`mod.rs`, `chord_synth.rs`, `chord_engine.rs`, `fm_chord.rs`, `analog_chord.rs`, `saw_tables.rs`; `mod.rs` also has what the synth needs of `src/model/chords.ts`) |
| `src/dsp/drums/kitA/*.ts` | `rust/src/dsp/drums/kit_a/` (one file per TS file, snake_case) |
| `src/dsp/drums/kitB/*.ts` | `rust/src/dsp/drums/kit_b/` |
| `src/dsp/fx/*.ts` | `rust/src/dsp/fx/` |
| `src/engine/core/*.ts` | `rust/src/engine/` (one file per TS file; the module cannot be called `core`, which is a crate) |
| `src/model/params.ts`, `ids.ts`, `chords.ts` (what the engine needs of them) | `rust/src/engine/params.rs`, `ids.rs`, `chords.rs` |
| the message handling of `src/engine/worklet.ts` | `rust/src/engine/message.rs` (in), `events.rs` (out) |
| the render plan of `src/engine/wav.ts` | `rust/src/engine/render.rs` |

Not ported: test helpers (`testing.ts`, `measure.ts`, `analysis.ts`, `testutil.ts`, `*.test.ts`).

Only in Rust: `src/host.rs` (the engine behind a realtime audio callback, with messages posted
from another thread; not in the WebAssembly build) and `src/ffi.rs` (the C API, declared for C
and Swift in `include/syra.h`).

Each family is behind a Cargo feature (`bass`, `chord`, `kit_a`, `kit_b`, and the effects in two
halves: `fx_dyn` = distortion, half-band filters, compressor, limiter; `fx_time` = delay, reverb,
pattern filter) so it builds and tests alone; the feature `core` is the engine on top of them all
and the C API:

```sh
cd rust
CARGO_TARGET_DIR=target/bass cargo test --no-default-features --features bass -- --nocapture
```

## How a host talks to the engine

In JSON text, on every platform: the messages of `src/engine/protocol.ts`, the ones the web app
sends to its AudioWorklet. `{"t":"load","song":{...}}`, `{"t":"p","i":12,"v":0.5}`,
`{"t":"play","bar":0}` go in; a JSON array of `pos`, `meter` and `pq` reports comes out. A host
does not need to understand any of it: the web UI writes the messages and reads the reports, and
the host carries the bytes (`syra_message` / `syra_events` inside the AudioWorklet,
`syra_host_post` / `syra_host_poll` around an audio callback).

Numbers in messages must arrive as exactly the doubles JavaScript had: `serde_json` is built with
`float_roundtrip` for that (without it about one double in ten parses a last place off).

## Public API of the DSP units (fixed; the core is written against it)

All in `f64` except audio buffers, which are `f32` slices. `set_param` takes the same names as
the TypeScript `setParam` (`"cutoff"`, `"decay"`, ...), ignores unknown names, clamps values.

```rust
// dsp::bass  (re-exported from mod.rs)
pub struct BassVoice;
impl BassVoice {
    pub fn new(sample_rate: f64) -> Self;
    pub fn set_param(&mut self, name: &str, value: f64);
    pub fn note_on(&mut self, note: f64, accent: bool, slide: bool);
    pub fn note_off(&mut self);
    pub fn process(&mut self, out: &mut [f32], from: usize, to: usize); // overwrite out[from..to)
    pub fn reset(&mut self);
}

// dsp::chord
pub struct ChordSynth;
impl ChordSynth {
    pub fn new(sample_rate: f64) -> Self;
    pub fn set_param(&mut self, name: &str, value: f64);
    pub fn note_on(&mut self, notes: &[f64], count: usize, accent: bool, legato: bool);
    pub fn note_off(&mut self);
    pub fn process(&mut self, out: &mut [f32], from: usize, to: usize);
    pub fn reset(&mut self);
}

// dsp::drums::kit_a::KitA and dsp::drums::kit_b::KitB
impl KitA {
    pub fn new(sample_rate: f64) -> Self;
    pub fn voices(&self) -> &'static [&'static str];            // trigger-index order
    pub fn set_voice_param(&mut self, voice: &str, name: &str, value: f64);
    pub fn set_accent(&mut self, value: f64);
    pub fn trigger(&mut self, voice_index: usize, accent: bool); // out of range: ignored
    pub fn process(&mut self, out: &mut [f32], from: usize, to: usize);
    pub fn reset(&mut self);
}

// dsp::fx
impl Distortion    { new(sr); set_param(name, v); process(buf: &mut [f32], from, to); reset() }
impl Delay         { new(sr); set_param(name, v); set_time(seconds: f64);
                     process(send: &[f32], out_l: &mut [f32], out_r: &mut [f32], from, to); reset() } // ADDS to out
impl Reverb        { new(sr); set_param(name, v);
                     process(send: &[f32], out_l: &mut [f32], out_r: &mut [f32], from, to); reset() } // ADDS to out
impl Compressor    { new(sr); set_param(name, v); process(buf, from, to);
                     process_stereo(l: &mut [f32], r: &mut [f32], from, to); reset() }
impl PatternFilter { new(sr); set_param(name, v); trigger(); process(buf, from, to); reset() }
impl Limiter       { new(sr); process_stereo(l, r, from, to); reset() }
```

Anything else the TypeScript classes expose only for their own tests need not be ported.

## Rules that keep the numbers the same

1. **Every JS `number` is an `f64`.** Do the arithmetic in `f64`, in the same order, with the same
   parentheses. `a + b + c` is `(a + b) + c`. Do not simplify, reassociate, factor out or "improve"
   expressions, and never use `mul_add` (a fused multiply-add rounds differently).
2. **Typed arrays keep their type.** `Float32Array` is `Vec<f32>` / `[f32]`: a store is
   `buf[i] = x as f32`, a load is `buf[i] as f64`. `Float64Array` is `Vec<f64>`, `Int32Array`
   `Vec<i32>`, and so on. `Math.fround(x)` is `math::fround(x)`.
3. **Transcendental functions come from `crate::math`** (`sin cos tan atan atan2 sinh cosh tanh
   exp expm1 ln ln_1p log2 log10 pow cbrt hypot`), never from `std` (`x.sin()`, `x.powf()`,
   `x.exp()` ... are forbidden: they differ between platforms). `sqrt`, `abs`, `floor`, `ceil`,
   `trunc` from `std` are fine (exact).
4. **JS semantics that differ from Rust's:**
   - `Math.round(x)` is `math::round_js(x)` (halves go up), not `x.round()`.
   - `Math.sign` is `math::sign_js`; `Math.max` / `Math.min` are `math::max_js` / `min_js` when
     a NaN could reach them (otherwise an `if` is fine).
   - `x | 0` is `math::to_int32(x)`, `x >>> 0` is `math::to_uint32(x)`. Where the TS code plainly
     has a small non-negative value (an index), `x as usize` after the same truncation is fine.
   - Comparisons keep their NaN behaviour: port `!(x > 0)` as `!(x > 0.0)`, not `x <= 0.0`;
     `x !== x` as `x.is_nan()`, `x - x !== 0` as `!x.is_finite()` (clippy refuses the literal
     forms); `Number.isFinite(x)` as `x.is_finite()`.
   - `%` on numbers is the same in Rust (sign of the dividend).
   - `seed | 0 || 1` for `Rng`: `Rng::new(seed)` does that for a `u32`; `Rng::from_f64` for a number.
5. **Noise only from `crate::util::Rng`**, seeded exactly as in TypeScript, drawn in the same
   order (one draw per place the TS code draws one).
6. **Constants are copied literally.** No recomputing, no rounding.
7. **No allocation** in `process`, `note_on`, `trigger`, `set_param`: allocate in `new`.
8. **Carry the comments over.** The TypeScript files explain why the DSP is what it is; that
   knowledge has to live in the Rust files now. Copy doc comments and inline comments (adjust
   names to the Rust ones). Do not add comments about the port itself ("ported from", "was X in
   TS") beyond one line at the top naming the TypeScript file.
9. Safe Rust. No `unsafe` (outside `ffi.rs`), no extra crates. Keep the structure of the TS code (same fields, same
   helper functions, same loops) so the two can be read side by side; hoist fields into locals
   in inner loops where the TS does.

## Parity tests

Everything at once, from the repo root (writes about 700 MB of references to `rust/parity/out`):

```sh
npm run test:parity
```

Each family has two files:

- `rust/parity/<family>.ref.ts`: a vitest file that renders scenarios with the **TypeScript**
  unit and writes them with the helpers in `rust/parity/ref.ts`:
  `writeF32('bass_default_48k', samples)`, `writeJson('bass_fuzz_3', scenario)`.
  Run: `npx vitest run --config rust/parity/vitest.config.ts <family>.ref` (from the repo root).
  Output goes to `rust/parity/out/` (git-ignored).
- `rust/tests/parity_<family>.rs`: starts with `#![cfg(feature = "<family>")]` and
  `mod common;`, renders the same scenarios with the Rust unit and compares with
  `common::assert_close(label, &actual, &common::load_f32(name), tol)`.

**Describe scenarios as data, replayed by both sides.** The generator builds a list of
operations (`{op:'param', name, value}`, `{op:'noteOn', ...}`, `{op:'process', n}` ...), runs it
on the TypeScript unit, and writes both the list (`writeJson`) and the output (`writeF32`). The
Rust test loads the list and replays it. That way the two sides cannot drift apart, and
randomized scenarios are free. `scenarioRng(seed)` in `ref.ts` gives deterministic random numbers
for building them.

What the scenarios must cover, per unit:

- The default settings in ordinary use (a few notes / hits / a signal through the effect),
  long enough for tails to ring out.
- **Randomized scenarios: at least 20 per unit**, with random parameter values (include exact 0
  and 1, and values outside 0..1 and unknown names now and then), parameter changes while
  sounding, random event timing, and `process` called with random sub-block sizes (including
  0-length and sizes that are not multiples of anything). 1 to 3 seconds each.
- Sample rates 48000 and 44100, plus at least one scenario at 96000.
- `reset()` in the middle of a scenario.
- For effects: inputs that exercise them (silence, an impulse, noise from a seeded source,
  loud signals above full scale, a sine sweep).

**Tolerance.** JS and `libm` differ by a unit in the last place in `sin`, `exp`, `pow` ..., so
most samples come out bit-identical and the rest a rounding step apart. Expect a largest
difference of about `1e-7` or less; use `1e-5` as the test's limit. Anything above `1e-6` is
almost certainly a porting mistake (a reordered expression, an `f32` where the TS has a double,
a missed `Math.fround`, a different noise draw order): find it, do not raise the limit. If a
unit legitimately amplifies the last-place differences (say so in your report, with the
numbers), compare a shorter stretch tightly and the rest more loosely.

The whole engine is compared the same way (`core.ref.ts`, `parity_core.rs`): offline renders of
the demo songs, and live sessions of protocol messages run through the real worklet processor on
the TypeScript side and through the C API on the Rust side (both `syra_*` and the threaded
`syra_host_*`), with the audio and every report compared.

## How close it is

Most of what the two engines render is bit-identical; whole demo songs differ by at most 4e-9.
What is left comes from the math library. Measured against V8 (Node 24, arm64) on the calls the
engine makes, `libm` returns another last place in about 10% of `pow` calls, 7% of `tanh`,
1–2% of `sin`, `cos` and `tan`, under 1% of `ln` and `exp`, and never in `log2`. Units without
those in their signal path (the drum kits' voices, distortion, compressor, limiter, delay) come
out identical sample for sample.
