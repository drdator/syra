import { nativeHost } from '../engine/native';
import { chordMode as chordModeOf } from '../model/chords';
import { duckDepthFor, duckReleaseBeatsFor, filterHzFor, filterPositionFor, rt60For, slideTauFor } from '../model/curves';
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
    // Shown in real units: how long the tail takes to fade by 60 dB.
    const seconds = rt60For(value);
    return `${seconds < 9.95 ? seconds.toFixed(1) : Math.round(seconds)} s`;
  }
  if (id === 'bass1.slide' || id === 'bass2.slide') {
    // Shown as the time a slide takes to cover 95 % of the way (three time constants).
    return `${Math.round(3000 * slideTauFor(value))} ms`;
  }
  if (id.endsWith('.duck')) {
    // Shown as how far the channel dips on the beat.
    if (!(value > 0)) return 'Off';
    const db = -20 * Math.log10(1 - duckDepthFor(value));
    return db > 59.5 ? '−∞ dB' : `−${Math.max(1, Math.round(db))} dB`;
  }
  if (id.endsWith('.filter')) {
    // A channel's filter, shown as which one and where it cuts: off around the centre, a
    // low-pass to the left of it and a high-pass to the right.
    const p = filterPositionFor(value);
    if (p === 0) return 'Off';
    const hz = filterHzFor(p);
    return `${p < 0 ? 'LP' : 'HP'} ${hz < 999.5 ? `${Math.round(hz)} Hz` : `${(hz / 1000).toFixed(hz < 9950 ? 1 : 0)} kHz`}`;
  }
  if (id.startsWith('sampler.p')) {
    // The knobs of a pad, in what they do to its sample.
    if (id.endsWith('.tune')) {
      // An octave down to an octave up.
      const st = Math.round((value - 0.5) * 240) / 10;
      return st === 0 ? '0 st' : `${st > 0 ? '+' : '−'}${Math.abs(st)} st`;
    }
    if (id.endsWith('.start')) return `${Math.round(value * 95)}%`;
    if (id.endsWith('.decay')) {
      // The time the sample takes to fade by 60 dB; all the way up it is not faded.
      if (value >= 1) return 'Full';
      const seconds = 0.01 * Math.pow(400, value);
      return seconds < 0.9995 ? `${Math.round(seconds * 1000)} ms` : `${seconds.toFixed(1)} s`;
    }
  }
  if (id === 'duck.release') {
    // Shown as a part of the beat.
    const b = duckReleaseBeatsFor(value);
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
  sampler: 'Sampler',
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
  p1: 'Pad 1', p2: 'Pad 2', p3: 'Pad 3', p4: 'Pad 4', p5: 'Pad 5', p6: 'Pad 6', p7: 'Pad 7', p8: 'Pad 8',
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
