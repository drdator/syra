# SYRA

A groovebox for acid, house and techno: two bass-line synths, two drum machines, a chord synth,
a sampler and a filter that is played from its own pattern, with a step sequencer, a mixer and
effects.

It runs in a browser, as an app on iPhone and iPad, and in a terminal. The three are one
instrument: the same sound engine, written in Rust, and the same song files, so a song made in
one opens in the others and sounds the same there.

**Play it in a browser: [dator.dev/syra](https://dator.dev/syra/)**

**Hear it:** two of the demo songs, as MP3s

- [Blue Hour](https://dator.dev/syra/audio/blue-hour.mp3) by
  [DJ Claude](https://www.anthropic.com/claude) (1 min 13 s)
- [En God Technoupplevelse](https://dator.dev/syra/audio/en-god-technoupplevelse.mp3) by
  [snurra](https://github.com/snurra) (1 min 29 s)

![SYRA in a browser: the arrangement of the demo song En God Technoupplevelse with the automation of a cutoff, and the two bass synths](docs/screenshots/web-arrangement.png)

<p>
  <img src="docs/screenshots/web-mixer.png" width="49%" alt="SYRA in a browser: the mixer, and the two bass synths with their patterns" />
  <img src="docs/screenshots/web-drums.png" width="49%" alt="SYRA in a browser: the two drum machines, the chord synth, the pattern filter and the effects" />
</p>

## What is in it

**The instruments**

- Two bass-line synths: saw or square, a resonant filter that screams, accent and slide on
  every step.
- Two drum machines with eleven voices each, one deep and round, one hard and punchy, every
  voice with its own controls.
- A chord synth with two engines, FM and virtual analog, a chord on every step, and an
  arpeggiator that plays the chords a note at a time.
- A sampler with eight pads, in the manner of the samplers of the eighties: a short recording
  on each, in mono, at 26 kHz and 12 bits, with tune and decay, played from a grid like a
  drum machine's. Any audio file dropped on a pad becomes its sample. Fit stretches a pad's
  sample to the length of the pattern, or a half or a quarter of it, at any tempo, for loops.
  The sampler's Sample view draws the pad's sample large: drag its In and Out marks and its
  fades, or the part between the marks as a whole, zoom in, play it backwards, or copy the pad
  with its settings to another pad.
- A filter that is played from its own pattern, on any instrument.

**The sequencer**

- 32 patterns per instrument, up to 16 steps each, with shuffle.
- Notes on a piano roll and drums on a grid, painted by dragging across the steps; shift,
  transpose or randomize a pattern.
- Drum hits that roll (two, three or four times inside a step) and hits with a chance, so a
  beat has fills and is not the same on every pass.
- While the music plays, the next pattern waits for the one playing to end, and mutes and solos
  land on the bar.

**The mix**

- A mixer with level, pan, filter, delay and reverb sends, and a ducker for that pumping
  side-chain sound.
- Distortion, delay, reverb and a compressor, with a limiter on the master.
- Presets for every instrument.
- Copy and paste for patterns, sounds, mixer channels and effect settings, also between songs open
  in two windows.

**The song**

- Patterns arranged bar by bar into a whole track.
- Knob moves recorded as automation, with curves to edit.
- Live mode: play the knobs over the arrangement without changing it.
- A WAV to export, a song file to save (the song and its samples in one `.syra` file), or a
  link to copy that holds the whole song but the audio of its samples.

Five demo songs show what it can do. There is no account, no ads and no tracking: songs stay on
the device they were made on.

## Three ways to play it

### In a browser

The web app is at [dator.dev/syra](https://dator.dev/syra/) and needs nothing installed. Added
to the Home Screen of a phone or a tablet it opens full screen, like an app. On a computer, MIDI
learn maps a controller's knobs, keys and pads to the controls on screen.

The screenshots at the top are the web app with the demo song En God Technoupplevelse: the
arrangement over the two basses, then the mixer, and the drum machines, the chords, the filter
and the effects further down the page.

### On iPhone and iPad

The same interface as an app, with the engine linked in and played through `AVAudioEngine`, so
the music plays on in the background and with the screen locked. A phone is held sideways and
shows one instrument at a time; an iPad shows the whole panel, any way up.

<p>
  <img src="docs/screenshots/ios-ipad.png" width="38%" align="right" alt="SYRA on an iPad: the arrangement, the mixer and Bass 1" />
  <img src="docs/screenshots/ios-iphone.png" width="55%" alt="SYRA on an iPhone: Bass 1 and its pattern" />
  <img src="docs/screenshots/ios-iphone-drums.png" width="55%" alt="SYRA on an iPhone: Drum B and its pattern" />
</p>

[`ios/README.md`](ios/README.md) has how it is built and how its audio output behaves;
[`ios/RELEASE.md`](ios/RELEASE.md) what an App Store release needs.

### In a terminal

The groovebox as one terminal program, played from the keyboard (and the mouse, where the
terminal passes it on). The demo songs and the presets are inside it, and a window of 80 x 24
characters is enough.

![SYRA in a terminal: Bass 1 and its pattern, playing](docs/screenshots/tui.png)

```sh
npm run tui                        # needs Rust and nothing else
npm run tui -- my-song.syra
npm run tui -- --help
```

[`tui/README.md`](tui/README.md) has the keys and what the terminal version leaves out.

## Building it

For the web app: [Node.js](https://nodejs.org) 22.12 or later, and [Rust](https://rustup.rs)
with the WebAssembly target (`rustup target add wasm32-unknown-unknown`).

```sh
npm install
npm run dev      # builds the engine to WebAssembly, then serves the web app
```

| | |
|---|---|
| `npm run dev` | the web app on a development server |
| `npm run build` | type-checks it and builds it into `dist/`, for any static host |
| `npm test` | the web app's tests |
| `npm run test:engine` | the engine's tests (see [`rust/TESTING.md`](rust/TESTING.md)) |
| `npm run ios` | the web app, the engine and the Xcode project for the iOS app |
| `npm run tui` | builds the terminal program and runs it |
| `npm run test:tui` | the terminal program's tests |
| `npm run live-bridge` | the bridge for an agent that plays along (below) |

The iOS app also needs Xcode, [XcodeGen](https://github.com/yonaskolb/XcodeGen) and Rust's iOS
targets; the terminal program needs only Rust.

## How it is made

One engine makes every sound: the sequencer, the synths, the drum kits, the effects and the
mixer are all in `rust/`. Each version puts its own interface and its own audio output around
it:

| | Interface | The engine runs as | Sound goes out through |
|---|---|---|---|
| Web (`src/`) | TypeScript and [Solid](https://www.solidjs.com) | WebAssembly in an AudioWorklet | Web Audio |
| iOS (`ios/`) | the web app in a `WKWebView` | a static library in the app | `AVAudioEngine` |
| Terminal (`tui/`) | Rust and [ratatui](https://ratatui.rs) | a crate in the program | [cpal](https://github.com/RustAudio/cpal) |

An interface and the engine talk in JSON messages, the same ones on every platform
(`src/engine/protocol.ts`): edits and transport go in, the play position and the meters come
out. The engine renders the same samples on every target, and its tests hold every render to the
bit, which is why a song sounds the same everywhere and why the terminal program's WAV export is
the web app's, byte for byte.

| | |
|---|---|
| `src/model/` | the song: its controls, presets and demo songs, the file format and the share link |
| `src/engine/` | the web app's side of the engine: the AudioWorklet, the protocol, WAV export |
| `src/app/` | the store: the state, every action, undo, recording |
| `src/ui/` | the interface |
| `src/midi/` | MIDI learn |
| `rust/` | the audio engine ([`rust/README.md`](rust/README.md)) |
| `ios/` | the iOS app ([`ios/README.md`](ios/README.md)) |
| `tui/` | the terminal program ([`tui/README.md`](tui/README.md)) |
| `tools/live-bridge/` | the bridge between an agent and the web app |

## An agent that plays along

In live mode an AI agent can write the music that comes next while a person plays.
`tools/live-bridge/server.mjs` is an MCP server with no dependencies: the agent calls its tools
(`get_session`, `check_sections`, `add_sections` and a few more), and the bridge passes each
call to the web app, which runs it against the song that is playing. The agent's sections
stream into the song after the one playing; it never changes what is heard now.

`.mcp.json` registers the bridge as `syra-live`, so an MCP client started in this repo finds it.
In SYRA, open Live, then Agent, and connect with the address and the session code the bridge
gives (the agent can ask for them with `connection_info`). The bridge is for the web app on a
computer; the iOS app does not show it.
