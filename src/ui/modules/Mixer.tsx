import { For } from 'solid-js';
import { DEVICE_IDS, type DeviceId } from '../../model/ids';
import { Knob } from '../controls/Knob';
import { ParamToggle } from '../controls/Switches';
import { TRACK_HUES, TRACK_LABELS, useStore } from '../ctx';
import { page } from '../page';
import { Meter } from './Channel';

/** The knobs of a channel, in the order of its strip on the instrument's own page. */
const KNOBS = ['level', 'pan', 'filter', 'delaySend', 'reverbSend', 'duck'] as const;
const KNOB_HEADS = ['Level', 'Pan', 'Filter', 'Delay', 'Reverb', 'Duck'];

/**
 * Every mixer channel on one page (the phone layout only), a row each, and the master output
 * under them: for balancing the instruments against each other without going from page to page.
 * These are the controls of the strips on the instruments' own pages, a second time: the same
 * params, so each pair moves as one. The channel's filter (a low-pass to the left of the middle,
 * a high-pass to the right) is on this page only: a strip on a phone has no room for it.
 */
export function MixerPanel() {
  const { state } = useStore();

  const channel = (d: DeviceId) => (
    <div class="mixer-row" role="group" aria-label={`${TRACK_LABELS[d]} mixer channel`} style={{ '--hue': TRACK_HUES[d] }}>
      <span class="mixer-name">
        <span class="mod-key" aria-hidden="true" />
        {TRACK_LABELS[d]}
      </span>
      <Meter horizontal level={() => state.meters.devices[d]} label={`${TRACK_LABELS[d]} output level`} />
      <For each={KNOBS}>{(k) => <Knob id={`${d}.${k}`} size="sm" />}</For>
      <ParamToggle id={`${d}.dist`} title="Send this channel through the distortion" />
      <ParamToggle id={`${d}.mute`} title="Mute this channel" queue exclusive />
      <ParamToggle id={`${d}.solo`} title="Solo this channel: silence every channel that is not soloed" queue exclusive />
    </div>
  );

  return (
    <section class="mixer" classList={{ shown: page() === 'mix' }} aria-label="Mixer" data-page="mix">
      <h2 class="visually-hidden">Mixer</h2>
      <div class="mixer-grid">
        <div class="mixer-heads" aria-hidden="true">
          <For each={KNOB_HEADS}>{(h) => <span>{h}</span>}</For>
        </div>
        <For each={DEVICE_IDS}>{channel}</For>
        <div class="mixer-row mixer-master" role="group" aria-label="Master output" style={{ '--hue': TRACK_HUES.master }}>
          <span class="mixer-name">
            <span class="mod-key" aria-hidden="true" />
            Master
          </span>
          <div class="mixer-out" role="group" aria-label="Output level">
            <Meter horizontal level={() => state.meters.master[0]} label="Output left" />
            <Meter horizontal level={() => state.meters.master[1]} label="Output right" />
          </div>
          <Knob id="master.level" size="sm" />
        </div>
      </div>
    </section>
  );
}
