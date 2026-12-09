# Testing the engine

```sh
npm run test:engine                  # everything, from the repo root
SYRA_BLESS=1 npm run test:engine     # ... and accept what the engine renders now
```

The engine renders the same samples on every target (README.md, "Rules that keep the numbers the
same"), so its tests pin every render **to the bit**. They work in two steps:

1. **Scenarios.** `rust/scenarios/<suite>.gen.ts` are generators (run by vitest): they write
   scenarios and test signals to `rust/scenarios/out/` (git-ignored, about 100 MB). They render
   nothing. A scenario is data: a list of operations (`{op:'param', name, value}`,
   `{op:'noteOn', ...}`, `{op:'process', n}` ...), or for the whole engine a song and a list of
   protocol messages.
2. **Tests.** `rust/tests/<suite>.rs` replay the scenarios on the engine and check each render
   against its line in `rust/tests/golden/<suite>.txt`:

   ```
   kit_a_voice_bd_48k 52800 ef8eb87a0ee512e5 5.987595e-1 8.731058e-2
   name               values hash of the bits peak        RMS
   ```

   The hash decides (FNV-1a over the values' bits). Peak and RMS are there for people: when a
   render changes, they tell a difference in the last place from another sound. A render with a
   NaN or an infinity in it fails outright.

One suite per family of the engine, each behind its Cargo feature, so a suite runs alone:

```sh
npx vitest run --config rust/scenarios/vitest.config.ts bass.gen     # from the repo root
cd rust && CARGO_TARGET_DIR=target/bass cargo test --no-default-features --features bass --test bass -- --nocapture
```

| suite | what it replays |
|---|---|
| `bass` | the bass voice, and its oscillator, ladder filter, decimator and knob curves alone |
| `chord` | the chord synth in both engines, with which voice plays what; the saw tables |
| `kit_a`, `kit_b` | the drum kits: every voice, patterns, chokes, retriggers |
| `fx_dyn` | distortion, half-band filters, compressor, limiter, with their internal state |
| `fx_time` | delay, reverb, pattern filter |
| `core` | the whole engine through the C API: offline renders of the demo songs, songs with the arpeggiator on against the same songs with its notes written out, songs with drum rolls against the same songs with every hit of a roll written out (and songs with hits that have a chance), songs with recordings on the sampler's pads (and the same songs without them, which are silent), live sessions of protocol messages (audio and every report), the same sessions behind the audio-callback host |

`core` also holds the engine to the app, which is written in TypeScript: the param registry
(`src/model/params.ts`: the two talk in indexes into it) and the knob curves the app shows in real
units (`src/model/curves.ts`) must be the engine's. So must the notes of the arpeggiator: the
scenarios say a second time which notes of a chord it strikes and when, by writing each of them
out as a single note (at another rate than a note a step, in a song at the tempo where a step is
the time between two notes), and the two songs must render the same samples.

Beside the golden checks the suites assert what must hold whatever the sound is: `process` writes
its range and nothing else, a render does not depend on how it is cut into calls, voices ring out
to exact silence, the limiter holds its ceiling, garbage in a message is shrugged off.

The web app's own tests (`npm test`) run the engine as it is built for the web, through the
glue the app uses: `src/engine/**/*.test.ts`.

## What the scenarios cover

Per unit:

- the default settings in ordinary use, long enough for tails to ring out;
- at least 20 randomized scenarios: random parameter values (exact 0 and 1, values outside 0..1
  and unknown names now and then), changes while sounding, random event timing, `process` called
  with random block sizes (0-length ones, and sizes that are multiples of nothing);
- sample rates 48000 and 44100, and at least one scenario at 96000;
- `reset()` in the middle of a scenario;
- for effects, inputs that exercise them: silence, an impulse, seeded noise, signals above full
  scale, a sine sweep.

Numbers in scenarios are written so that every JSON reader gives the same double: short decimals,
or the value's bits as hex next to it. NaN and the infinities travel as strings or bits.

## When a test fails

- **You did not mean to change the sound.** Then something did: a reordered expression, an `f32`
  where there was a double, another draw order of the noise, a `std` math function. The failure
  names the scenario and shows the old and the new peak and RMS; the unit suites usually point at
  the unit before `core` does. Find it; do not bless it.
- **You meant to change it** (a new curve, a fixed bug, a new param, a changed demo song: the
  `core` scenarios are built from the app's demo songs and param list, so they change with them).
  Listen to it, then write the golden files again with `SYRA_BLESS=1`. The run prints every line
  it changes, and `git diff rust/tests/golden` shows what you are accepting: it should be the
  scenarios you expect, and only those.
- **A new scenario** has no line yet: the test fails with "nothing is known about ...", and
  `SYRA_BLESS=1` adds it.

A golden file only grows and changes by blessing; lines of scenarios that no longer exist stay
until the file is deleted and written again.

## Where the golden files come from

The engine was first written in TypeScript. This crate was a port of it, checked sample for
sample against what the TypeScript engine rendered from these same scenarios (about nine renders
in ten came out bit-identical; the rest differed in the last places, where the two math libraries
round differently, with the same peak and RMS to six digits). When the TypeScript engine was
retired, the golden files were written from the Rust engine in that state: they are the sound of
the original, kept.
