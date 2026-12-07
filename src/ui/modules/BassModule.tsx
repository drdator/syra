import { For, Index } from 'solid-js';
import { MAX_STEPS, NOTE_NAMES, type BassId } from '../../model/ids';
import type { BassStep } from '../../model/types';
import { Knob } from '../controls/Knob';
import { ParamToggle } from '../controls/Switches';
import { WaveSawtooth, WaveSquare } from '../icons';
import { TRACK_LABELS, usePlayStep, useStore } from '../ctx';
import { MixGroup } from './Channel';
import { ModuleFrame } from './Module';
import { gridKeyNav } from './gridNav';
import { RollKeys } from './RollKeys';
import { createRollPainter } from './rollPaint';

const STEPS = Array.from({ length: MAX_STEPS }, (_, i) => i);
/** Note rows top to bottom: the high C first. */
const NOTES = Array.from({ length: 13 }, (_, i) => 12 - i);
const BLACK = new Set([1, 3, 6, 8, 10]);

type Flag = 'down' | 'up' | 'accent' | 'slide';
const FLAGS: { flag: Flag; label: string; title: string }[] = [
  { flag: 'down', label: 'Oct down', title: 'Play this step an octave lower' },
  { flag: 'up', label: 'Oct up', title: 'Play this step an octave higher' },
  { flag: 'accent', label: 'Accent', title: 'Accent: a louder, brighter note (how much is set by the Accent knob)' },
  { flag: 'slide', label: 'Slide', title: 'Slide: hold this note and glide into the next one' },
];

export function BassModule(props: { device: BassId }) {
  const d = props.device;
  return (
    <ModuleFrame
      track={d}
      kind="bass"
      title={TRACK_LABELS[d]}
      controls={
        <>
          <div class="ctl-group sound" role="group" aria-label={`${TRACK_LABELS[d]} sound`}>
            <ParamToggle
              id={`${d}.wave`}
              names={['Saw', 'Square']}
              icons={[<WaveSawtooth />, <WaveSquare />]}
              title="Oscillator waveform"
            />
            <Knob id={`${d}.tune`} size="sm" />
            <Knob id={`${d}.cutoff`} size="lg" />
            <Knob id={`${d}.reso`} size="lg" />
            <Knob id={`${d}.envmod`} />
            <Knob id={`${d}.decay`} />
            <Knob id={`${d}.accent`} />
            <Knob id={`${d}.slide`} size="sm" />
          </div>
          <MixGroup device={d} />
        </>
      }
    >
      <BassRoll device={d} />
    </ModuleFrame>
  );
}

function BassRoll(props: { device: BassId }) {
  const { state, actions } = useStore();
  const d = props.device;
  const pattern = () => state.song.patterns[d][state.song.selected[d]];
  const length = () => pattern().length;
  const { isPlaying } = usePlayStep(d, length);

  const step = (i: number): BassStep => pattern().steps[i];

  const noteAt = (i: number) => (step(i).gate ? step(i).note : null);
  const draw = (i: number, n: number) => actions.setBassStep(d, i, { note: n, gate: true });
  const erase = (i: number) => actions.setBassStep(d, i, { gate: false });
  const clickNote = (i: number, n: number) => {
    if (noteAt(i) === n) return erase(i);
    draw(i, n);
    actions.auditionBass(d, i);
  };

  const flagOn = (i: number, f: Flag) => {
    const s = step(i);
    if (f === 'down') return s.oct === -1;
    if (f === 'up') return s.oct === 1;
    return s[f];
  };
  /** Up and Down are the two ways of one setting: one of them switched off leaves the other alone. */
  const setFlag = (i: number, f: Flag, on: boolean) => {
    if (f === 'accent' || f === 'slide') return actions.setBassStep(d, i, { [f]: on });
    const oct = f === 'down' ? -1 : 1;
    if (on || step(i).oct === oct) actions.setBassStep(d, i, { oct: on ? oct : 0 });
  };
  const toggleFlag = (i: number, f: Flag) => setFlag(i, f, !flagOn(i, f));

  // With a mouse the cells are painted: see rollPaint. A tap or a key is a click on one cell.
  const paint = createRollPainter<Flag, BassStep>({
    note: noteAt,
    draw,
    erase,
    hear: (i) => actions.auditionBass(d, i),
    flag: flagOn,
    setFlag,
    read: (i) => ({ ...step(i) }),
    write: (i, from) => actions.setBassStep(d, i, from),
    begin: () => actions.beginStroke(),
    end: () => actions.endStroke(),
  });
  let cols!: HTMLDivElement;

  return (
    <div class="roll" role="grid" aria-label={`${TRACK_LABELS[d]} steps`} onKeyDown={gridKeyNav}>
      <div class="roll-keys" aria-hidden="true">
        <div class="roll-head" />
        <RollKeys track={d} onPlay={(n) => actions.auditionBassNote(d, n)} />
        <div class="roll-gap" />
        <For each={FLAGS}>{(f) => <div class="roll-flag-label" title={f.title}>{f.label}</div>}</For>
      </div>
      <div
        ref={cols}
        class="roll-cols"
        onPointerDown={(e) => paint.down(e, cols)}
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
                      data-track={d}
                      data-step={i}
                      data-note={n}
                      classList={{
                        black: BLACK.has(n % 12),
                        c: n % 12 === 0,
                        on: on(),
                        accent: on() && step(i).accent,
                        slide: on() && step(i).slide,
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
              <For each={FLAGS}>
                {(f, k) => (
                  <button
                    type="button"
                    class={`flag-cell flag-${f.flag}`}
                    role="gridcell"
                    tabIndex={-1}
                    data-r={NOTES.length + 1 + k()}
                    data-c={i}
                    data-track={d}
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
