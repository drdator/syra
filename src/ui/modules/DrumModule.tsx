import { For, Index, Show, createSignal } from 'solid-js';
import { KIT_VOICE_PARAMS, KIT_VOICES, MAX_STEPS, VOICE_LABELS, type DrumId } from '../../model/ids';
import type { ParamId } from '../../model/params';
import { sampleBank } from '../../model/samples';
import { CHANCES, MAX_PITCH, ROLLS, chanceAt, pitchAt, pitchLabel, rollAt } from '../../model/rolls';
import type { DrumHit } from '../../model/types';
import { Knob } from '../controls/Knob';
import { TRACK_LABELS, usePlayStep, useStore } from '../ctx';
import { MixGroup } from './Channel';
import { ModuleFrame } from './Module';
import { gridKeyNav } from './gridNav';
import { createPainter } from './paint';
import { SampleFit, SampleSlot, loadSampleFile } from './SampleSlot';
import { SampleView } from './SampleView';
import { audioFile } from '../sampleFile';

const STEPS = Array.from({ length: MAX_STEPS }, (_, i) => i);
const HIT_NAMES = ['off', 'hit', 'accented hit'];

/**
 * The two rows under the grid: what the hits of the voice that is picked have beside being hits
 * (model/rolls.ts). A click steps a hit through the values, as a click on a step does; where the
 * voice has no hit there is nothing to set.
 */
type Lane = 'roll' | 'chance';
const LANES: { lane: Lane; label: string; values: readonly number[]; title: string }[] = [
  { lane: 'roll', label: 'Roll', values: ROLLS, title: 'Roll: play the hit 2, 3 or 4 times inside its step. Click a hit\'s step to step through them.' },
  { lane: 'chance', label: 'Chance', values: CHANCES, title: 'Chance: the hit plays only some of the times it comes round, 75, 50 or 25 in a hundred. Click a hit\'s step to step through them.' },
];
/**
 * The row under those on the sampler: how many semitones higher or lower a hit plays its pad's
 * sample. There are too many values
 * to click through, so a click on the top half of a hit's step raises it a semitone and one on
 * the bottom half lowers it; a drag up or down goes further, and a double click puts it back.
 */
const PITCH_TITLE =
  'Pitch: play the pad\'s sample up to 12 semitones higher or lower on this hit. Click the top half of a hit\'s step to raise it a semitone, the bottom half to lower it, or drag up or down. A double click puts it back. With the step in focus: + and \u2212, 0 to put it back.';
/** How far the pointer moves for a semitone, dragging a pitch. */
const PITCH_DRAG_PX = 6;
/** A semitone or semitones, in words. */
const semitones = (n: number) => `${Math.abs(n)} semitone${Math.abs(n) === 1 ? '' : 's'}`;
/** What a hit has beside being a hit, in words (nothing when it is a plain hit). */
const extrasInWords = (roll: number, chance: number, pitch = 0) =>
  (roll > 1 ? `, played ${roll} times` : '') +
  (chance < 100 ? `, ${chance}% chance` : '') +
  (pitch ? `, ${semitones(pitch)} ${pitch > 0 ? 'higher' : 'lower'}` : '');

/**
 * What a voice is called. A pad of the sampler goes by its number and, when it has a sample, the
 * name of that: "3 snare".
 */
function useVoiceNames(d: DrumId): (v: number) => string {
  const { state } = useStore();
  const voices = KIT_VOICES[d];
  if (d !== 'sampler') return (v) => VOICE_LABELS[voices[v]];
  return (v) => {
    const name = state.song.samples?.[v]?.name;
    return name ? `${v + 1} ${name}` : VOICE_LABELS[voices[v]];
  };
}

/**
 * A drum machine, or the sampler, which is played like one: its voices are its pads, and beside
 * the knobs of the pad that is picked is the sample on it.
 */
export function DrumModule(props: { device: DrumId }) {
  const { state } = useStore();
  const d = props.device;
  const voices = KIT_VOICES[d];
  const name = useVoiceNames(d);
  const sampler = d === 'sampler';
  const voiceParams = KIT_VOICE_PARAMS[d] as Record<string, readonly string[]>;
  /**
   * The voice whose knobs are on the panel. A kit has up to four knobs for each of its eleven
   * voices; showing one voice at a time keeps the panel readable. Every voice's knobs stay in the
   * document (hidden), so each param always has exactly one control.
   */
  const [voice, setVoice] = createSignal(0);
  /** The sampler's window: its pattern (Steps), or the sample on the picked pad drawn large (Sample). */
  const [view, setView] = createSignal<'steps' | 'sample'>('steps');
  const viewSwitch = () => (
    <span class="tool-group view-switch" role="group" aria-label="Sampler view">
      <button type="button" class="tool" aria-pressed={view() === 'steps'} data-view="steps" title="The sampler's pattern" onClick={() => setView('steps')}>
        Steps
      </button>
      <button
        type="button"
        class="tool"
        aria-pressed={view() === 'sample'}
        data-view="sample"
        title="The sample on the picked pad, large: where it is played from and to, its fades and reverse, and copying it to another pad"
        onClick={() => setView('sample')}
      >
        Sample
      </button>
    </span>
  );
  /** The widest voice sets the width of the knob area, so the panel does not shift between voices. */
  const maxKnobs = Math.max(...voices.map((v) => voiceParams[v].length));
  const voiceAutomated = (v: string) => voiceParams[v].some((p) => state.automated[`${d}.${v}.${p}` as ParamId]);
  const pick = (
    <label class="ctl pselect voice-pick" title={`Which ${sampler ? 'pad' : 'voice'} the knobs beside it shape. Clicking a ${sampler ? 'pad' : 'voice name'} in the grid picks it too.`}>
      <span class="pselect-box">
        <select aria-label={`${TRACK_LABELS[d]} ${sampler ? 'pad' : 'voice'} to edit`} onChange={(e) => setVoice(e.currentTarget.selectedIndex)}>
          <For each={voices}>{(_, vi) => <option selected={voice() === vi()}>{name(vi())}</option>}</For>
        </select>
      </span>
      {!sampler && <span class="ctl-label">Voice</span>}
    </label>
  );

  return (
    <ModuleFrame
      track={d}
      kind="drum"
      title={TRACK_LABELS[d]}
      lead={sampler ? viewSwitch : undefined}
      alt={sampler ? { shown: () => view() === 'sample', body: () => <SampleView pad={voice()} lead={viewSwitch()} /> } : undefined}
      controls={
        <>
          <div class="ctl-group sound" role="group" aria-label={`${TRACK_LABELS[d]} sound`}>
            {sampler ? (
              <>
                {/* The pad and the sample on it, one over the other: as wide as a drum machine's voice menu. */}
                <div class="pad-stack">
                  {pick}
                  <SampleSlot pad={voice()} onOpen={() => setView('sample')} />
                </div>
                <SampleFit pad={voice()} />
              </>
            ) : (
              pick
            )}
            <For each={voices}>
              {(v, vi) => (
                <div
                  class="voice-knobs"
                  classList={{ fitted: sampler && !!state.song.samples?.[vi()]?.fit }}
                  style={{ '--n': maxKnobs }}
                  hidden={voice() !== vi()}
                  role="group"
                  aria-label={`${VOICE_LABELS[v]} sound`}
                  data-voice-knobs={v}
                >
                  <For each={voiceParams[v]}>{(p) => <Knob id={`${d}.${v}.${p}` as ParamId} />}</For>
                </div>
              )}
            </For>
            <span class="ctl-rule" aria-hidden="true" />
            <Knob id={`${d}.accent`} />
          </div>
          <MixGroup device={d} />
        </>
      }
    >
      <DrumGrid device={d} voice={voice()} onVoice={setVoice} voiceAutomated={voiceAutomated} />
    </ModuleFrame>
  );
}

function DrumGrid(props: { device: DrumId; voice: number; onVoice: (v: number) => void; voiceAutomated: (voice: string) => boolean }) {
  const store = useStore();
  const { state, actions } = store;
  const d = props.device;
  const voices = KIT_VOICES[d];
  const name = useVoiceNames(d);
  const sampler = d === 'sampler';
  /** A pad without a sample, or one whose audio is not here, makes no sound. */
  const silent = (v: number) => {
    if (!sampler) return false;
    void state.sampleRev;
    const ref = state.song.samples?.[v];
    return !ref || !sampleBank.has(ref.id);
  };
  const pattern = () => state.song.patterns[d][state.song.selected[d]];
  const length = () => pattern().length;
  const { isPlaying } = usePlayStep(d, length);
  const hit = (v: number, s: number) => pattern().rows[v][s];
  const roll = (v: number, s: number) => (hit(v, s) ? rollAt(pattern(), v, s) : 1);
  const chance = (v: number, s: number) => (hit(v, s) ? chanceAt(pattern(), v, s) : 100);
  const pitch = (v: number, s: number) => (hit(v, s) ? pitchAt(pattern(), v, s) : 0);
  /** Pitch the picked voice's hit on step `s`, and hear it so when the song is not playing. */
  const setPitch = (s: number, value: number) => {
    const v = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, Math.round(value)));
    if (!hit(props.voice, s) || pitch(props.voice, s) === v) return;
    actions.setDrumPitch(d, props.voice, s, v);
    if (!state.transport.playing) actions.auditionDrum(d, props.voice, v);
  };
  const laneValue = (lane: Lane, s: number) => (lane === 'roll' ? roll(props.voice, s) : chance(props.voice, s));
  const setLane = (lane: Lane, s: number, value: number) => {
    if (!hit(props.voice, s) || laneValue(lane, s) === value) return;
    if (lane === 'roll') actions.setDrumRoll(d, props.voice, s, value);
    else actions.setDrumChance(d, props.voice, s, value);
  };
  /** The value after the one a step has: a click steps through them and comes round. */
  const nextInLane = (lane: Lane, s: number) => {
    const values = LANES.find((l) => l.lane === lane)!.values;
    return values[(values.indexOf(laneValue(lane, s)) + 1) % values.length];
  };
  // A drag along a lane gives the hits it passes the value the first one got.
  const lanePainter = createPainter<{ lane: Lane; value: number }>((cell, v) => {
    if (cell.dataset.lane === v.lane) setLane(v.lane, Number(cell.dataset.step), v.value);
  });

  // Last painted cell, so a fast drag that skips cells still fills the steps in between.
  let last: { v: number; s: number } | null = null;
  const paint = (v: number, s: number, value: DrumHit) => {
    if (hit(v, s) !== value) actions.setDrumHit(d, v, s, value);
  };
  const painter = createPainter<DrumHit>((cell, value) => {
    const v = Number(cell.dataset.voice);
    const s = Number(cell.dataset.step);
    if (last && last.v === v) {
      // Fill the steps strictly between the last painted cell and this one. Bounded by
      // construction: the pointer can re-enter the cell it is already on (last.s === s), and a
      // loop that walked "towards s" from there would never arrive.
      const lo = Math.min(last.s, s);
      const hi = Math.max(last.s, s);
      for (let i = lo + 1; i < hi; i++) paint(v, i, value);
    }
    paint(v, s, value);
    last = { v, s };
  });
  let gridEl!: HTMLDivElement;

  const cycle = (v: number, s: number): DrumHit => ((hit(v, s) + 1) % 3) as DrumHit;

  return (
    <div
      ref={gridEl}
      class="drum-grid"
      role="grid"
      aria-label={`${TRACK_LABELS[d]} steps`}
      onKeyDown={gridKeyNav}
      onPointerOver={(e) => {
        painter.over(e);
        lanePainter.over(e);
      }}
    >
      <div class="drum-row drum-head" aria-hidden="true">
        <span class="voice-name-head" />
        <div class="drum-cells">
          <Index each={STEPS}>
            {(_, s) => (
              <span class="step-num" classList={{ playing: isPlaying(s), beyond: s >= length(), beat: s % 4 === 0 }}>
                {s + 1}
              </span>
            )}
          </Index>
        </div>
      </div>
      <For each={voices}>
        {(voice, vi) => (
          <div
            class="drum-row"
            role="row"
            classList={{ current: props.voice === vi(), silent: silent(vi()) }}
            // An audio file dropped on a pad's row lands on the pad.
            onDragOver={sampler ? (e) => e.preventDefault() : undefined}
            onDrop={
              sampler
                ? (e) => {
                    e.preventDefault();
                    const file = audioFile(e.dataTransfer?.files);
                    if (!file) return;
                    props.onVoice(vi());
                    void loadSampleFile(store, vi(), file);
                  }
                : undefined
            }
          >
            <button
              type="button"
              class="voice-name"
              classList={{ automated: props.voiceAutomated(voice) }}
              data-track={d}
              data-audition={vi()}
              aria-pressed={props.voice === vi()}
              title={sampler ? `${name(vi())}: hear it, and show its sample and its knobs. An audio file dropped here lands on the pad.` : `${VOICE_LABELS[voice]}: hear it and show its knobs`}
              onClick={() => {
                props.onVoice(vi());
                actions.auditionDrum(d, vi());
              }}
            >
              {name(vi())}
            </button>
            <div class="drum-cells">
              <Index each={STEPS}>
                {(_, s) => (
                  <button
                    type="button"
                    class="drum-cell"
                    role="gridcell"
                    tabIndex={vi() === 0 && s === 0 ? 0 : -1}
                    data-r={vi()}
                    data-c={s}
                    data-paint=""
                    data-track={d}
                    data-voice={vi()}
                    data-step={s}
                    data-hit={hit(vi(), s)}
                    data-roll={roll(vi(), s) > 1 ? roll(vi(), s) : undefined}
                    data-chance={chance(vi(), s) < 100 ? chance(vi(), s) : undefined}
                    data-pitch={pitch(vi(), s) > 0 ? 'up' : pitch(vi(), s) < 0 ? 'down' : undefined}
                    classList={{
                      hit: hit(vi(), s) === 1,
                      acc: hit(vi(), s) === 2,
                      playing: isPlaying(s),
                      beyond: s >= length(),
                      beat: s % 4 === 0,
                    }}
                    aria-label={`${name(vi())} step ${s + 1}: ${HIT_NAMES[hit(vi(), s)]}${extrasInWords(roll(vi(), s), chance(vi(), s), pitch(vi(), s))}`}
                    onPointerDown={(e) => {
                      if (e.button !== 0) return;
                      e.preventDefault();
                      const next = cycle(vi(), s);
                      actions.setDrumHit(d, vi(), s, next);
                      last = { v: vi(), s };
                      painter.start(e, next, gridEl);
                    }}
                    onClick={(e) => {
                      // Keyboard activation (pointer clicks are handled on pointerdown).
                      if (e.detail === 0) actions.setDrumHit(d, vi(), s, cycle(vi(), s));
                    }}
                  />
                )}
              </Index>
            </div>
          </div>
        )}
      </For>
      <For each={LANES}>
        {(l, li) => (
          <div class="drum-row drum-lane" role="row" data-lane-row={l.lane}>
            <span class="lane-name" title={`${l.title}\nThe row is for the ${sampler ? 'pad' : 'voice'} that is picked: ${name(props.voice)}.`}>
              {l.label}
            </span>
            <div class="drum-cells">
              <Index each={STEPS}>
                {(_, s) => {
                  const has = () => hit(props.voice, s) !== 0;
                  const value = () => laneValue(l.lane, s);
                  const set = () => has() && value() !== l.values[0];
                  return (
                    <button
                      type="button"
                      class="lane-cell"
                      role="gridcell"
                      tabIndex={-1}
                      data-r={voices.length + li()}
                      data-c={s}
                      data-paint=""
                      data-track={d}
                      data-lane={l.lane}
                      data-step={s}
                      data-value={value()}
                      aria-disabled={!has()}
                      classList={{ set: set(), none: !has(), beyond: s >= length(), beat: s % 4 === 0 }}
                      aria-label={
                        has()
                          ? `${l.label} of ${name(props.voice)} step ${s + 1}: ${l.lane === 'roll' ? (value() > 1 ? `${value()} times` : 'once') : `${value()}%`}`
                          : `${l.label} of ${name(props.voice)} step ${s + 1}: no hit`
                      }
                      onPointerDown={(e) => {
                        if (e.button !== 0) return;
                        e.preventDefault();
                        if (!has()) return;
                        const next = nextInLane(l.lane, s);
                        setLane(l.lane, s, next);
                        lanePainter.start(e, { lane: l.lane, value: next }, gridEl);
                      }}
                      onClick={(e) => {
                        // Keyboard activation (pointer clicks are handled on pointerdown).
                        if (e.detail === 0 && has()) setLane(l.lane, s, nextInLane(l.lane, s));
                      }}
                    >
                      {set() ? value() : ''}
                    </button>
                  );
                }}
              </Index>
            </div>
          </div>
        )}
      </For>
      <Show when={sampler}>
      <div class="drum-row drum-lane" role="row" data-lane-row="pitch">
        <span class="lane-name" title={`${PITCH_TITLE}\nThe row is for the pad that is picked: ${name(props.voice)}.`}>
          Pitch
        </span>
        <div class="drum-cells">
          <Index each={STEPS}>
            {(_, s) => {
              const has = () => hit(props.voice, s) !== 0;
              const value = () => pitch(props.voice, s);
              // A press: where it started, and whether it has been dragged (then it is no click).
              let press: { y: number; from: number; dragged: boolean } | null = null;
              return (
                <button
                  type="button"
                  class="lane-cell pitch-cell"
                  role="gridcell"
                  tabIndex={-1}
                  data-r={voices.length + LANES.length}
                  data-c={s}
                  data-track={d}
                  data-lane="pitch"
                  data-step={s}
                  data-value={value()}
                  aria-disabled={!has()}
                  classList={{ set: value() !== 0, none: !has(), beyond: s >= length(), beat: s % 4 === 0 }}
                  aria-label={
                    has()
                      ? `Pitch of ${name(props.voice)} step ${s + 1}: ${value() ? `${semitones(value())} ${value() > 0 ? 'higher' : 'lower'}` : 'as it is'}`
                      : `Pitch of ${name(props.voice)} step ${s + 1}: no hit`
                  }
                  title={has() ? PITCH_TITLE : undefined}
                  onPointerDown={(e) => {
                    if (e.button !== 0) return;
                    e.preventDefault();
                    if (!has()) return;
                    e.currentTarget.setPointerCapture?.(e.pointerId);
                    press = { y: e.clientY, from: value(), dragged: false };
                  }}
                  onPointerMove={(e) => {
                    if (!press) return;
                    const dy = press.y - e.clientY;
                    if (!press.dragged && Math.abs(dy) < PITCH_DRAG_PX / 2) return;
                    press.dragged = true;
                    setPitch(s, press.from + Math.round(dy / PITCH_DRAG_PX));
                  }}
                  onPointerUp={(e) => {
                    if (!press) return;
                    const { dragged, from } = press;
                    press = null;
                    if (dragged) return;
                    const box = e.currentTarget.getBoundingClientRect();
                    setPitch(s, from + (e.clientY < box.top + box.height / 2 ? 1 : -1));
                  }}
                  onPointerCancel={() => (press = null)}
                  onDblClick={() => has() && setPitch(s, 0)}
                  onKeyDown={(e) => {
                    if (!has()) return;
                    const by: Record<string, number> = { '+': 1, '=': 1, PageUp: 1, '-': -1, '\u2212': -1, PageDown: -1 };
                    if (e.key in by) setPitch(s, value() + by[e.key]);
                    else if (e.key === '0' || e.key === 'Delete' || e.key === 'Backspace') setPitch(s, 0);
                    else return;
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                  onClick={(e) => {
                    // Keyboard activation (pointer clicks are handled on pointerup): a semitone up.
                    if (e.detail === 0 && has()) setPitch(s, value() + 1);
                  }}
                >
                  {value() !== 0 ? pitchLabel(value()) : ''}
                </button>
              );
            }}
          </Index>
        </div>
      </div>
      </Show>
    </div>
  );
}
