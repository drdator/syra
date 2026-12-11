# SYRA in a terminal

The groovebox as a terminal program: the same engine, the same sounds and the same song files as
the web app, played from the keyboard (and the mouse, where the terminal passes it on).

```
 SYRA   ■ Stop    Pattern  Song   Bar 2   Step 09  140 bpm  shuffle 0%  Voltag…
1 Bass 1 2 Bass 2 3 Drum A 4 Drum B 5 Chords 6 Sampler 7 Filter 8 FX 9 Mx 0 Sg
┌─ Bass 1 ─────────────────────────────┐┌─ Pattern A1 ─────────────────────────┐
│ Preset   ‹ Scream ›                  ││A B C D  1 2 3 4 5 6 7 8      16 steps│
│ Wave     ‹ Saw ›                     ││      1 · · · 5 · · · 9 · · · 13· · · │
│ Tune             ▏                  0││C'                                  █▌│
│ Cutoff  ~█████████▉                58││B                                     │
│ Reso    ~█████████████▋            80││A#                            █▌      │
│ Env Mod ~███████████▌              68││A                                     │
│ Decay   ~███████████▎              66││G#                █▌                  │
│ Accent   ██████████████▌           85││G     █▌█▌█▌███▌█▌  █▌█▌█▌  █▌  █▌    │
```

## Running it

It needs [Rust](https://rustup.rs) and nothing else. From the repo root:

```sh
npm run tui                      # or: cargo run --release --manifest-path tui/Cargo.toml
npm run tui -- my-song.syra.json
npm run tui -- --help
```

The program is `tui/target/release/syra`; copy it anywhere. It is one file: the demo songs and
the presets are inside it.

```
syra [SONG] [options]
  --demo NAME          start with this demo song (see --list-demos)
  --device NAME        play on the audio output whose name contains NAME
  --no-audio           run without sound
  --export FILE.wav    write the song to a WAV file and quit
  --list-devices       the audio outputs
```

A window of 80 x 24 characters is enough; a bigger one gives the steps more room. Colours are
24-bit where the terminal says it has them (`COLORTERM=truecolor`), the nearest of 256 otherwise.

## Playing it

**Space** plays and stops. **1** to **9** and **0** are the tabs: two basses, two drum machines,
the chord synth, the sampler, the pattern filter, the effects, the mixer, the song. **Tab** goes
between a tab's two panes, the controls and the pattern. **?** lists every key, **f** is the File
menu, **q** quits.

**w** opens the scopes: a box for each instrument and one for the master, with its sound drawn in
dots as it plays, the way the trackers of the nineties showed their channels. **Tab** there goes
between the waves and the spectra; **w** or Esc comes back.

| | |
|---|---|
| Controls | ↑ ↓ choose, ← → turn (Shift: ten times as far), Enter flips a switch, Backspace is the default |
| A pattern | arrows move, Enter puts a note or a hit, `-` `=` move the note, `a` accent, `s` slide, `o` octave; on a drum hit `*` rolls it (2, 3 or 4 times in its step) and `%` gives it a chance (75, 50, 25 in a hundred) |
| The sampler | a grid like a drum machine's, a row for each of its eight pads; `l` loads a WAV file on the pad under the cursor (type its path, or drop the file on the terminal), Backspace on the Sample line takes it off; Enter on the Fit line fits the sample to the length of the pattern, or a half or a quarter of it, at any tempo (for loops); the lines under it set the In and Out marks, Move slides both at once, Reverse and the fades, and Copy pad and Paste pad put a pad, with its knobs, on another |
| Patterns | `,` `.` the one before and after, `<` `>` the bank, `[` `]` its length, `{` `}` shift, `J` `K` transpose, `r` random, `X` clear, `c` `v` copy and paste |
| The mixer | arrows move, `-` `=` turn, `m` `s` `d` mute, solo, distortion |
| The song | `-` `=` the pattern in a bar, Enter puts the chosen one, `x` silence, `[` `]` length, `l` `(` `)` the loop, `b` where Play starts, `e` edit the pattern |
| Everywhere | `p` pattern or song mode, `t` tempo, `z` `Z` undo and redo, Ctrl+S save |

Tempo and Shuffle are controls of the Song tab. With the mouse: click a tab, a step or a
control's bar, and drag along the bar (the drag stays with the bar that was pressed); the wheel
turns the control under it. The tempo and the shuffle in the top bar are dragged (right or up is
more), turned with the wheel, or clicked to type a number.

While the music plays, Mute, Solo and Dist wait for the end of the bar, a pattern chosen starts
when the one playing ends, and `b` in the song goes to the bar at the next bar line. The capital
letter (`M`, `S`, `D`, `B`) does it at once.

## Songs

Songs are the web app's files (`.syra`): what one saves the other opens. A file holds the song
and, after it, the audio of the samples on the sampler's pads. The older `.syra.json` files, which
are the song's text alone, open too; Save then asks for a `.syra` file beside it. (Save as with a
name that ends in `.json` still writes the text alone, without the audio.) "Export a WAV" in the
File menu (or `--export`) writes the same file, byte for byte, as Export in the web app.

A sample is loaded from a WAV file with plain frames (8 to 32 bits, or floats). As in the web
app, its first five seconds are kept, in mono, at 26 kHz and 12 bits. Other formats (MP3, FLAC
and so on) are loaded in the web app, which has the browser's decoders.

Not here: recording and editing automation, the tempo track, sections and live mode, MIDI, share
links. A song that has automation, a tempo track or sections keeps them and plays them (in song
mode); a control with automation is marked `~`, and `u` takes its automation away.

## How it is made

| | |
|---|---|
| `src/model.rs` | the song, read and written as the web app's JSON |
| `src/samples.rs` | the sampler's recordings: made from a WAV file, and kept in the song file after the song |
| `src/app.rs` | the state and every action; each edit is sent on to the engine |
| `src/ui.rs`, `src/input.rs` | drawing ([ratatui](https://ratatui.rs)), keys and mouse |
| `src/audio.rs` | the engine (`../rust`) on the audio output ([cpal](https://github.com/RustAudio/cpal)) |
| `src/scope.rs` | the scopes: the wave and the spectrum of every channel, from the engine's last samples |
| `src/export.rs` | a song rendered to a WAV file |
| `data/` | what it takes from the web app's model: the controls, the presets, the demo songs |

`data/*.json` are written by `npm run tui:data` (`data/build.ts`) from `src/model`, and checked
in. Run it after changing a control, a preset or a demo song; `npm test` fails until you do.

`npm run test:tui` runs its tests: the song files against the web app's, every readout against
the web app's, and the app end to end with keys going in and a real engine playing.
