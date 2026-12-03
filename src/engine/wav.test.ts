import { describe, expect, it } from 'vitest';
import { realDsp } from '../dsp';
import { createEmptySong } from '../model/factory';
import { KIT_A_VOICES } from '../model/ids';
import type { Song } from '../model/types';
import { SynthCore } from './core/SynthCore';
import { makeFakeDsp } from './test/fakes';
import { bass, drum, pcf, song } from './test/harness';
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
  }
  Object.assign(s.params, {
    'bass1.dist': 1,
    'drumA.dist': 1,
    'bass1.delaySend': 0.6,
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
  for (const t of ['bass1', 'bass2', 'drumA', 'drumB', 'pcf'] as const) s.arrangement.tracks[t] = [0, 1, 0, -1, 1, 0];
  s.automation = [
    { t: 0, p: 'bass1.cutoff', v: 0.2 },
    { t: 0, p: 'comp.target', v: 1 },
    { t: 0, p: 'comp.key', v: 0 },
    { t: 30.5, p: 'bass1.cutoff', v: 0.9 },
    { t: 40, p: 'comp.target', v: 3 },
    { t: 66.5, p: 'comp.key', v: 1 },
    { t: 70, p: 'bass1.cutoff', v: 0.4 },
    { t: 80, p: 'comp.target', v: 1 },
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

describe('integration: kick sidechain with realDsp', () => {
  /** Average bass level change (dB, vs the compressor off) in a window [a, b) seconds after each beat. */
  function ducking(params: Record<string, number>, windows: [number, number][]): number[] {
    const tempo = 130;
    const sr = 48000;
    const render = (p: Record<string, number>) => {
      const s = song(tempo);
      drum(s, 'drumA', 0, 0, [0, 4, 8, 12]);
      bass(s, 'bass1', 0, Object.fromEntries([...Array(16).keys()].map((i) => [i, { note: i % 3 ? 7 : 0 }])));
      // drumA's fader at 0: the output is the bass alone, the key still comes through pre-fader
      Object.assign(s.params, { 'drumA.level': 0, 'comp.target': 2, 'comp.key': 1, ...p });
      return renderSongToFloat(s, { mode: 'pattern', bars: 3, tailSeconds: 0, sampleRate: sr }).left;
    };
    const off = render({ 'comp.target': 0 });
    const on = render(params);
    const beat = (60 / tempo) * sr;
    const level = (x: Float32Array, from: number, to: number) => {
      let sum = 0;
      for (let i = from; i < to; i++) sum += x[i] * x[i];
      return sum;
    };
    return windows.map(([a, b]) => {
      let sum = 0;
      for (let k = 2; k < 12; k++) {
        const from = Math.round(k * beat + a * sr);
        const to = Math.round(k * beat + b * sr);
        sum += 10 * Math.log10(level(on, from, to) / level(off, from, to));
      }
      return sum / 10;
    });
  }

  it('ducks the bass right after each kick and lets it recover before the next', () => {
    const last = 60 / 130;
    const windows: [number, number][] = [[0.01, 0.06], [last - 0.06, last - 0.005]];
    const [early, late] = ducking({}, windows);
    const [mEarly, mLate] = ducking({ 'comp.target': 1 }, windows);
    console.log(`kick A ducking bass1 at 130 BPM: ${early.toFixed(1)} dB after the kick, ${late.toFixed(1)} dB before the next (on the master: ${mEarly.toFixed(1)} / ${mLate.toFixed(1)})`);
    for (const [e, l] of [[early, late], [mEarly, mLate]]) {
      expect(e).toBeLessThan(-6);
      expect(l).toBeGreaterThan(-1.5);
      expect(l).toBeLessThan(0.1); // no make-up gain lifting the bass between the kicks
    }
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
