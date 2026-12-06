import { nativeHost } from '../engine/native';
import { chordMode as chordModeOf } from '../model/chords';
import { paramSpec, type ParamId } from '../model/params';

/**
 * What a control is called on the panel. Two controls of the chord synth go by the name of what
 * they do in its mode (`chordMode`: the value of chord.mode): the selector is Ratio or Wave, the
 * brightness knob FM or Cutoff. Inside a component, useParamText (ctx.ts) passes the mode along.
 */
export function paramLabel(id: ParamId, chordMode = 0): string {
  if (id === 'chord.ratio') return chordModeOf(chordMode).select;
  if (id === 'chord.fm') return chordModeOf(chordMode).bright;
  return paramSpec(id).label;
}

/**
 * Human readout for a param value (registry values are normalized; the UI shows 0..100). The
 * chord synth's selector reads as what it chooses in its mode (`chordMode`, see paramLabel).
 */
export function formatParam(id: ParamId, value: number, chordMode = 0): string {
  const spec = paramSpec(id);
  if (id === 'chord.ratio') return chordModeOf(chordMode).options[Math.round(value)] ?? String(value);
  if (spec.kind === 'select') {
    if (id === 'delay.steps') {
      const n = Math.round(value) + 1;
      return `${n} step${n === 1 ? '' : 's'}`;
    }
    return spec.options?.[Math.round(value)] ?? String(value);
  }
  if (spec.kind === 'switch') return value >= 0.5 ? 'On' : 'Off';
  if (id === 'reverb.decay') {
    // The one knob shown in real units: how long the tail takes to fade by 60 dB. Same curve as
    // the reverb itself (rt60For in dsp/fx/Reverb.ts); format.test.ts holds the two together.
    const seconds = 0.3 * Math.pow(10 / 0.3, clamp(value, 0, 1));
    return `${seconds < 9.95 ? seconds.toFixed(1) : Math.round(seconds)} s`;
  }
  if (id === 'bass1.slide' || id === 'bass2.slide') {
    // Shown as the time a slide takes to cover 95 % of the way (three time constants). Same
    // curve as the synth (slideTauFor in dsp/bass/BassVoice.ts); format.test.ts holds them together.
    return `${Math.round(3 * 30 * Math.pow(6, 2 * clamp(value, 0, 1) - 1))} ms`;
  }
  if (id.endsWith('.duck')) {
    // Shown as how far the channel dips on the beat. Same curve as the engine (duckDepthFor in
    // engine/core/Ducker.ts: the gain on the beat is (1 - knob)^2); format.test.ts holds them together.
    const v = clamp(value, 0, 1);
    if (v <= 0) return 'Off';
    const db = -40 * Math.log10(1 - v);
    return db > 59.5 ? '−∞ dB' : `−${Math.max(1, Math.round(db))} dB`;
  }
  if (id.endsWith('.filter')) {
    // A channel's filter, shown as which one and where it cuts. Same curve as the engine
    // (filterPositionFor and filterHzFor in engine/core/ChannelFilter.ts: off within 0.02 of the
    // centre, then a low-pass from 20 kHz down to 100 Hz to the left and a high-pass from 20 Hz up
    // to 8 kHz to the right); format.test.ts holds them together.
    const d = clamp(value, 0, 1) - 0.5;
    const a = Math.min(1, (Math.abs(d) - 0.02) / 0.48);
    if (!(a > 1e-9)) return 'Off';
    const hz = d < 0 ? 20000 * Math.pow(0.005, a) : 20 * Math.pow(400, a);
    return `${d < 0 ? 'LP' : 'HP'} ${hz < 999.5 ? `${Math.round(hz)} Hz` : `${(hz / 1000).toFixed(hz < 9950 ? 1 : 0)} kHz`}`;
  }
  if (id === 'duck.release') {
    // Shown as a part of the beat. Same curve as the engine (duckReleaseBeatsFor in
    // engine/core/Ducker.ts: 0.1, 0.7 and 2 beats at the ends and the centre); format.test.ts holds them together.
    const v = clamp(value, 0, 1);
    const b = v < 0.5 ? 0.7 * Math.pow(0.1 / 0.7, 1 - 2 * v) : 0.7 * Math.pow(2 / 0.7, 2 * v - 1);
    return b < 0.995 ? `${b.toFixed(2)} beat` : `${b.toFixed(1)} beats`;
  }
  if (id === 'duck.shape') {
    // Soft (eases back from the moment it is down) .. Smooth .. Hard (stays down, then snaps back).
    const c = Math.round((value - 0.5) * 200);
    return c === 0 ? 'Smooth' : c < 0 ? `Soft ${-c}` : `Hard ${c}`;
  }
  if (spec.bipolar) {
    const c = Math.round((value - 0.5) * 100);
    if (id.endsWith('.pan')) return c === 0 ? 'Center' : c < 0 ? `L ${-c}` : `R ${c}`;
    return c === 0 ? '0' : c > 0 ? `+${c}` : `−${-c}`;
  }
  return String(Math.round(value * 100));
}

const PREFIX: Record<string, string> = {
  bass1: 'Bass 1',
  bass2: 'Bass 2',
  drumA: 'Drum A',
  drumB: 'Drum B',
  chord: 'Chords',
  delay: 'Delay',
  reverb: 'Reverb',
  dist: 'Distortion',
  comp: 'Compressor',
  duck: 'Ducker',
  pcf: 'Filter',
  master: 'Master',
};

const VOICE_NAMES: Record<string, string> = {
  bd: 'Bass Drum', sd: 'Snare', lt: 'Low Tom', mt: 'Mid Tom', ht: 'High Tom', rs: 'Rim Shot',
  cp: 'Clap', cb: 'Cowbell', cy: 'Cymbal', cr: 'Crash', rd: 'Ride', oh: 'Open Hat', ch: 'Closed Hat',
};

/** Full accessible name of a param, e.g. "Drum A Snare Tone". For `chordMode` see paramLabel. */
export function paramName(id: ParamId, chordMode = 0): string {
  const parts = id.split('.');
  const out = [PREFIX[parts[0]] ?? parts[0]];
  if (parts.length === 3) out.push(VOICE_NAMES[parts[1]] ?? parts[1]);
  out.push(id.endsWith('.delaySend') ? 'Delay send' : id.endsWith('.reverbSend') ? 'Reverb send' : paramLabel(id, chordMode));
  return out.join(' ');
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** True when the keyboard event comes from a text field (shortcuts must not fire there). */
export function isTyping(e: Event): boolean {
  const t = e.target as HTMLElement | null;
  if (!t || !t.tagName) return false;
  if (t.isContentEditable) return true;
  if (t.tagName === 'TEXTAREA') return true;
  if (t.tagName === 'INPUT') {
    const type = (t as HTMLInputElement).type;
    return type !== 'checkbox' && type !== 'radio' && type !== 'button';
  }
  return false;
}

/** Start a browser download of `blob`. */
function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** Bytes per piece of a file handed to the iOS app (a multiple of 3: whole base64 groups). */
const PIECE = 3 * 128 * 1024;

function base64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/**
 * Give the user a file: a download in a browser; in the iOS app, where a web view cannot
 * download, the system's share sheet (Save to Files, AirDrop, ...).
 */
export async function saveFile(blob: Blob, filename: string): Promise<void> {
  const host = nativeHost();
  if (!host) {
    download(blob, filename);
    return;
  }
  // In pieces: a WAV in one message would be tens of megabytes of text.
  const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  host.syraHost.postMessage({ op: 'file', id, name: filename, type: blob.type });
  for (let off = 0; off < bytes.length; off += PIECE) {
    host.syraHost.postMessage({ op: 'data', id, data: base64(bytes.subarray(off, off + PIECE)) });
  }
  host.syraHost.postMessage({ op: 'share', id });
}

/** Put text on the clipboard. Rejects if that is not allowed. */
export async function copyText(text: string): Promise<void> {
  const host = nativeHost();
  if (host) host.syraHost.postMessage({ op: 'copy', text });
  else await navigator.clipboard.writeText(text);
}

export function safeFileName(name: string): string {
  const s = name.trim().replace(/[^\w\- ]+/g, '').replace(/\s+/g, '-');
  return s || 'untitled';
}
