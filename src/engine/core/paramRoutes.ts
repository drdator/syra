/**
 * Param routing, derived once from the registry ids (src/model/params.ts) so that applying a
 * param on the audio thread is a table lookup and a switch, with no string work.
 */
import { BASS_SYNTH_PARAMS, CHORD_ID, CHORD_SYNTH_PARAMS, DEVICE_IDS, DRUM_IDS, TRACK_IDS, type BassSynthParam } from '../../model/ids';
import { PARAM_IDS } from '../../model/params';

export const R_NONE = 0;
/** dev = bass index, name = synth param */
export const R_BASS = 1;
/** dev = kit index */
export const R_KIT_ACCENT = 2;
/** dev = kit index, voice, name */
export const R_KIT_VOICE = 3;
/** dev = device index (DEVICE_IDS order) */
export const R_CH_LEVEL = 4;
export const R_CH_PAN = 5;
export const R_CH_SEND = 6;
export const R_CH_DIST = 7;
export const R_CH_MUTE = 8;
/** name = 'amount' | 'shape', sent to every device's distortion */
export const R_DIST = 9;
/** name = 'feedback' | 'pan' | 'level' */
export const R_DELAY = 10;
/** delay.steps / delay.triplet: recompute delay time */
export const R_DELAY_TIME = 11;
/** name = 'ratio' | 'threshold' */
export const R_COMP = 12;
export const R_COMP_TARGET = 13;
/** name = 'mode' | 'freq' | 'q' | 'amount' | 'decay' */
export const R_PCF = 14;
export const R_PCF_TARGET = 15;
export const R_MASTER = 16;
/** dev = device index: post-fader reverb send */
export const R_CH_RSEND = 17;
/** name = 'size' | 'decay' | 'damp' | 'level' */
export const R_REVERB = 18;
/** dev = device index: changes the gain of every channel, not only its own */
export const R_CH_SOLO = 19;
/** name = chord synth param */
export const R_CHORD = 20;
/** dev = device index: how far the channel dips when the duck is set off */
export const R_CH_DUCK = 21;
/** name = 'source' | 'release' | 'shape': the ducker shared by all channels */
export const R_DUCK = 22;
/** dev = bass index: whether the bass follows the chord track */
export const R_BASS_FOLLOW = 23;

export interface ParamRoutes {
  kind: Uint8Array;
  dev: Int8Array;
  name: string[];
  voice: string[];
  /** Index in TRACK_IDS of the track the param belongs to (whose pattern a queued change waits for), -1 = none. */
  track: Int8Array;
  /** Dense indices of a few params the core reads directly. */
  delaySteps: number;
  delayTriplet: number;
}

export function buildParamRoutes(): ParamRoutes {
  const n = PARAM_IDS.length;
  const kind = new Uint8Array(n);
  const dev = new Int8Array(n).fill(-1);
  const name: string[] = new Array<string>(n).fill('');
  const voice: string[] = new Array<string>(n).fill('');
  const track = new Int8Array(n).fill(-1);
  let delaySteps = -1;
  let delayTriplet = -1;

  for (let i = 0; i < n; i++) {
    const id = PARAM_IDS[i];
    const parts = id.split('.');
    const head = parts[0];
    const last = parts[parts.length - 1];
    name[i] = last;
    track[i] = (TRACK_IDS as readonly string[]).indexOf(head);
    const devIdx = (DEVICE_IDS as readonly string[]).indexOf(head);
    if (devIdx >= 0 && parts.length === 2) {
      // Channel params first: every device has level/pan/delaySend/reverbSend/dist/mute/solo/duck.
      switch (last) {
        case 'level': kind[i] = R_CH_LEVEL; dev[i] = devIdx; continue;
        case 'pan': kind[i] = R_CH_PAN; dev[i] = devIdx; continue;
        case 'delaySend': kind[i] = R_CH_SEND; dev[i] = devIdx; continue;
        case 'reverbSend': kind[i] = R_CH_RSEND; dev[i] = devIdx; continue;
        case 'dist': kind[i] = R_CH_DIST; dev[i] = devIdx; continue;
        case 'mute': kind[i] = R_CH_MUTE; dev[i] = devIdx; continue;
        case 'solo': kind[i] = R_CH_SOLO; dev[i] = devIdx; continue;
        case 'duck': kind[i] = R_CH_DUCK; dev[i] = devIdx; continue;
      }
    }
    if ((head === 'bass1' || head === 'bass2') && parts.length === 2) {
      if ((BASS_SYNTH_PARAMS as readonly string[]).includes(last as BassSynthParam)) {
        kind[i] = R_BASS;
        dev[i] = head === 'bass1' ? 0 : 1;
      } else if (last === 'follow') {
        kind[i] = R_BASS_FOLLOW;
        dev[i] = head === 'bass1' ? 0 : 1;
      }
      continue;
    }
    if (head === CHORD_ID) {
      if (parts.length === 2 && (CHORD_SYNTH_PARAMS as readonly string[]).includes(last)) kind[i] = R_CHORD;
      continue;
    }
    const kitIdx = (DRUM_IDS as readonly string[]).indexOf(head);
    if (kitIdx >= 0) {
      dev[i] = kitIdx;
      if (parts.length === 2 && last === 'accent') kind[i] = R_KIT_ACCENT;
      else if (parts.length === 3) {
        kind[i] = R_KIT_VOICE;
        voice[i] = parts[1];
      }
      continue;
    }
    switch (head) {
      case 'dist':
        kind[i] = R_DIST;
        break;
      case 'delay':
        if (last === 'steps' || last === 'triplet') {
          kind[i] = R_DELAY_TIME;
          if (last === 'steps') delaySteps = i;
          else delayTriplet = i;
        } else kind[i] = R_DELAY;
        break;
      case 'reverb':
        kind[i] = R_REVERB;
        break;
      case 'comp':
        kind[i] = last === 'target' ? R_COMP_TARGET : R_COMP;
        break;
      case 'pcf':
        kind[i] = last === 'target' ? R_PCF_TARGET : R_PCF;
        break;
      case 'master':
        kind[i] = R_MASTER;
        break;
      case 'duck':
        kind[i] = R_DUCK;
        break;
    }
  }
  if (delaySteps < 0 || delayTriplet < 0) throw new Error('param registry lacks delay.steps / delay.triplet');
  return { kind, dev, name, voice, track, delaySteps, delayTriplet };
}
