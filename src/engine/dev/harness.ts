/**
 * Dev harness for engine-dev.html: drives createEngine() with a test song and shows live
 * position / meter readouts. Not part of the app. Exposes `window.__engineDev` for automation.
 */
import { createEngine, type EnginePosition, type MeterLevels } from '../index';
import { createEmptySong } from '../../model/factory';
import type { Song } from '../../model/types';

function testSong(): Song {
  const s = createEmptySong();
  s.name = 'engine dev';
  s.tempo = 125;
  const a = s.patterns.drumA[0];
  for (const i of [0, 4, 8, 12]) a.rows[0][i] = 2;
  for (const i of [4, 12]) a.rows[1][i] = 1;
  for (let i = 0; i < 16; i += 2) a.rows[10][i] = 1;
  const b = s.patterns.drumB[0];
  for (const i of [2, 6, 10, 14]) b.rows[9][i] = 1;
  const a2 = s.patterns.drumA[1];
  for (let i = 0; i < 16; i++) a2.rows[0][i] = i % 3 === 0 ? 2 : 0;
  const bs = s.patterns.bass1[0];
  const notes = [0, 0, 12, 3, 0, 7, 0, 10, 0, 0, 12, 5, 3, 0, 7, 0];
  notes.forEach((n, i) => {
    bs.steps[i] = { note: n, oct: 0, gate: i % 4 !== 3, accent: i % 5 === 0, slide: i % 6 === 2 };
  });
  s.patterns.pcf[0].steps[0] = true;
  s.patterns.pcf[0].steps[8] = true;
  s.params['bass1.delaySend'] = 0.4;
  s.params['pcf.target'] = 1;
  s.arrangement.length = 4;
  for (const t of ['bass1', 'bass2', 'drumA', 'drumB', 'pcf'] as const) s.arrangement.tracks[t] = [0, 0, 0, 0];
  s.arrangement.tracks.drumA = [0, 1, -1, 0];
  s.automation = [
    { t: 0, p: 'bass1.cutoff', v: 0.2 },
    { t: 32, p: 'bass1.cutoff', v: 0.8 },
  ];
  return s;
}

const engine = createEngine();
const song = testSong();
const $ = (id: string) => document.getElementById(id)!;

interface Stats {
  positions: number;
  lastPos: EnginePosition | null;
  stepTimes: number[];
  meters: number;
  lastMeter: MeterLevels | null;
  errors: string[];
  wavBytes: number;
  wavProgress: number[];
  sampleRate: number;
}
const stats: Stats = {
  positions: 0,
  lastPos: null,
  stepTimes: [],
  meters: 0,
  lastMeter: null,
  errors: [],
  wavBytes: 0,
  wavProgress: [],
  sampleRate: 0,
};
(window as unknown as { __engineDev: unknown }).__engineDev = { engine, song, stats };

const origError = console.error.bind(console);
console.error = (...args: unknown[]) => {
  stats.errors.push(args.map(String).join(' '));
  origError(...args);
};
window.addEventListener('error', (e) => stats.errors.push(String(e.message)));
window.addEventListener('unhandledrejection', (e) => stats.errors.push(String(e.reason)));

engine.onPosition((p) => {
  stats.positions++;
  stats.lastPos = p;
  if (p.playing) stats.stepTimes.push(performance.now());
  if (stats.stepTimes.length > 64) stats.stepTimes.shift();
  render();
});
engine.onMeter((m) => {
  stats.meters++;
  stats.lastMeter = m;
});

function render(): void {
  const p = stats.lastPos;
  const t = stats.stepTimes;
  let interval = 0;
  if (t.length > 2) interval = (t[t.length - 1] - t[0]) / (t.length - 1);
  const expected = (60 / song.tempo / 4) * 1000;
  $('pos').textContent = p
    ? `playing=${p.playing} mode=${p.mode} step=${p.step} bar=${p.bar} active=${JSON.stringify(p.active)}`
    : '(no position yet)';
  $('rate').textContent = `positions=${stats.positions} mean step interval=${interval.toFixed(2)} ms (expected ${expected.toFixed(2)} ms at ${song.tempo} bpm; shuffle ${song.shuffle})`;
}

setInterval(() => {
  const m = stats.lastMeter;
  $('meter').textContent = m
    ? `meters=${stats.meters} devices=${JSON.stringify(Object.fromEntries(Object.entries(m.devices).map(([k, v]) => [k, +v.toFixed(3)])))} master=[${m.master.map((v) => v.toFixed(3)).join(', ')}]`
    : '(no meters yet)';
  $('errors').textContent = stats.errors.length ? stats.errors.join('\n') : 'no errors';
}, 100);

$('start').onclick = async () => {
  engine.setTempo(99); // before start: must be ignored
  await engine.start();
  stats.sampleRate = (engine as unknown as { ctx: AudioContext }).ctx?.sampleRate ?? 0;
  engine.loadSong(song);
  engine.setMode('pattern');
  $('status').textContent = `running=${engine.running} sampleRate=${stats.sampleRate}`;
};
$('play').onclick = () => {
  stats.stepTimes = [];
  engine.setMode('pattern');
  engine.play();
};
$('playSong').onclick = () => {
  stats.stepTimes = [];
  engine.setMode('song');
  engine.play(0);
};
$('stop').onclick = () => engine.stop();
$('selB').onclick = () => engine.selectPattern('drumA', 1);
$('selA').onclick = () => engine.selectPattern('drumA', 0);
$('tempo').onclick = () => {
  song.tempo = song.tempo === 125 ? 170 : 125;
  stats.stepTimes = [];
  engine.setTempo(song.tempo);
};
$('drum').onclick = () => engine.triggerDrum('drumA', 0, true);
$('bass').onclick = () => engine.auditionBass('bass1', 48, true);
$('wav').onclick = async () => {
  stats.wavProgress = [];
  const blob = await engine.renderWav(song, { mode: 'song', onProgress: (f) => stats.wavProgress.push(f) });
  stats.wavBytes = blob.size;
  $('wavOut').textContent = `WAV ${blob.size} bytes, ${stats.wavProgress.length} progress callbacks`;
};
render();
