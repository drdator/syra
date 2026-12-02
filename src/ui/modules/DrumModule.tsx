import { For, Index, createSignal } from 'solid-js';
import { KIT_VOICE_PARAMS, KIT_VOICES, MAX_STEPS, VOICE_LABELS, type DrumId } from '../../model/ids';
import type { ParamId } from '../../model/params';
import type { DrumHit } from '../../model/types';
import { Knob } from '../controls/Knob';
import { TRACK_LABELS, usePlayStep, useStore } from '../ctx';
import { MixGroup } from './Channel';
import { ModuleFrame } from './Module';
import { gridKeyNav } from './gridNav';
import { createPainter } from './paint';

const STEPS = Array.from({ length: MAX_STEPS }, (_, i) => i);
const HIT_NAMES = ['off', 'hit', 'accented hit'];

export function DrumModule(props: { device: DrumId }) {
  const { state } = useStore();
  const d = props.device;
  const voices = KIT_VOICES[d];
  const voiceParams = KIT_VOICE_PARAMS[d] as Record<string, readonly string[]>;
  /**
   * The voice whose knobs are on the panel. A kit has up to four knobs for each of its eleven
   * voices; showing one voice at a time keeps the panel readable. Every voice's knobs stay in the
   * document (hidden), so each param always has exactly one control.
   */
  const [voice, setVoice] = createSignal(0);
  /** The widest voice sets the width of the knob area, so the panel does not shift between voices. */
  const maxKnobs = Math.max(...voices.map((v) => voiceParams[v].length));
  const voiceAutomated = (v: string) => voiceParams[v].some((p) => state.automated[`${d}.${v}.${p}` as ParamId]);

  return (
    <ModuleFrame
      track={d}
      kind="drum"
      title={TRACK_LABELS[d]}
      controls={
        <>
          <div class="ctl-group sound" role="group" aria-label={`${TRACK_LABELS[d]} sound`}>
            <label class="ctl pselect voice-pick" title="Which voice the knobs beside it shape. Clicking a voice name in the grid picks it too.">
              <span class="pselect-box">
                <select aria-label={`${TRACK_LABELS[d]} voice to edit`} onChange={(e) => setVoice(e.currentTarget.selectedIndex)}>
                  <For each={voices}>{(v, vi) => <option selected={voice() === vi()}>{VOICE_LABELS[v]}</option>}</For>
                </select>
              </span>
              <span class="ctl-label">Voice</span>
            </label>
            <For each={voices}>
              {(v, vi) => (
                <div class="voice-knobs" style={{ '--n': maxKnobs }} hidden={voice() !== vi()} role="group" aria-label={`${VOICE_LABELS[v]} sound`}>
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
  const { state, actions } = useStore();
  const d = props.device;
  const voices = KIT_VOICES[d];
  const pattern = () => state.song.patterns[d][state.song.selected[d]];
  const length = () => pattern().length;
  const { isPlaying } = usePlayStep(d, length);
  const hit = (v: number, s: number) => pattern().rows[v][s];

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
      onPointerOver={(e) => painter.over(e)}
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
          <div class="drum-row" role="row" classList={{ current: props.voice === vi() }}>
            <button
              type="button"
              class="voice-name"
              classList={{ automated: props.voiceAutomated(voice) }}
              data-track={d}
              data-audition={vi()}
              aria-pressed={props.voice === vi()}
              title={`${VOICE_LABELS[voice]}: hear it and show its knobs`}
              onClick={() => {
                props.onVoice(vi());
                actions.auditionDrum(d, vi());
              }}
            >
              {VOICE_LABELS[voice]}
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
                    classList={{
                      hit: hit(vi(), s) === 1,
                      acc: hit(vi(), s) === 2,
                      playing: isPlaying(s),
                      beyond: s >= length(),
                      beat: s % 4 === 0,
                    }}
                    aria-label={`${VOICE_LABELS[voice]} step ${s + 1}: ${HIT_NAMES[hit(vi(), s)]}`}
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
    </div>
  );
}
