import { paramSpec, type ParamId } from '../model/params';

/** Human readout for a param value (registry values are normalized; the UI shows 0..100). */
export function formatParam(id: ParamId, value: number): string {
  const spec = paramSpec(id);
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
  pcf: 'Filter',
  master: 'Master',
};

const VOICE_NAMES: Record<string, string> = {
  bd: 'Bass Drum', sd: 'Snare', lt: 'Low Tom', mt: 'Mid Tom', ht: 'High Tom', rs: 'Rim Shot',
  cp: 'Clap', cb: 'Cowbell', cy: 'Cymbal', cr: 'Crash', rd: 'Ride', oh: 'Open Hat', ch: 'Closed Hat',
};

/** Full accessible name of a param, e.g. "Drum A Snare Tone". */
export function paramName(id: ParamId): string {
  const parts = id.split('.');
  const spec = paramSpec(id);
  const out = [PREFIX[parts[0]] ?? parts[0]];
  if (parts.length === 3) out.push(VOICE_NAMES[parts[1]] ?? parts[1]);
  out.push(id.endsWith('.delaySend') ? 'Delay send' : id.endsWith('.reverbSend') ? 'Reverb send' : spec.label);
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

export function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function safeFileName(name: string): string {
  const s = name.trim().replace(/[^\w\- ]+/g, '').replace(/\s+/g, '-');
  return s || 'untitled';
}
