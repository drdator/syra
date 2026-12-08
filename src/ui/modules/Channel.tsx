import type { DeviceId } from '../../model/ids';
import { Knob } from '../controls/Knob';
import { ParamToggle } from '../controls/Switches';
import { TRACK_LABELS, useStore } from '../ctx';

/** Map a linear peak (0..1+) to a meter fraction on a -48..+3 dB scale. */
export function meterFraction(peak: number): number {
  if (!(peak > 0)) return 0;
  const db = 20 * Math.log10(peak);
  const f = (db + 48) / 51;
  return f < 0 ? 0 : f > 1 ? 1 : f;
}

/** Where a level in dB sits on the meter scale, as a fraction of its length. */
export function meterPosition(db: number): number {
  return (db + 48) / 51;
}

/**
 * One meter bar, vertical unless `horizontal`. Its colours lie along its length and stay there
 * (styles.css: green up to a safe level, yellow over that, red for the last 3 dB before clipping
 * and past it). A dark cover hides the part above the level, and only that cover's transform
 * changes.
 */
export function Meter(props: { level: () => number; label: string; horizontal?: boolean; turns?: boolean }) {
  // `turns`: the layout says which way it lies (the mixer's: upright on the board, lying in a
  // phone's rows), so the bar gets its length as a number and the style sheet scales the cover.
  const cover = () =>
    props.turns
      ? { '--meter': String(meterFraction(props.level())) }
      : { transform: `${props.horizontal ? 'scaleX' : 'scaleY'}(${1 - meterFraction(props.level())})` };
  return (
    <div
      class="meter"
      classList={{ 'meter-h': props.horizontal, 'meter-turns': props.turns }}
      role="meter"
      aria-label={props.label}
      aria-valuemin={0}
      aria-valuemax={1}
      aria-valuenow={Math.round(props.level() * 100) / 100}
    >
      <div class="meter-fill" />
      <div class="meter-cover" style={cover()} />
      <div class="meter-zero" aria-hidden="true" />
    </div>
  );
}

/**
 * The mixer channel of a device, on the device's own panel next to its sound controls: meter,
 * level, pan, the filter (not on a phone, where it is on the mixer page), the two effect sends,
 * the beat duck, and the distortion, mute and solo switches.
 */
export function MixGroup(props: { device: DeviceId }) {
  const { state } = useStore();
  const d = props.device;
  return (
    <div class="ctl-group mix" role="group" aria-label={`${TRACK_LABELS[d]} mixer channel`} data-settings={`${d}.channel`}>
      <Meter level={() => state.meters.devices[d]} label={`${TRACK_LABELS[d]} output level`} />
      <Knob id={`${d}.level`} />
      <Knob id={`${d}.pan`} size="sm" />
      <Knob id={`${d}.filter`} size="sm" />
      <Knob id={`${d}.delaySend`} size="sm" label="Delay" />
      <Knob id={`${d}.reverbSend`} size="sm" label="Reverb" />
      <Knob id={`${d}.duck`} size="sm" />
      <div class="mix-switches">
        <ParamToggle id={`${d}.dist`} title="Send this channel through the distortion" queue />
        <ParamToggle id={`${d}.mute`} title="Mute this channel" queue exclusive />
        <ParamToggle id={`${d}.solo`} title="Solo this channel: silence every channel that is not soloed" queue exclusive />
      </div>
    </div>
  );
}
