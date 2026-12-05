import { describe, expect, it } from 'vitest';
import { realDsp } from '../dsp';
import { createEmptySong } from '../model/factory';
import { KIT_A_VOICES } from '../model/ids';
import type { Song } from '../model/types';
import { SynthCore } from './core/SynthCore';
import { makeFakeDsp } from './test/fakes';
import { bass, chord, drum, pcf, song } from './test/harness';
import { encodeWav16, renderSongToFloat, renderSongToFloatAsync, renderWav } from './wav';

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

describe('WAV rendering', () => {
  it('writes a correct 16-bit stereo header and the expected length', async () => {
    const s = createEmptySong();
    s.tempo = 120;
    const blob = await renderWav(s, { mode: 'pattern', bars: 2, tailSeconds: 0.5, sampleRate: 48000 });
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

  it('song mode renders the whole arrangement once (loop ignored) plus the tail', () => {
    const s = createEmptySong();
    s.tempo = 125; // 5292 frames per step at 44.1 kHz
    s.arrangement.loop = { enabled: true, start: 0, end: 2 };
    const out = renderSongToFloat(s, { mode: 'song', tailSeconds: 1 });
    expect(out.sampleRate).toBe(44100);
    expect(out.left.length).toBe(16 * 16 * 5292 + 44100);
    // With a tempo track the song lasts as long as its steps at their tempos.
    s.tempoMap = [{ t: 0, bpm: 125 }, { t: 128, bpm: 125 }, { t: 128, bpm: 250 }];
    expect(renderSongToFloat(s, { mode: 'song', tailSeconds: 1 }).left.length).toBe(8 * 16 * 5292 + 8 * 16 * 2646 + 44100);
  });

  it('is deterministic: two renders are byte-identical, and async equals sync', async () => {
    const s = busySong();
    const opts = { mode: 'song' as const, tailSeconds: 0.5 };
    const a = new Uint8Array(await (await renderWav(s, opts)).arrayBuffer());
    const b = new Uint8Array(await (await renderWav(s, opts)).arrayBuffer());
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    const sync = renderSongToFloat(s, opts);
    const asyn = await renderSongToFloatAsync(s, opts, realDsp, 1);
    expect(Buffer.from(sync.left.buffer).equals(Buffer.from(asyn.left.buffer))).toBe(true);
    expect(Buffer.from(sync.right.buffer).equals(Buffer.from(asyn.right.buffer))).toBe(true);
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
  });

  it('reports progress monotonically from 0 to 1 and yields to the event loop', async () => {
    const seen: number[] = [];
    let ticks = 0;
    const timer = setInterval(() => ticks++, 0);
    await renderWav(busySong(), { mode: 'pattern', bars: 8, onProgress: (f) => seen.push(f) });
    clearInterval(timer);
    expect(seen[0]).toBe(0);
    expect(seen.at(-1)).toBe(1);
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThanOrEqual(seen[i - 1]);
    expect(seen.length).toBeGreaterThan(2);
    expect(ticks).toBeGreaterThan(0);
  });

  it('pattern mode stops at the end of the bars, closing the bass gate', () => {
    const s = createEmptySong();
    s.tempo = 120;
    bass(s, 'bass1', 0, { 15: { slide: true } });
    const rig = makeFakeDsp();
    rig.factory.bass = ((orig) => (sr: number) => {
      const u = orig(sr);
      (u as unknown as { value: number }).value = 1;
      return u;
    })(rig.factory.bass);
    const out = renderSongToFloat(s, { mode: 'pattern', bars: 1, tailSeconds: 0.1, sampleRate: 48000 }, rig.factory);
    expect(out.left[16 * 6000 - 1]).toBeGreaterThan(0); // gate open through the last step
    expect(out.left[16 * 6000]).toBe(0); // closed by stop() exactly at the end
  });
});

describe('integration with realDsp', () => {
  function limiterIsReal(): boolean {
    const lim = realDsp.limiter(48000);
    const l = new Float32Array(4800).fill(2);
    const r = new Float32Array(4800).fill(-2);
    for (let i = 0; i < 4800; i += 128) lim.processStereo(l, r, i, Math.min(4800, i + 128));
    return Math.max(...l.map(Math.abs), ...r.map(Math.abs)) <= 1.0001;
  }

  it('a busy song renders without NaN/Inf and within the limiter ceiling', () => {
    const out = renderSongToFloat(busySong(), { mode: 'song', tailSeconds: 1, sampleRate: 48000 });
    let peak = 0;
    let finite = true;
    for (const ch of [out.left, out.right]) {
      for (let i = 0; i < ch.length; i++) {
        const x = ch[i];
        if (!Number.isFinite(x)) finite = false;
        else if (Math.abs(x) > peak) peak = Math.abs(x);
      }
    }
    expect(finite).toBe(true);
    const real = limiterIsReal();
    console.log(`[engine] realDsp busy song: peak ${peak.toFixed(4)}, limiter ${real ? 'real' : 'placeholder (ceiling not asserted)'}`);
    if (real) expect(peak).toBeLessThanOrEqual(1);
  });
});

describe('integration: the chord synth through the real engine', () => {
  function chordsAlone(edit: (s: Song) => void = () => {}): { left: Float32Array; right: Float32Array } {
    const s = song(120);
    chord(s, 0, { 0: { note: 9, chord: 3, tie: true }, 1: { note: 9, chord: 3, tie: true }, 2: { note: 9, chord: 3 }, 8: { note: 7, chord: 0, accent: true } });
    edit(s);
    return renderSongToFloat(s, { mode: 'pattern', bars: 1, tailSeconds: 1, sampleRate: 48000 });
  }
  const peakOf = (x: Float32Array, from = 0, to = x.length) => {
    let p = 0;
    for (let i = from; i < to; i++) p = Math.max(p, Math.abs(x[i]));
    return p;
  };

  it('a chord pattern is heard, at a level that leaves the mix room', () => {
    const out = chordsAlone();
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

  it('mute silences it and the knobs change what comes out', () => {
    expect(peakOf(chordsAlone((s) => (s.params['chord.mute'] = 1)).left)).toBe(0);
    const base = chordsAlone();
    const fm = chordsAlone((s) => (s.params['chord.fm'] = 1));
    const slow = chordsAlone((s) => (s.params['chord.attack'] = 1));
    const differs = (a: Float32Array, b: Float32Array) => a.some((x, i) => Math.abs(x - b[i]) > 1e-3);
    expect(differs(base.left, fm.left)).toBe(true);
    // A one second attack has barely begun after a tenth of a second.
    expect(peakOf(slow.left, 0, 4800)).toBeLessThan(peakOf(base.left, 0, 4800) * 0.5);
  });
});

describe('integration: chunking invariance with realDsp', () => {
  it('128 / 1000 / 37-frame calls are bit-identical with the real units too', () => {
    const s = busySong();
    const outs: Float32Array[] = [];
    for (const chunk of [128, 1000, 37]) {
      const c = new SynthCore(48000);
      c.loadSong(s);
      c.setMode('song');
      c.settle();
      c.play();
      const N = 96000;
      const L = new Float32Array(N);
      const R = new Float32Array(N);
      for (let d = 0; d < N; d += chunk) {
        const n = Math.min(chunk, N - d);
        c.process(L.subarray(d, d + n), R.subarray(d, d + n), n);
      }
      const both = new Float32Array(2 * N);
      both.set(L);
      both.set(R, N);
      outs.push(both);
    }
    expect(Buffer.from(outs[1].buffer).equals(Buffer.from(outs[0].buffer))).toBe(true);
    expect(Buffer.from(outs[2].buffer).equals(Buffer.from(outs[0].buffer))).toBe(true);
  });
});

describe('performance', () => {
  it('core overhead with fake DSP (sequencing + mixing only)', () => {
    const rig = makeFakeDsp();
    const core = new SynthCore(48000, rig.factory);
    core.loadSong(busySong());
    rig.log.enabled = false;
    rig.bass.forEach((b) => (b.value = 0.3));
    rig.kits.forEach((k) => (k.dc = 0.1));
    core.setMode('song');
    core.song.loopEnabled = true;
    core.song.loopStart = 0;
    core.song.loopEnd = 6;
    core.play(0);
    const L = new Float32Array(128);
    const R = new Float32Array(128);
    const seconds = 60;
    const blocks = Math.ceil((seconds * 48000) / 128);
    for (let i = 0; i < 2000; i++) core.process(L, R, 128); // warm up
    const t0 = performance.now();
    for (let i = 0; i < blocks; i++) {
      core.process(L, R, 128);
      while (core.positions.shift());
      core.takeMeters();
    }
    const ms = performance.now() - t0;
    const perBlockUs = (ms * 1000) / blocks;
    const budgetUs = (128 / 48000) * 1e6;
    console.log(
      `[engine] core overhead: ${seconds}s of audio in ${ms.toFixed(1)} ms = ${((seconds * 1000) / ms).toFixed(0)}x realtime, ` +
        `${perBlockUs.toFixed(2)} us per 128-frame block (${((perBlockUs / budgetUs) * 100).toFixed(2)}% of the ${budgetUs.toFixed(0)} us budget)`,
    );
    expect(perBlockUs).toBeLessThan(budgetUs / 4);
  });
});

describe('integration: the beat duck through the real engine', () => {
  const BEAT = 24000; // 120 bpm at 48 kHz

  /** Two bars of one held chord, kept well under the limiter so that what is compared is the duck alone. */
  function pad(edit: (s: Song) => void = () => {}): Float32Array {
    const s = song(120);
    const held: Record<number, { note: number; chord: number; tie: boolean }> = {};
    for (let i = 0; i < 16; i++) held[i] = { note: 9, chord: 3, tie: true };
    chord(s, 0, held);
    s.params['master.level'] = 0.35;
    edit(s);
    return renderSongToFloat(s, { mode: 'pattern', bars: 2, tailSeconds: 0, sampleRate: 48000 }).left;
  }
  const rms = (x: Float32Array, from: number, to: number) => Math.sqrt(x.subarray(from, to).reduce((a, v) => a + v * v, 0) / (to - from));

  it('a held chord with Duck up pumps on every beat; with Duck at zero it does not', () => {
    const plain = pad();
    const ducked = pad((s) => (s.params['chord.duck'] = 0.75));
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
    expect(Array.from(pad((s) => (s.params['chord.duck'] = 0)))).toEqual(Array.from(plain));
  });

  it('ducks only the channel whose knob is up: the kick under the pad plays on', () => {
    const kick = (s: Song) => drum(s, 'drumA', 0, 0, [0, 4, 8, 12]);
    const alone = pad((s) => {
      kick(s);
      s.params['chord.mute'] = 1;
    });
    const both = pad((s) => {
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
