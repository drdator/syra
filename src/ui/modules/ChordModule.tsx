import { For, Index, createSignal } from 'solid-js';
import { CHORD_TYPES, DEFAULT_CHORD } from '../../model/chords';
import { MAX_STEPS, NOTE_NAMES } from '../../model/ids';
import type { ChordStep } from '../../model/types';
import { Knob } from '../controls/Knob';
import { ParamToggle } from '../controls/Switches';
import { TRACK_LABELS, usePlayStep, useStore } from '../ctx';
import { MixGroup } from './Channel';
import { ModuleFrame } from './Module';
import { gridKeyNav } from './gridNav';
import { RollKeys } from './RollKeys';

const STEPS = Array.from({ length: MAX_STEPS }, (_, i) => i);
/** Note rows top to bottom: the high C first. */
const NOTES = Array.from({ length: 13 }, (_, i) => 12 - i);
const BLACK = new Set([1, 3, 6, 8, 10]);

type Flag = 'down' | 'up' | 'accent' | 'tie';
const FLAGS: { flag: Flag; label: string; title: string }[] = [
  { flag: 'down', label: 'Oct down', title: 'Play this chord an octave lower' },
  { flag: 'up', label: 'Oct up', title: 'Play this chord an octave higher' },
  { flag: 'accent', label: 'Accent', title: 'Accent: a louder, brighter chord (how much is set by the Accent knob)' },
  { flag: 'tie', label: 'Tie', title: 'Tie: hold this chord into the next step. The notes the next chord shares with it are not struck again' },
];
/** Rows of the grid below the notes: the chord picker, then the flags. */
const CHORD_ROW = NOTES.length + 1;

/** The chord synth: a polyphonic instrument whose steps are chords. */
export function ChordModule() {
  const label = TRACK_LABELS.chord;
  return (
    <ModuleFrame
      track="chord"
      kind="chord"
      title={label}
      controls={
        <>
          <div class="ctl-group sound" role="group" aria-label={`${label} sound`}>
            <ParamToggle
              id="chord.mode"
              title="Mode: how the synth makes its sound. FM: two sines, one bending the other. VA (virtual analog): saw and pulse waves through a filter. It counts from the next chord"
            />
            <Knob id="chord.ratio" />
            <Knob id="chord.fm" size="lg" />
            <Knob id="chord.decay" size="lg" />
            <Knob id="chord.attack" />
            <Knob id="chord.release" />
            <Knob id="chord.detune" />
            <Knob id="chord.accent" />
          </div>
          <MixGroup device="chord" />
        </>
      }
    >
      <ChordRoll />
    </ModuleFrame>
  );
}

function ChordRoll() {
  const { state, actions } = useStore();
  const pattern = () => state.song.patterns.chord[state.song.selected.chord];
  const length = () => pattern().length;
  const { isPlaying } = usePlayStep('chord', length);
  /**
   * The chord picked last in the Chord row. A chord placed on an empty step takes it, so a run
   * of the same chord is one pick and a few clicks.
   */
  const [brush, setBrush] = createSignal<number | null>(null);

  const step = (i: number): ChordStep => pattern().steps[i];
  const type = (i: number) => CHORD_TYPES[step(i).chord] ?? CHORD_TYPES[0];

  const clickNote = (i: number, n: number) => {
    const s = step(i);
    if (s.gate && s.note === n) {
      actions.setChordStep(i, { gate: false });
      return;
    }
    const picked = brush();
    actions.setChordStep(i, s.gate || picked === null ? { note: n, gate: true } : { note: n, gate: true, chord: picked });
    actions.auditionChord(i);
  };

  /** A note of the step's chord other than its root, shown on the row of its pitch (whatever its octave). */
  const isTone = (i: number, n: number) => {
    const s = step(i);
    return s.gate && n < 12 && type(i).notes.some((iv) => iv !== 0 && (s.note + iv) % 12 === n);
  };

  const pickChord = (i: number, value: number) => {
    if (value < 0) {
      actions.setChordStep(i, { gate: false });
      return;
    }
    setBrush(value);
    actions.setChordStep(i, { chord: value, gate: true });
    actions.auditionChord(i);
  };

  const flagOn = (i: number, f: Flag) => {
    const s = step(i);
    if (f === 'down') return s.oct === -1;
    if (f === 'up') return s.oct === 1;
    return s[f];
  };
  const toggleFlag = (i: number, f: Flag) => {
    const s = step(i);
    if (f === 'down') actions.setChordStep(i, { oct: s.oct === -1 ? 0 : -1 });
    else if (f === 'up') actions.setChordStep(i, { oct: s.oct === 1 ? 0 : 1 });
    else actions.setChordStep(i, { [f]: !s[f] });
  };

  return (
    <div class="roll chord-roll" role="grid" aria-label={`${TRACK_LABELS.chord} steps`} onKeyDown={gridKeyNav}>
      <div class="roll-keys" aria-hidden="true">
        <div class="roll-head" />
        <RollKeys track="chord" onPlay={(n) => actions.auditionChordNote(n, brush() ?? DEFAULT_CHORD)} />
        <div class="roll-gap" />
        <div class="roll-flag-label chord-label" title="Which chord is built on the step's note">
          Chord
        </div>
        <For each={FLAGS}>{(f) => <div class="roll-flag-label" title={f.title}>{f.label}</div>}</For>
      </div>
      <div class="roll-cols">
        <Index each={STEPS}>
          {(_, i) => (
            <div class="roll-col" role="row" classList={{ playing: isPlaying(i), beyond: i >= length(), beat: i % 4 === 0 }}>
              <div class="roll-head step-num" aria-hidden="true">
                {i + 1}
              </div>
              <For each={NOTES}>
                {(n, r) => {
                  const on = () => step(i).gate && step(i).note === n;
                  return (
                    <button
                      type="button"
                      class="note-cell"
                      role="gridcell"
                      tabIndex={i === 0 && n === 12 ? 0 : -1}
                      data-r={r()}
                      data-c={i}
                      data-track="chord"
                      data-step={i}
                      data-note={n}
                      classList={{
                        black: BLACK.has(n % 12),
                        c: n % 12 === 0,
                        on: on(),
                        tone: !on() && isTone(i, n),
                        accent: on() && step(i).accent,
                        slide: on() && step(i).tie,
                      }}
                      aria-pressed={on()}
                      aria-label={`Step ${i + 1} ${NOTE_NAMES[n]}${n === 12 ? ' high' : ''}`}
                      onClick={() => clickNote(i, n)}
                    >
                      {on() && step(i).oct !== 0 ? (step(i).oct > 0 ? '↑' : '↓') : ''}
                    </button>
                  );
                }}
              </For>
              <div class="roll-gap" />
              <div class="chord-cell" role="gridcell" classList={{ on: step(i).gate }} title={step(i).gate ? type(i).name : 'No chord on this step'}>
                <span class="chord-cell-name" aria-hidden="true">
                  {step(i).gate ? type(i).short : ''}
                </span>
                <select
                  tabIndex={-1}
                  data-r={CHORD_ROW}
                  data-c={i}
                  data-track="chord"
                  data-step={i}
                  data-chord=""
                  aria-label={`Step ${i + 1} chord`}
                  value={String(step(i).gate ? step(i).chord : -1)}
                  onChange={(e) => pickChord(i, Number(e.currentTarget.value))}
                >
                  <option value="-1" selected={!step(i).gate}>
                    No chord
                  </option>
                  <For each={CHORD_TYPES}>
                    {(c, k) => (
                      <option value={String(k())} selected={step(i).gate && step(i).chord === k()}>
                        {c.name}
                      </option>
                    )}
                  </For>
                </select>
              </div>
              <For each={FLAGS}>
                {(f, k) => (
                  <button
                    type="button"
                    class={`flag-cell flag-${f.flag}`}
                    role="gridcell"
                    tabIndex={-1}
                    data-r={CHORD_ROW + 1 + k()}
                    data-c={i}
                    data-track="chord"
                    data-step={i}
                    data-flag={f.flag}
                    classList={{ on: flagOn(i, f.flag) }}
                    aria-pressed={flagOn(i, f.flag)}
                    aria-label={`Step ${i + 1} ${f.label}`}
                    title={`${f.title} (step ${i + 1})`}
                    onClick={() => toggleFlag(i, f.flag)}
                  />
                )}
              </For>
            </div>
          )}
        </Index>
      </div>
    </div>
  );
}
