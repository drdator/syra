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

/** One meter bar, vertical unless `horizontal`; updates a single transform. */
export function Meter(props: { level: () => number; label: string; horizontal?: boolean }) {
  const scale = () => `${props.horizontal ? 'scaleX' : 'scaleY'}(${meterFraction(props.level())})`;
  return (
    <div
      class="meter"
      classList={{ 'meter-h': props.horizontal }}
      role="meter"
      aria-label={props.label}
      aria-valuemin={0}
      aria-valuemax={1}
      aria-valuenow={Math.round(props.level() * 100) / 100}
    >
      <div class="meter-fill" classList={{ hot: props.level() >= 1 }} style={{ transform: scale() }} />
      <div class="meter-zero" aria-hidden="true" />
    </div>
  );
}

/**
 * The mixer channel of a device, on the device's own panel next to its sound controls: meter,
 * level, pan, the two effect sends, the channel's distortion (switch, drive, shape, tone) and
 * the mute switch.
 */
export function MixGroup(props: { device: DeviceId }) {
  const { state } = useStore();
  const d = props.device;
  return (
    <div class="ctl-group mix" role="group" aria-label={`${TRACK_LABELS[d]} mixer channel`}>
      <Meter level={() => state.meters.devices[d]} label={`${TRACK_LABELS[d]} output level`} />
      <Knob id={`${d}.level`} />
      <Knob id={`${d}.pan`} size="sm" />
      <Knob id={`${d}.delaySend`} size="sm" label="Delay" />
      <Knob id={`${d}.reverbSend`} size="sm" label="Reverb" />
      <div class="mix-dist" classList={{ off: !(state.live[`${d}.dist`] >= 0.5) }} role="group" aria-label={`${TRACK_LABELS[d]} distortion`}>
        <ParamToggle id={`${d}.dist`} title="Run this channel through its distortion" />
        <Knob id={`${d}.distDrive`} size="sm" />
        <Knob id={`${d}.distShape`} size="sm" />
        <Knob id={`${d}.distTone`} size="sm" />
      </div>
      <ParamToggle id={`${d}.mute`} title="Mute this channel" />
    </div>
  );
}
