/**
 * Measurement table for review. Runs as a normal (assertion-light) test; prints only when
 * BASS_REPORT=1 is set:   BASS_REPORT=1 npx vitest run src/dsp/bass/report
 */
import { expect, it } from 'vitest';
import { BassVoice, resoToFeedback } from './BassVoice';
import { DiodeLadder, LADDER_K_OSC } from './DiodeLadder';
import { BUSY, centroid, patternEvents, peak, powerSpectrum, render, rms, setParams, type Step } from './testing';

const FS = 48000;
const show = typeof process !== 'undefined' && process.env.BASS_REPORT === '1';
const lines: string[] = [];
const log = (s: string) => lines.push(s);

function ladderGain(fs: number, fr: number, k: number, f: number): number {
  const d = new DiodeLadder(fs, 40);
  d.setCutoff(fr);
  d.k = k;
  const amp = 1e-4;
  const n = Math.round(fs * 0.5);
  let re = 0;
  let im = 0;
  for (let i = 0; i < n; i++) {
    const w = (2 * Math.PI * f * i) / fs;
    const y = d.process(amp * Math.sin(w));
    if (i >= n / 2) {
      re += y * Math.cos(w);
      im += y * Math.sin(w);
    }
  }
  return (2 * Math.hypot(re, im)) / (n / 2) / amp;
}

function voice(params: Record<string, number> = {}): BassVoice {
  const v = new BassVoice(FS);
  setParams(v, params);
  v.reset();
  return v;
}

it('measurement report', () => {
  // ---- levels
  log('LEVELS (note 36, gate 62.5 ms)                peak    RMS(first 60 ms)');
  for (const [label, params, accent] of [
    ['default, plain', {}, false],
    ['default, accented', {}, true],
    ['accent knob 1, accented', { accent: 1 }, true],
    ['reso 0, plain', { reso: 0 }, false],
    ['reso 1, plain', { reso: 1 }, false],
    ['square, plain', { wave: 1 }, false],
  ] as const) {
    const out = render(voice(params), FS / 2, [
      { at: 0, type: 'on', note: 36, accent },
      { at: FS / 16, type: 'off' },
    ]);
    log(`  ${label.padEnd(42)} ${peak(out).toFixed(3)}   ${rms(out, 0, FS * 0.06).toFixed(3)}`);
  }

  // ---- centroid vs cutoff
  log('CENTROID vs CUTOFF (envmod 0, reso 0.6, sustained note 36)');
  for (const cutoff of [0, 0.25, 0.5, 0.75, 1]) {
    const out = render(voice({ cutoff, envmod: 0 }), 16384, [{ at: 0, type: 'on', note: 36 }]);
    log(`  cutoff ${cutoff.toFixed(2)}  peak freq ${(300 * Math.pow(8, cutoff)).toFixed(0).padStart(5)} Hz  centroid ${centroid(out, FS, 4096, 8192).toFixed(0)} Hz`);
  }
  log('CENTROID vs ENV MOD (first 43 ms of note, defaults)');
  for (const envmod of [0, 0.25, 0.5, 0.75, 1]) {
    const out = render(voice({ envmod }), 4096, [{ at: 0, type: 'on', note: 36 }]);
    log(`  envmod ${envmod.toFixed(2)}  centroid ${centroid(out, FS, 64, 2048).toFixed(0)} Hz`);
  }

  // ---- resonance gain vs reso (voice level, band around the peak relative to reso 0)
  log('RESONANCE vs RESO (cutoff 0.5 -> 849 Hz, envmod 0; band +-10% around peak, rel. reso 0; LF band 40-140 Hz)');
  const fr = 300 * Math.pow(8, 0.5);
  const band = (x: Float32Array, lo: number, hi: number) => {
    const p = powerSpectrum(x, 8000, 8192);
    let s = 0;
    for (let k = Math.round((lo * 8192) / FS); k <= Math.round((hi * 8192) / FS); k++) s += p[k];
    return s;
  };
  const sus = (reso: number) => render(voice({ reso, envmod: 0, cutoff: 0.5 }), 16384, [{ at: 0, type: 'on', note: 36 }]);
  const ref = sus(0);
  for (const reso of [0, 0.2, 0.4, 0.6, 0.8, 1]) {
    const x = sus(reso);
    const pk = 10 * Math.log10(band(x, fr / 1.1, fr * 1.1) / band(ref, fr / 1.1, fr * 1.1));
    const lo = 10 * Math.log10(band(x, 40, 140) / band(ref, 40, 140));
    log(`  reso ${reso.toFixed(1)}  peak band ${pk.toFixed(1).padStart(5)} dB   LF ${lo.toFixed(1).padStart(5)} dB`);
  }

  // ---- bare ladder small-signal resonance gain vs reso knob
  log('LADDER PEAK GAIN vs RESO (bare filter, small signal, gain at the set frequency rel. to reso 0)');
  for (const f of [300, 1000, 4000]) {
    const cells: string[] = [];
    for (const reso of [0, 0.2, 0.4, 0.6, 0.8, 1]) {
      const g = ladderGain(96000, f, resoToFeedback(reso), f) / ladderGain(96000, f, 0, f);
      cells.push(`${reso.toFixed(1)}: ${(20 * Math.log10(g)).toFixed(1).padStart(5)}`);
    }
    log(`  ${String(f).padStart(4)} Hz  ` + cells.join('  ') + ' dB');
  }
  log(`  (k at reso 1 = ${resoToFeedback(1).toFixed(2)}, oscillation at ${LADDER_K_OSC} without the feedback HP)`);

  // ---- slide
  {
    const v = voice();
    const tie = FS / 5;
    const out = new Float32Array(FS);
    v.noteOn(36, false, false);
    v.process(out, 0, tie);
    v.noteOn(48, false, true);
    let t63 = 0;
    let t95 = 0;
    for (let i = tie; i < out.length; i++) {
      v.process(out, i, i + 1);
      const p = v.currentPitch;
      if (!t63 && p >= 36 + 0.632 * 12) t63 = i - tie;
      if (!t95 && p >= 36 + 0.95 * 12) t95 = i - tie;
    }
    log(`SLIDE 36->48: 63% after ${((t63 * 1000) / FS).toFixed(1)} ms, 95% after ${((t95 * 1000) / FS).toFixed(1)} ms`);
  }

  // ---- decay times
  log('FILTER ENV DECAY (time from peak to 5%)');
  for (const [decay, accent] of [
    [0, false],
    [0.4, false],
    [0.5, false],
    [1, false],
    [1, true],
  ] as const) {
    const v = voice({ decay });
    v.noteOn(36, accent, false);
    const buf = new Float32Array(1);
    let n = 0;
    let top = -1;
    while (n < FS * 3) {
      v.process(buf, 0, 1);
      n++;
      if (top < 0 && v.filterEnvelope >= 1) top = n;
      if (top >= 0 && v.filterEnvelope <= 0.05) break;
    }
    log(`  decay ${decay.toFixed(1)}${accent ? ' accented' : '         '}  ${((n - top) / FS).toFixed(3)} s`);
  }

  // ---- accent run
  {
    const steps: Step[] = Array.from({ length: 4 }, () => ({ note: 36, accent: true }));
    const stepLen = Math.round((60 / 125 / 4) * FS);
    const out = render(voice({ reso: 0.8 }), stepLen * 4, patternEvents(steps, FS, 125));
    const c = [0, 1, 2, 3].map((n) => centroid(out, FS, n * stepLen, 2048).toFixed(0));
    log(`ACCENT RUN (4 accents, 125 bpm, reso 0.8): centroid per note ${c.join(' / ')} Hz`);
  }

  // ---- release
  {
    const off = FS / 10;
    const out = render(voice({ reso: 1, envmod: 1 }), FS / 2, [
      { at: 0, type: 'on', note: 36, accent: true },
      { at: off, type: 'off' },
    ]);
    let last = off;
    for (let i = off; i < out.length; i++) if (Math.abs(out[i]) >= 1e-4) last = i;
    log(`RELEASE: below 1e-4 ${(((last - off) * 1000) / FS).toFixed(1)} ms after gate off`);
  }

  // ---- sample rates
  log('SAMPLE RATES (1 bar busy pattern at 120 bpm)');
  for (const fs of [44100, 48000, 88200, 96000]) {
    const v = new BassVoice(fs);
    const out = render(v, fs * 2, patternEvents(BUSY, fs, 120));
    const n = fs > 60000 ? 8192 : 4096;
    let c = 0;
    for (let w = 0; w < 8; w++) c += centroid(out, fs, Math.round(w * 0.2 * fs), n);
    log(`  ${fs}  peak ${peak(out).toFixed(3)}  RMS ${rms(out).toFixed(4)}  centroid ${(c / 8).toFixed(0)} Hz`);
  }

  // ---- performance
  {
    const seconds = 30;
    const v = new BassVoice(FS);
    setParams(v, { reso: 0.8, envmod: 0.7 });
    const steps: Step[] = [];
    for (let b = 0; b < 20; b++) steps.push(...BUSY);
    const ev = patternEvents(steps, FS, 130);
    render(v, FS * 2, ev);
    v.reset();
    const t0 = performance.now();
    render(v, FS * seconds, ev, 128);
    const el = (performance.now() - t0) / 1000;
    log(`PERFORMANCE: ${seconds} s of busy pattern at 48 kHz in ${(el * 1000).toFixed(0)} ms = ${(seconds / el).toFixed(0)}x real time`);
  }

  if (show) console.log('\n' + lines.join('\n'));
  expect(lines.length).toBeGreaterThan(10);
});
