import { For, Index, type JSX } from 'solid-js';
import { MAX_STEPS } from '../../model/ids';
import { COMP_TARGETS, DUCK_SOURCES, PCF_TARGETS } from '../../model/params';
import type { SettingsGroup } from '../../model/settings';
import { Knob } from '../controls/Knob';
import { ParamSelect, ParamToggle } from '../controls/Switches';
import { TRACK_HUES, usePlayStep, useStore } from '../ctx';
import { page } from '../page';
import { Meter, meterPosition } from './Channel';
import { ModuleFrame } from './Module';
import { gridKeyNav } from './gridNav';
import { createPainter } from './paint';

const STEPS = Array.from({ length: MAX_STEPS }, (_, i) => i);
const TARGET_NAMES: Record<string, string> = {
  off: 'Off',
  master: 'Master',
  bass1: 'Bass 1',
  bass2: 'Bass 2',
  drumA: 'Drum A',
  drumB: 'Drum B',
  chord: 'Chords',
};
const COMP_LABELS = COMP_TARGETS.map((k) => TARGET_NAMES[k]);
/** Marks printed under the output meter, in dB. */
const METER_MARKS = [-36, -24, -12, -6, 0];
const PCF_LABELS = PCF_TARGETS.map((k) => TARGET_NAMES[k]);
const DUCK_LABELS = DUCK_SOURCES.map((k) => (k === 'beat' ? 'Every beat' : `${TARGET_NAMES[k]} kick`));

/** A box of the effects panel. `settings`: the group its controls are, for copy and paste (see settingsClip.ts). */
function Unit(props: { title: string; class?: string; hue?: string; note?: string; settings?: SettingsGroup; children: JSX.Element }) {
  return (
    <section
      class={`unit ${props.class ?? ''}`}
      style={{ '--hue': props.hue ?? TRACK_HUES.fx }}
      aria-label={props.title}
      title={props.note}
      data-settings={props.settings}
    >
      <h3 class="unit-title">{props.title}</h3>
      <div class="unit-body">{props.children}</div>
    </section>
  );
}

/** The send and insert effects, and the master output. */
export function EffectsPanel() {
  const { state } = useStore();
  return (
    <section
      class="module module-fx"
      classList={{ shown: page() === 'fx' }}
      style={{ '--hue': TRACK_HUES.fx }}
      aria-label="Effects and master"
      data-page="fx"
    >
      <header class="mod-head">
        <h2 class="mod-title">
          <span class="mod-key" aria-hidden="true" />
          Effects
        </h2>
      </header>
      <div class="units">
        <Unit title="Delay" class="unit-delay" settings="delay" note="Echo. Each channel feeds it with its Delay knob.">
          <Knob id="delay.steps" label="Time" />
          <Knob id="delay.feedback" />
          <Knob id="delay.pan" />
          <Knob id="delay.level" />
          <ParamToggle id="delay.triplet" title="Count the delay time in 8th-note triplets instead of 16th steps" />
        </Unit>
        <Unit title="Reverb" class="unit-reverb" settings="reverb" note="Room. Each channel feeds it with its Reverb knob.">
          <Knob id="reverb.size" />
          <Knob id="reverb.decay" />
          <Knob id="reverb.damp" />
          <Knob id="reverb.level" />
        </Unit>
        <Unit title="Distortion" class="unit-dist" settings="dist" note="Shared by every channel whose Dist switch is on.">
          <Knob id="dist.amount" />
          <Knob id="dist.shape" />
        </Unit>
        <Unit title="Compressor" class="unit-comp" settings="comp" note="Squeezes one channel or the whole mix.">
          <ParamSelect id="comp.target" label="Input" optionLabels={COMP_LABELS} title="Which signal the compressor works on" />
          <Knob id="comp.ratio" />
          <Knob id="comp.threshold" />
        </Unit>
        <Unit
          title="Ducker"
          class="unit-duck"
          settings="duck"
          note="Dips every channel as far as its Duck knob says, each time it is set off. Amount turns all the Duck knobs down together. Release: how long it takes to come back up. Shape: soft, it eases back at once; hard, it stays down and then snaps back."
        >
          <ParamSelect
            id="duck.source"
            label="Trigger"
            optionLabels={DUCK_LABELS}
            title="What sets the duck off: every beat, or each bass drum hit of a drum machine (heard or muted)"
          />
          <Knob id="duck.amount" />
          <Knob id="duck.release" />
          <Knob id="duck.shape" />
        </Unit>
        <Unit title="Master" class="unit-master" hue={TRACK_HUES.master}>
          <Knob id="master.level" size="lg" />
          <div class="output-meter" role="group" aria-label="Output level">
            <span class="output-ch" aria-hidden="true">L</span>
            <Meter horizontal level={() => state.meters.master[0]} label="Output left" />
            <span class="output-ch" aria-hidden="true">R</span>
            <Meter horizontal level={() => state.meters.master[1]} label="Output right" />
            <div class="output-scale" aria-hidden="true">
              <For each={METER_MARKS}>{(db) => <span style={{ left: `${meterPosition(db) * 100}%` }}>{db === 0 ? '0 dB' : db}</span>}</For>
            </div>
          </div>
        </Unit>
      </div>
    </section>
  );
}

/** The pattern-controlled filter: an insert effect whose envelope is fired by its own step row. */
export function FilterModule() {
  const { state, actions } = useStore();
  const pattern = () => state.song.patterns.pcf[state.song.selected.pcf];
  const length = () => pattern().length;
  const { isPlaying } = usePlayStep('pcf', length);
  const on = (s: number) => pattern().steps[s];
  const painter = createPainter<boolean>((cell, v) => {
    const s = Number(cell.dataset.step);
    if (on(s) !== v) actions.setPcfStep(s, v);
  });
  let row!: HTMLDivElement;

  return (
    <ModuleFrame
      track="pcf"
      kind="pcf"
      title="Filter"
      label="Pattern filter"
      controls={
        <div class="ctl-group sound" role="group" aria-label="Filter settings">
          <ParamSelect id="pcf.target" label="Input" optionLabels={PCF_LABELS} title="Which channel runs through the filter" />
          <ParamToggle id="pcf.mode" names={['LP', 'BP']} title="Filter type: low-pass or band-pass" />
          <Knob id="pcf.freq" />
          <Knob id="pcf.q" />
          <Knob id="pcf.amount" />
          <Knob id="pcf.decay" />
        </div>
      }
    >
      <div
        ref={row}
        class="pcf-steps"
        role="grid"
        aria-label="Filter envelope triggers"
        onKeyDown={gridKeyNav}
        onPointerOver={(e) => painter.over(e)}
      >
        <span class="pcf-steps-label" title="Each lit step fires the filter envelope">
          Trigger
        </span>
        <div class="pcf-cells" role="row">
          <Index each={STEPS}>
            {(_, s) => (
              <button
                type="button"
                class="pcf-cell"
                role="gridcell"
                tabIndex={s === 0 ? 0 : -1}
                data-r={0}
                data-c={s}
                data-paint=""
                data-track="pcf"
                data-step={s}
                classList={{ on: on(s), playing: isPlaying(s), beyond: s >= length(), beat: s % 4 === 0 }}
                aria-pressed={on(s)}
                aria-label={`Filter trigger step ${s + 1}`}
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  e.preventDefault();
                  const next = !on(s);
                  actions.setPcfStep(s, next);
                  painter.start(e, next, row);
                }}
                onClick={(e) => {
                  if (e.detail === 0) actions.setPcfStep(s, !on(s));
                }}
              >
                <span>{s + 1}</span>
              </button>
            )}
          </Index>
        </div>
      </div>
    </ModuleFrame>
  );
}
