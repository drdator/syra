# SYRA's audio engine

Everything that makes sound: the sequencer, the two bass synths, the chord synth, the two drum
kits, the effects and the mixer. One engine for every host: built to WebAssembly it runs in the
web app's AudioWorklet, and as a static library inside the iOS app.

```sh
npm run wasm          # build it for the web app (done before dev, build and test)
ios/build-engine.sh   # build it for the iOS app
npm run test:engine   # its tests: see TESTING.md
```

## Layout

| | |
|---|---|
| `src/math.rs`, `src/util.rs` | arithmetic shared by everything; the noise generator |
| `src/dsp/bass/` | the bass voice: oscillator, diode ladder filter, decimator |
| `src/dsp/chord/` | the chord synth and its two engines (FM, virtual analog) |
| `src/dsp/drums/kit_a/`, `kit_b/` | the drum kits, a file per voice |
| `src/dsp/sampler.rs` | the sampler: eight pads, each playing a recording it is given |
| `src/dsp/fx/` | distortion, compressor, limiter, delay, reverb, pattern filter |
| `src/engine/` | the core: song state, step clock, automation, mixer and routing (`synth_core.rs`), the messages in (`message.rs`) and the reports out (`events.rs`), offline rendering (`render.rs`) |
| `src/engine/params.rs`, `ids.rs`, `chords.rs` | what the engine needs of the app's model (`src/model/params.ts`, `ids.ts`, `chords.ts`); a test holds the param registry and the knob curves to the app's |
| `src/ffi.rs`, `include/syra.h` | the C API, declared for C and Swift |
| `src/host.rs` | the engine behind a realtime audio callback, with messages posted from another thread (not in the WebAssembly build) |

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
`{"t":"play","bar":0}` go in; a JSON array of `pos`, `meter` and `pq` reports comes out. The
recordings on the sampler's pads go in as text too, in the song or one at a time
(`{"t":"sample","pad":0,"sample":{"id":"…","rate":26040,"data":"…"}}`, the frames as base64 of
16-bit numbers); a pad named a recording it already has, without `data`, keeps it. A host
does not need to understand any of it: the web UI writes the messages and reads the reports, and
the host carries the bytes (`syra_message` / `syra_events` inside the AudioWorklet,
`syra_host_post` / `syra_host_poll` around an audio callback).

A host that draws the sound makes the engine with a scope (`Host::with_scope`, as the terminal
app does): the engine then keeps the last 4096 samples of every instrument after its fader, and
of the master output, and `Host::read_scope` hands them out (`src/engine/scope.rs`). Without it
nothing is kept; with it the output is the same. It is not in the C API.

Numbers in messages must arrive as exactly the doubles JavaScript had: `serde_json` is built with
`float_roundtrip` for that (without it about one double in ten parses a last place off).

## Public API of the DSP units (fixed; the core is written against it)

All in `f64` except audio buffers, which are `f32` slices. `set_param` takes the name a param
has after its device in the app's registry (`"cutoff"`, `"decay"`, ...), ignores unknown names,
clamps values.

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

## Rules that keep the numbers the same

The engine renders the same samples on every target, and the same ones tomorrow: a song is
exactly its sound, a WAV export is exactly what plays, and the tests pin every render to the bit
(TESTING.md). It began as a TypeScript engine and still renders what that one did, which is why
its arithmetic has JavaScript's meaning; the app around it is JavaScript to this day, and a value
means the same on both sides.

1. **Every number is an `f64`.** Do the arithmetic in `f64`. Do not reassociate, factor out or
   "simplify" an expression that is already there: `a + b + c` is `(a + b) + c`, and another
   order rounds differently, which changes every render that passes through it. Never use
   `mul_add` (a fused multiply-add rounds differently).
2. **Buffers keep their type.** Audio is `f32`: a store is `buf[i] = x as f32`, a load is
   `buf[i] as f64`. Where a value is rounded to single precision on purpose, `math::fround(x)`.
3. **Transcendental functions come from `crate::math`** (`sin cos tan atan atan2 sinh cosh tanh
   exp expm1 ln ln_1p log2 log10 pow cbrt hypot`: the pure-Rust `libm` crate), never from `std`
   (`x.sin()`, `x.powf()`, `x.exp()` ... are forbidden: they call the platform's C library, which
   differs between macOS, iOS and WebAssembly). `sqrt`, `abs`, `floor`, `ceil`, `trunc` from
   `std` are fine (exact).
4. **Where JavaScript's rules differ from Rust's, the helpers have JavaScript's:**
   - rounding is `math::round_js(x)` (halves go up), not `x.round()`;
   - `math::sign_js`, and `math::max_js` / `min_js` when a NaN could reach them (otherwise an
     `if` is fine);
   - conversion to integers is `math::to_int32(x)` / `math::to_uint32(x)`; for a value that
     plainly is a small non-negative index, `x as usize` after the same truncation is fine;
   - comparisons are written for what NaN does to them: `!(x > 0.0)` is not `x <= 0.0`.
5. **Noise only from `crate::util::Rng`**, with the seeds it has, drawn in the order it is drawn.
6. **Constants are literals.** No recomputing, no rounding.
7. **No allocation** in `process`, `note_on`, `trigger`, `set_param`: allocate in `new`.
8. Safe Rust. No `unsafe` (outside `ffi.rs`), no extra crates.
9. **The comments say why the DSP is what it is.** Keep them true when the code changes.

A change that is meant to change the sound changes the golden files of the tests with it:
TESTING.md says how.
