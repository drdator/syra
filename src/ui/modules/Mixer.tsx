import { For, createSignal } from 'solid-js';
import { DEVICE_IDS, type DeviceId } from '../../model/ids';
import { Fader } from '../controls/Fader';
import { Knob } from '../controls/Knob';
import { ParamToggle } from '../controls/Switches';
import { TRACK_HUES, TRACK_LABELS, useStore } from '../ctx';
import { CaretDown } from '../icons';
import { page } from '../page';
import { Meter } from './Channel';

/** The knobs of a channel, in the order of its strip on the instrument's own panel. */
const KNOBS = ['level', 'pan', 'filter', 'delaySend', 'reverbSend', 'duck'] as const;
const KNOB_HEADS = ['Level', 'Pan', 'Filter', 'Delay', 'Reverb', 'Duck'];

/**
 * Every mixer channel in one place, and the master output: for balancing the instruments against
 * each other without going from one to the next. These are the controls of the strips on the
 * instruments' own panels, a second time: the same params, so each pair moves as one.
 *
 * Two layouts of the one markup (styles.css):
 *  - a board under the arrangement, opened and closed by its name like the arrangement (closed
 *    to begin with): a strip per channel, side by side, each with an upright fader for its level
 *    and its meter beside that, its knobs, and its three keys;
 *  - on a phone a page of its own (always open), a row per channel, where the level is a knob like the others
 *    (the screen is too low for a fader to be worth its travel). The channel's filter is on this
 *    page only: a strip on an instrument's page has no room for it.
 * So the level is here twice, as a fader and as a knob, and each layout shows its one.
 */
export function MixerPanel() {
  const { state } = useStore();
  const [open, setOpen] = createSignal(false);

  const channel = (d: DeviceId) => (
    <div class="mixer-row" role="group" aria-label={`${TRACK_LABELS[d]} mixer channel`} data-settings={`${d}.channel`} style={{ '--hue': TRACK_HUES[d] }}>
      <span class="mixer-name">
        <span class="mod-key" aria-hidden="true" />
        {TRACK_LABELS[d]}
      </span>
      <Meter turns level={() => state.meters.devices[d]} label={`${TRACK_LABELS[d]} output level`} />
      <Fader id={`${d}.level`} />
      <For each={KNOBS}>{(k) => <Knob id={`${d}.${k}`} size="sm" />}</For>
      <div class="mixer-keys">
        <ParamToggle id={`${d}.dist`} title="Send this channel through the distortion" queue />
        <ParamToggle id={`${d}.mute`} title="Mute this channel" queue exclusive />
        <ParamToggle id={`${d}.solo`} title="Solo this channel: silence every channel that is not soloed" queue exclusive />
      </div>
    </div>
  );

  return (
    <section class="mixer" classList={{ open: open(), shown: page() === 'mix' }} aria-label="Mixer" data-page="mix">
      <div class="arr-toolbar">
        <button type="button" class="arr-toggle" aria-expanded={open()} onClick={() => setOpen(!open())} title={open() ? 'Hide the mixer' : 'Show the mixer'}>
          <CaretDown class="chev" />
          <span class="arr-title">Mixer</span>
        </button>
      </div>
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
            <Meter turns level={() => state.meters.master[0]} label="Output left" />
            <Meter turns level={() => state.meters.master[1]} label="Output right" />
          </div>
          <Fader id="master.level" />
          <Knob id="master.level" size="sm" />
        </div>
      </div>
    </section>
  );
}
