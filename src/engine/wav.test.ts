import { describe, expect, it } from 'vitest';
import { createEmptySong } from '../model/factory';
import { KIT_A_VOICES } from '../model/ids';
import type { Song } from '../model/types';
import { bass, chord, drum, pcf, song } from './test/songs';
import { LiveCore, peakOf, render, wasm } from './test/wasm';
import { renderSongToFloat, renderWav } from './wasm/render';
import { encodeWav16 } from './wav';

/** A busy song: all tracks, slides, accents, effects on, automation, loop region. */
function busySong(): Song {
  const s = song(138);
  s.shuffle = 0.25;
  for (let p = 0; p < 2; p++) {
    drum(s, 'drumA', p, 0, [0, 4, 8, 12], 2);
    drum(s, 'drumA', p, 1, [4, 12]);
    drum(s, 'drumA', p, KIT_A_VOICES.length - 1, [...Array(16).keys()]);
    drum(s, 'drumB', p, 6, [4, 12], 2);
    drum(s, 'drumB', p, 9, [2, 6, 10, 14]);
    bass(s, 'bass1', p, { 0: { accent: true }, 1: { slide: true, note: 3 }, 2: { note: 7 }, 5: { oct: 1, accent: true }, 7: { slide: true }, 8: { note: 10 }, 12: {}, 14: { slide: true, oct: -1 }, 15: {} });
    bass(s, 'bass2', p, { 0: { oct: -1 }, 3: { slide: true }, 4: { note: 5 }, 8: { accent: true } }, 12);
    pcf(s, p, [0, 3, 6, 10]);
    chord(s, p, { 0: { note: 9, chord: 3, accent: true }, 3: { note: 9, chord: 3 }, 6: { note: 5, chord: 2, tie: true }, 7: { note: 5, chord: 2, tie: true }, 8: { note: 7, chord: 4 }, 11: { note: 12, oct: 1, chord: 7, accent: true } }, 12);
  }
  Object.assign(s.params, {
    'bass1.dist': 1,
    'drumA.dist': 1,
    'bass1.delaySend': 0.6,
    'chord.level': 1,
    'chord.fm': 0.8,
    'chord.reverbSend': 0.5,
    'drumB.delaySend': 0.4,
    'delay.feedback': 0.85,
    'pcf.target': 2,
    'comp.target': 1,
    'master.level': 1,
    'bass1.level': 1,
    'bass2.level': 1,
    'drumA.level': 1,
    'drumB.level': 1,
  });
  s.arrangement.length = 6;
  for (const t of ['bass1', 'bass2', 'drumA', 'drumB', 'pcf', 'chord'] as const) s.arrangement.tracks[t] = [0, 1, 0, -1, 1, 0];
  s.automation = [
    { t: 0, p: 'bass1.cutoff', v: 0.2 },
    { t: 0, p: 'comp.target', v: 1 },
    { t: 30.5, p: 'bass1.cutoff', v: 0.9 },
    { t: 40, p: 'comp.target', v: 3 },
    { t: 70, p: 'bass1.cutoff', v: 0.4 },
  ];
  return s;
}

const sameBytes = (a: ArrayBufferLike, b: ArrayBufferLike) => Buffer.from(a).equals(Buffer.from(b));

describe('WAV rendering', () => {
  it('writes a correct 16-bit stereo header and the expected length', async () => {
    const s = createEmptySong();
    s.tempo = 120;
    const blob = await renderWav(s, { mode: 'pattern', bars: 2, tailSeconds: 0.5, sampleRate: 48000 }, wasm);
    const buf = new DataView(await blob.arrayBuffer());
    const str = (o: number) => String.fromCharCode(...new Uint8Array(buf.buffer, o, 4));
    const frames = 2 * 16 * 6000 + 24000;
    expect(blob.type).toBe('audio/wav');
    expect(buf.byteLength).toBe(44 + frames * 4);
    expect(str(0)).toBe('RIFF');
    expect(buf.getUint32(4, true)).toBe(36 + frames * 4);
    expect(str(8)).toBe('WAVE');
    expect(str(12)).toBe('fmt ');
    expect(buf.getUint32(16, true)).toBe(16);
    expect(buf.getUint16(20, true)).toBe(1);
    expect(buf.getUint16(22, true)).toBe(2);
    expect(buf.getUint32(24, true)).toBe(48000);
    expect(buf.getUint32(28, true)).toBe(48000 * 4);
    expect(buf.getUint16(32, true)).toBe(4);
    expect(buf.getUint16(34, true)).toBe(16);
    expect(str(36)).toBe('data');
    expect(buf.getUint32(40, true)).toBe(frames * 4);
  });

  it('song mode renders the whole arrangement once (loop ignored) plus the tail', async () => {
    const s = createEmptySong();
    s.tempo = 125; // 5292 frames per step at 44.1 kHz
    s.arrangement.loop = { enabled: true, start: 0, end: 2 };
    const out = await render(s, { mode: 'song', tailSeconds: 1 });
    expect(out.sampleRate).toBe(44100);
    expect(out.left.length).toBe(16 * 16 * 5292 + 44100);
    // With a tempo track the song lasts as long as its steps at their tempos.
    s.tempoMap = [{ t: 0, bpm: 125 }, { t: 128, bpm: 125 }, { t: 128, bpm: 250 }];
    expect((await render(s, { mode: 'song', tailSeconds: 1 })).left.length).toBe(8 * 16 * 5292 + 8 * 16 * 2646 + 44100);
  });

  it('pattern mode renders the bars asked for (4 if none), at the rate asked for (within what the engine takes)', async () => {
    const s = createEmptySong();
    s.tempo = 120;
    expect((await render(s, { mode: 'pattern', tailSeconds: 0, sampleRate: 48000 })).left.length).toBe(4 * 16 * 6000);
    expect((await render(s, { mode: 'pattern', bars: 1, tailSeconds: 0, sampleRate: 48000 })).left.length).toBe(16 * 6000);
    expect((await render(s, { mode: 'pattern', bars: 1, tailSeconds: 0, sampleRate: 1 })).sampleRate).toBe(8000);
    expect((await render(s, { mode: 'pattern', bars: 1, tailSeconds: 0, sampleRate: 1e9 })).sampleRate).toBe(192000);
    expect((await render(s, { mode: 'pattern', bars: 1, tailSeconds: 0, sampleRate: NaN })).sampleRate).toBe(44100);
  });

  it('is deterministic: two renders are byte-identical, and in slices it is the same as in one go', async () => {
    const s = busySong();
    const opts = { mode: 'song' as const, tailSeconds: 0.5 };
    const a = await (await renderWav(s, opts, wasm)).arrayBuffer();
    const b = await (await renderWav(s, opts, wasm)).arrayBuffer();
    expect(sameBytes(a, b)).toBe(true);
    const whole = await renderSongToFloat(wasm, s, opts, 0);
    const sliced = await renderSongToFloat(wasm, s, opts, 1);
    expect(sameBytes(whole.left.buffer, sliced.left.buffer)).toBe(true);
    expect(sameBytes(whole.right.buffer, sliced.right.buffer)).toBe(true);
  });

  it('dither is deterministic TPDF of at most 1 LSB', () => {
    const left = new Float32Array(1000).fill(0.25);
    const right = new Float32Array(1000).fill(-1.5);
    const w1 = new Uint8Array(encodeWav16({ sampleRate: 44100, left, right }));
    const w2 = new Uint8Array(encodeWav16({ sampleRate: 44100, left, right }));
    expect(Buffer.from(w1).equals(Buffer.from(w2))).toBe(true);
    const pcm = new Int16Array(w1.buffer, 44);
    for (let i = 0; i < 1000; i++) {
      expect(Math.abs(pcm[2 * i] - 0.25 * 32767)).toBeLessThanOrEqual(1.5);
      expect(pcm[2 * i + 1]).toBeLessThanOrEqual(-32767); // clipped
    }
    // Not the same every sample: it is dither.
    expect(new Set(Array.from({ length: 1000 }, (_, i) => pcm[2 * i])).size).toBeGreaterThan(1);
  });

  it('reports progress monotonically from 0 to 1 and yields to the event loop', async () => {
    const seen: number[] = [];
    let ticks = 0;
    const timer = setInterval(() => ticks++, 0);
    await renderWav(busySong(), { mode: 'pattern', bars: 8, onProgress: (f) => seen.push(f) }, wasm);
    clearInterval(timer);
    expect(seen[0]).toBe(0);
    expect(seen.at(-1)).toBe(1);
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]);
    expect(seen.length).toBeGreaterThan(2);
    expect(ticks).toBeGreaterThan(0);
  });

  it('pattern mode stops at the end of the bars: a bass note held to the last step is let go there', async () => {
    const s = song(120);
    const held: Record<number, { slide: boolean }> = {};
    for (let i = 0; i < 16; i++) held[i] = { slide: true };
    bass(s, 'bass1', 0, held);
    const out = await render(s, { mode: 'pattern', bars: 1, tailSeconds: 1, sampleRate: 48000 });
    const end = 16 * 6000;
    expect(peakOf(out.left, end - 6000, end)).toBeGreaterThan(0.05);
    // Released at the end of the bar, the voice has faded a tenth of a second on, and stays silent.
    expect(peakOf(out.left, end + 4800)).toBeLessThan(1e-3);
  });
});

describe('a busy song', () => {
  it('renders without NaN/Inf and within the limiter ceiling', async () => {
    const out = await render(busySong(), { mode: 'song', tailSeconds: 1, sampleRate: 48000 });
    const peak = Math.max(peakOf(out.left), peakOf(out.right));
    expect(out.left.every(Number.isFinite) && out.right.every(Number.isFinite)).toBe(true);
    expect(peak).toBeGreaterThan(0.5);
    expect(peak).toBeLessThanOrEqual(1);
  });

  it('comes out the same in calls of 128, 1000 and 37 frames', () => {
    const s = busySong();
    const outs: Float32Array[] = [];
    for (const chunk of [128, 1000, 37]) {
      const core = new LiveCore(48000).start(s, 'song');
      const N = 96000;
      const both = new Float32Array(2 * N);
      for (let d = 0; d < N; d += chunk) {
        const n = Math.min(chunk, N - d);
        core.process(both.subarray(d, d + n), both.subarray(N + d, N + d + n));
      }
      core.dispose();
      outs.push(both);
    }
    expect(peakOf(outs[0])).toBeGreaterThan(0.5);
    expect(sameBytes(outs[1].buffer, outs[0].buffer)).toBe(true);
    expect(sameBytes(outs[2].buffer, outs[0].buffer)).toBe(true);
  });

  it('renders many times faster than it plays', () => {
    const core = new LiveCore(48000);
    const s = busySong();
    s.arrangement.loop = { enabled: true, start: 0, end: 6 };
    core.start(s, 'song');
    const L = new Float32Array(128);
    const R = new Float32Array(128);
    const seconds = 20;
    const blocks = Math.ceil((seconds * 48000) / 128);
    for (let i = 0; i < 2000; i++) core.process(L, R); // warm up
    core.take();
    const t0 = performance.now();
    for (let i = 0; i < blocks; i++) {
      core.process(L, R);
      core.take();
    }
    const ms = performance.now() - t0;
    core.dispose();
    const perBlockUs = (ms * 1000) / blocks;
    const budgetUs = (128 / 48000) * 1e6;
    console.log(
      `[engine] a busy song: ${seconds} s of audio in ${ms.toFixed(0)} ms = ${((seconds * 1000) / ms).toFixed(0)}x realtime, ` +
        `${perBlockUs.toFixed(0)} us per 128-frame block (${((perBlockUs / budgetUs) * 100).toFixed(1)}% of the ${budgetUs.toFixed(0)} us budget)`,
    );
    // A wide margin: the test machine may be busy with the other test files.
    expect(perBlockUs).toBeLessThan(budgetUs / 3);
  });
});

describe('the chord synth in a song', () => {
  async function chordsAlone(edit: (s: Song) => void = () => {}): Promise<{ left: Float32Array; right: Float32Array }> {
    const s = song(120);
    chord(s, 0, { 0: { note: 9, chord: 3, tie: true }, 1: { note: 9, chord: 3, tie: true }, 2: { note: 9, chord: 3 }, 8: { note: 7, chord: 0, accent: true } });
    edit(s);
    return render(s, { mode: 'pattern', bars: 1, tailSeconds: 1, sampleRate: 48000 });
  }

  it('a chord pattern is heard, at a level that leaves the mix room', async () => {
    const out = await chordsAlone();
    const S = 6000;
    expect(out.left.every((x) => Number.isFinite(x))).toBe(true);
    // Sounding from the first step, silent in the rest between the two chords' tails, back on step 8.
    expect(peakOf(out.left, 0, 3 * S)).toBeGreaterThan(0.1);
    expect(peakOf(out.left, 0, 3 * S)).toBeLessThan(0.5);
    expect(peakOf(out.left, 7 * S, 8 * S)).toBeLessThan(peakOf(out.left, 0, 3 * S) * 0.2);
    // The accented chord is the louder one. (Measured as power, since a peak depends on how the notes
    // line up; and it shares no note with the first chord, so all its voices start from silence.)
    const rms = (from: number, to: number) => Math.sqrt(out.left.subarray(from, to).reduce((a, x) => a + x * x, 0) / (to - from));
    expect(rms(8 * S + 600, 8 * S + 3000)).toBeGreaterThan(rms(600, 3000) * 1.25);
    // Centre pan: both sides alike.
    expect(peakOf(out.right)).toBeCloseTo(peakOf(out.left), 6);
  });

  it('mute silences it and the knobs change what comes out', async () => {
    expect(peakOf((await chordsAlone((s) => (s.params['chord.mute'] = 1))).left)).toBe(0);
    const base = await chordsAlone();
    const fm = await chordsAlone((s) => (s.params['chord.fm'] = 1));
    const slow = await chordsAlone((s) => (s.params['chord.attack'] = 1));
    const differs = (a: Float32Array, b: Float32Array) => a.some((x, i) => Math.abs(x - b[i]) > 1e-3);
    expect(differs(base.left, fm.left)).toBe(true);
    // A one second attack has barely begun after a tenth of a second.
    expect(peakOf(slow.left, 0, 4800)).toBeLessThan(peakOf(base.left, 0, 4800) * 0.5);
  });
});

describe('the beat duck in a song', () => {
  const BEAT = 24000; // 120 bpm at 48 kHz

  /** Two bars of one held chord, kept well under the limiter so that what is compared is the duck alone. */
  async function pad(edit: (s: Song) => void = () => {}): Promise<Float32Array> {
    const s = song(120);
    const held: Record<number, { note: number; chord: number; tie: boolean }> = {};
    for (let i = 0; i < 16; i++) held[i] = { note: 9, chord: 3, tie: true };
    chord(s, 0, held);
    s.params['master.level'] = 0.35;
    edit(s);
    return (await render(s, { mode: 'pattern', bars: 2, tailSeconds: 0, sampleRate: 48000 })).left;
  }
  const rms = (x: Float32Array, from: number, to: number) => Math.sqrt(x.subarray(from, to).reduce((a, v) => a + v * v, 0) / (to - from));

  it('a held chord with Duck up pumps on every beat; with Duck at zero it does not', async () => {
    const plain = await pad();
    const ducked = await pad((s) => (s.params['chord.duck'] = 0.75));
    expect(ducked.every((x) => Number.isFinite(x))).toBe(true);
    expect(rms(plain, 4 * BEAT, 8 * BEAT)).toBeGreaterThan(0.01);
    /** The ducked chord's level relative to the same stretch of the plain one, `from`..`to` beats into each beat of bar two. */
    const left = (from: number, to: number) =>
      [4, 5, 6, 7].map((b) => rms(ducked, (b + from) * BEAT, (b + to) * BEAT) / rms(plain, (b + from) * BEAT, (b + to) * BEAT));
    // -24 dB on the beat, half-way back a little after the sixteenth, almost free on the off-beat.
    for (const r of left(0.02, 0.08)) {
      expect(r).toBeGreaterThan(0.06);
      expect(r).toBeLessThan(0.09);
    }
    for (const r of left(0.3, 0.4)) {
      expect(r).toBeGreaterThan(0.35);
      expect(r).toBeLessThan(0.7);
    }
    for (const r of left(0.5, 0.55)) expect(r).toBeGreaterThan(0.8);
    // The last sixteenth of every beat is untouched, and so is everything when the knob is at zero.
    for (const b of [4, 5, 6, 7]) {
      for (let i = b * BEAT + 0.75 * BEAT; i < (b + 1) * BEAT; i += 97) expect(ducked[i]).toBeCloseTo(plain[i], 6);
    }
    expect(sameBytes((await pad((s) => (s.params['chord.duck'] = 0))).buffer, plain.buffer)).toBe(true);
  });

  it('ducks only the channel whose knob is up: the kick under the pad plays on', async () => {
    const kick = (s: Song) => drum(s, 'drumA', 0, 0, [0, 4, 8, 12]);
    const alone = await pad((s) => {
      kick(s);
      s.params['chord.mute'] = 1;
    });
    const both = await pad((s) => {
      kick(s);
      s.params['chord.duck'] = 1;
    });
    // While the pad is ducked to silence, what is left is the kick alone. (From 8 ms after the beat:
    // the 5 ms the duck takes to come down, and the limiter's look-ahead on the way out.)
    for (const b of [4, 5, 6, 7]) {
      for (let i = b * BEAT + 400; i < b * BEAT + 640; i += 7) expect(both[i]).toBeCloseTo(alone[i], 3);
    }
    // And the pad is back between the kicks.
    expect(rms(both, 4.8 * BEAT, 4.95 * BEAT)).toBeGreaterThan(rms(alone, 4.8 * BEAT, 4.95 * BEAT) * 1.5);
  });
});
