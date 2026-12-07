import { For, Index, Show, createSignal } from 'solid-js';
import { CHORD_TYPES, DEFAULT_CHORD } from '../../model/chords';
import { MAX_STEPS, NOTE_NAMES } from '../../model/ids';
import type { ChordStep } from '../../model/types';
import { Knob } from '../controls/Knob';
import { ParamSelect, ParamToggle } from '../controls/Switches';
import { TRACK_LABELS, usePlayStep, useStore } from '../ctx';
import { phoneLayout } from '../phoneLayout';
import { MixGroup } from './Channel';
import { ModuleFrame } from './Module';
import { gridKeyNav } from './gridNav';
import { RollKeys } from './RollKeys';
import { createRollPainter } from './rollPaint';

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

/**
 * The arpeggiator: how the steps are played, not what they sound like. So it is among the tools
 * of the pattern, where the phone layout has no room for it: there it is under the knobs.
 */
function Arpeggiator() {
  return (
    <>
      <ParamSelect
        id="chord.arp"
        title="Arpeggiator: the notes of a chord are played one at a time, not all at once. Up, Down and Up-Down walk through the chord and start over with every new chord; Random plays any note but the one before. The notes take the accents and ties of their steps. It counts from the next step"
      />
      <ParamSelect
        id="chord.arpRate"
        label="Rate"
        title="How often the arpeggiator plays a note. 1/16 is one for every step with a chord. Steps with the same chord that follow each other hold it down: 1/4 then plays a note every four steps, 3/16 every three, 1/8 every two, 1/32 two a step, and 1/12 and 1/24 play triplets. A step after a rest always starts on time"
      />
    </>
  );
}

/** The chord synth: a polyphonic instrument whose steps are chords. */
export function ChordModule() {
  const label = TRACK_LABELS.chord;
  return (
    <ModuleFrame
      track="chord"
      kind="chord"
      title={label}
      tools={
        <Show when={!phoneLayout()}>
          <span class="arp-tools" role="group" aria-label="Arpeggiator">
            <Arpeggiator />
          </span>
        </Show>
      }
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
            <Show when={phoneLayout()}>
              <Arpeggiator />
            </Show>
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
   * The chord a new step gets: the one picked last, at the label of the Chord row or on a step
   * in it. So a run of the same chord is one pick and a drag.
   */
  const [brush, setBrush] = createSignal(DEFAULT_CHORD);

  const step = (i: number): ChordStep => pattern().steps[i];
  const type = (i: number) => CHORD_TYPES[step(i).chord] ?? CHORD_TYPES[0];

  const noteAt = (i: number) => (step(i).gate ? step(i).note : null);
  /** A step that has a chord keeps it on its new note. */
  const draw = (i: number, n: number) => actions.setChordStep(i, step(i).gate ? { note: n, gate: true } : { note: n, gate: true, chord: brush() });
  const erase = (i: number) => actions.setChordStep(i, { gate: false });
  const clickNote = (i: number, n: number) => {
    if (noteAt(i) === n) return erase(i);
    draw(i, n);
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
  /** Up and Down are the two ways of one setting: one of them switched off leaves the other alone. */
  const setFlag = (i: number, f: Flag, on: boolean) => {
    if (f === 'accent' || f === 'tie') return actions.setChordStep(i, { [f]: on });
    const oct = f === 'down' ? -1 : 1;
    if (on || step(i).oct === oct) actions.setChordStep(i, { oct: on ? oct : 0 });
  };
  const toggleFlag = (i: number, f: Flag) => setFlag(i, f, !flagOn(i, f));

  // With a mouse the cells are painted: see rollPaint. A tap or a key is a click on one cell.
  const paint = createRollPainter<Flag, ChordStep>({
    note: noteAt,
    draw,
    erase,
    hear: (i) => actions.auditionChord(i),
    flag: flagOn,
    setFlag,
    read: (i) => ({ ...step(i) }),
    write: (i, from) => actions.setChordStep(i, from),
    chord: {
      // Taken up to paint with, it is the chord picked last: the next new step is of that kind too.
      from: (i) => {
        if (!step(i).gate) return null;
        setBrush(step(i).chord);
        return step(i).chord;
      },
      paint: (i, chord) => {
        if (step(i).gate) actions.setChordStep(i, { chord });
      },
    },
    begin: () => actions.beginStroke(),
    end: () => actions.endStroke(),
  });
  let cols!: HTMLDivElement;

  return (
    <div class="roll chord-roll" role="grid" aria-label={`${TRACK_LABELS.chord} steps`} onKeyDown={gridKeyNav}>
      <div class="roll-keys">
        <div class="roll-head" aria-hidden="true" />
        <RollKeys track="chord" onPlay={(n) => actions.auditionChordNote(n, brush())} />
        <div class="roll-gap" aria-hidden="true" />
        {/* The label of the row is a list as well: the chord of the next step that is placed. */}
        <label
          class="roll-flag-label chord-label chord-brush"
          title={`The chord a new step gets: ${CHORD_TYPES[brush()].name}. Pick one here, then click or drag among the notes. A step in this row picks the chord of that step; Option-drag from one along the row gives the chords you cross the same kind`}
        >
          <span>Chord</span>
          <span class="chord-brush-name" aria-hidden="true">
            {CHORD_TYPES[brush()].short}
          </span>
          <select data-chord-brush="" aria-label="Chord of a new step" value={String(brush())} onChange={(e) => setBrush(Number(e.currentTarget.value))}>
            <For each={CHORD_TYPES}>
              {(c, k) => (
                <option value={String(k())} selected={brush() === k()}>
                  {c.name}
                </option>
              )}
            </For>
          </select>
        </label>
        <For each={FLAGS}>
          {(f) => (
            <div class="roll-flag-label" title={f.title} aria-hidden="true">
              {f.label}
            </div>
          )}
        </For>
      </div>
      <div
        ref={cols}
        class="roll-cols"
        onPointerDown={(e) => paint.down(e, cols)}
        onMouseDown={(e) => paint.hold(e)}
        onPointerOver={(e) => paint.over(e)}
        onContextMenu={(e) => e.preventDefault()}
      >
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
                      onClick={(e) => {
                        if (!paint.took(e)) clickNote(i, n);
                      }}
                    >
                      {on() && step(i).oct !== 0 ? (step(i).oct > 0 ? '↑' : '↓') : ''}
                    </button>
                  );
                }}
              </For>
              <div class="roll-gap" />
              <div
                class="chord-cell"
                role="gridcell"
                classList={{ on: step(i).gate }}
                title={step(i).gate ? `${type(i).name}. Option-drag along the row to give other chords this kind` : 'No chord on this step'}
              >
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
                    onClick={(e) => {
                      if (!paint.took(e)) toggleFlag(i, f.flag);
                    }}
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
