/**
 * The built-in demo song: the first thing a new user hears.
 *
 * "Night Shift": 130 BPM, A minor, 32 bars.
 *   bass1 (saw, distorted, dotted-8th delay) carries the riff; bass2 (square, an octave down)
 *   answers with a sparse counter-line and is pumped by the pattern-controlled filter.
 *   Kit A (808) gives kick, clap and percussion; Kit B (909) adds hats, ride, snare and crashes.
 *
 * Arrangement: intro (bars 0-3, kick + riff with a closed filter), build (4-15, hats arrive, then
 * the full beat, bass2 and PCF; fill at 15), peak (16-23, busy riff, ride and crash; fill at 23),
 * breakdown (24-27, no kick, long sliding notes while the resonance rises; snare roll at 27),
 * return (28-31).
 * Automation: bass1.cutoff sweeps open over the first 16 bars, wobbles slowly at the peak, drops
 * and re-opens in the breakdown; bass1.envmod rises through the build; bass1.reso climbs in the
 * breakdown and falls back at the return.
 */
import { KIT_VOICES, MAX_STEPS, PATTERN_COUNT, STEPS_PER_BAR, TRACK_IDS, type DrumId, type TrackId } from './ids';
import type { ParamId } from './params';
import { createEmptySong, emptyBassPattern, emptyDrumPattern, emptyPcfPattern } from './factory';
import type { AutomationEvent, BassPattern, BassStep, DrumHit, DrumPattern, PcfPattern, Song } from './types';
import { normalizeSong } from './serialize';

const NOTE_OFFSETS: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/**
 * Bass pattern from 16 space-separated tokens ('|' separators are ignored).
 * Token: '-' for a rest, or a note like A2 / C#3 (scientific pitch, C2 = MIDI 36) followed by
 * optional '^' (accent) and '~' (slide into the next step).
 */
export function bassLine(text: string): BassPattern {
  const tokens = text.split(/\s+/).filter((t) => t && t !== '|');
  if (tokens.length !== MAX_STEPS) throw new Error(`bassLine needs ${MAX_STEPS} steps, got ${tokens.length}`);
  const p = emptyBassPattern();
  tokens.forEach((tok, i) => {
    if (tok === '-') return;
    const m = /^([A-G])(#?)(\d)([~^]*)$/.exec(tok);
    if (!m) throw new Error(`bad bass token ${tok}`);
    const midi = 12 * (Number(m[3]) + 1) + NOTE_OFFSETS[m[1]] + (m[2] ? 1 : 0);
    if (midi < 24 || midi > 60) throw new Error(`note out of range ${tok}`);
    const oct = (midi < 36 ? -1 : midi > 48 ? 1 : 0) as BassStep['oct'];
    p.steps[i] = { note: midi - 36 - 12 * oct, oct, gate: true, accent: m[4].includes('^'), slide: m[4].includes('~') };
  });
  return p;
}

/** Drum pattern from rows keyed by voice name: '.' = none, 'x' = hit, 'X' = accented hit. */
export function drumBeat(kit: DrumId, rows: Partial<Record<string, string>>): DrumPattern {
  const p = emptyDrumPattern(kit);
  for (const [voice, row] of Object.entries(rows)) {
    const v = (KIT_VOICES[kit] as readonly string[]).indexOf(voice);
    if (v < 0 || !row) throw new Error(`unknown voice ${voice}`);
    const cells = row.replace(/\s/g, '');
    if (cells.length !== MAX_STEPS) throw new Error(`row ${voice} needs ${MAX_STEPS} steps`);
    p.rows[v] = [...cells].map((c) => (c === 'X' ? 2 : c === 'x' ? 1 : 0) as DrumHit);
  }
  return p;
}

function pcfTriggers(row: string): PcfPattern {
  const p = emptyPcfPattern();
  p.steps = [...row].map((c) => c === 'x');
  return p;
}

// --- patterns ------------------------------------------------------------------------------

const BASS1 = [
  // A1: the main riff: root pedal with octave jumps, accents on the downbeats, slides into the falls.
  bassLine('A2^ A2  A3~ A2  | -   C3^ A2  G2~ | A2^ A2  E3~ D3^ | A2  -   A3^~ G3'),
  // A2: variation: second half climbs the scale instead of falling.
  bassLine('A2^ A2  A3~ A2  | -   C3^ A2  G2~ | A2^ C3~ D3  E3^~ | G3 E3~ D3^ C3'),
  // A3: climax: every step plays, more accents and slides, higher reach.
  bassLine('A2^ A3~ A2  A2  | C3^~ D3 A2  A3^ | A2  G3~ A3  A2^ | E3~ D3  C3^~ A2'),
  // A4: breakdown: long tied notes (slides into the same pitch) and wide intervals.
  bassLine('A2^~ A2~ A2 -   | -   -   E3^~ D3~ | C3 -   -   -   | A1^~ A2~ A2 -'),
];

const BASS2 = [
  // A1: low counter-line an octave under the riff, 3+3+2 feel.
  bassLine('A1^ -   -   A1  | -   -   C2~ D2  | -   -   A1  -   | -   G1~ A1^ -'),
  // A2: peak: off-beat answers that sit between the riff's accents.
  bassLine('-   -   A2^ -   | -   -   A1  -   | -   -   C2^ -   | -   D2~ E2  -'),
];

const KIT_A = [
  // A1: kick only.
  drumBeat('drumA', { bd: 'X...x...x...x...' }),
  // A2: kick, off-beat hats, rim shots.
  drumBeat('drumA', { bd: 'X...x...x...x...', oh: '..x...x...x...x.', rs: '...........x..x.' }),
  // A3: full beat: clap on the backbeat, closed hats around the open ones, a push kick at the end.
  drumBeat('drumA', {
    bd: 'X...x...x...x..x',
    cp: '....x.......x...',
    oh: '..x...x...x...X.',
    ch: 'x..x...x.x.x...x',
    rs: '...x......x.....',
    cb: '..............x.',
  }),
  // A4: fill: claps double up, toms tumble into the next bar.
  drumBeat('drumA', {
    bd: 'X...x...x...x...',
    cp: '....x.......x.xX',
    sd: '..........x.x...',
    ht: '...........x....',
    mt: '.............x..',
    lt: '...............x',
  }),
];

const KIT_B = [
  // A1: hats layer: 909 open hats on the off-beats, 16th closed hats.
  drumBeat('drumB', { oh: '..x...x...x...x.', ch: 'xx.xxx.xxx.xxx.x' }),
  // A2: peak groove: adds ride and a snare under the clap.
  drumBeat('drumB', {
    sd: '....X.......X...',
    rd: 'x.x.x.x.x.x.x.x.',
    oh: '..x...x...x...x.',
    ch: 'xx.xxx.xxx.xxx.x',
  }),
  // A3: same with a crash on the one (first bar of a section).
  drumBeat('drumB', {
    cr: 'X...............',
    sd: '....X.......X...',
    rd: '..x.x.x.x.x.x.x.',
    oh: '..x...x...x...x.',
    ch: '.x.xxx.xxx.xxx.x',
  }),
  // A4: snare roll fill.
  drumBeat('drumB', { sd: 'x...x...x.xxxXXX', oh: '..x...x.........', ch: 'xx.xxx.x........' }),
];

const PCF = [pcfTriggers('x..x..x.x..x..x.')];

// --- arrangement ---------------------------------------------------------------------------

/** Bar-by-bar pattern numbers (1-based as on the panel, 0 = silent) for compact authoring. */
const ARRANGEMENT: Record<TrackId, string> = {
  //        intro   | build           | peak            | brk     | return
  bass1: '1 1 1 1  1 1 1 2  1 1 1 2 1 1 2 2  3 3 2 3 3 3 2 3  4 4 4 4  3 2 1 1',
  bass2: '0 0 0 0  0 0 0 0  1 1 1 1 1 1 1 1  2 2 2 2 2 2 2 2  0 0 0 0  2 2 1 1',
  drumA: '1 1 1 1  2 2 2 2  3 3 3 3 3 3 3 4  3 3 3 3 3 3 3 4  0 0 0 0  3 3 3 3',
  drumB: '0 0 0 0  0 0 1 1  1 1 1 1 1 1 1 4  3 2 2 2 2 2 2 4  1 1 1 4  3 2 2 2',
  pcf: '0 0 0 0  0 0 0 0  1 1 1 1 1 1 1 1  1 1 1 1 1 1 1 1  1 1 1 1  1 1 1 1',
};

// --- automation ----------------------------------------------------------------------------

const r3 = (x: number) => Math.round(x * 1000) / 1000;
const bar = (b: number) => b * STEPS_PER_BAR;

/** Linear ramp of `p` from `v0` at t0 to `v1` at t1, an event every `every` steps (t0 excluded). */
function ramp(p: ParamId, t0: number, t1: number, v0: number, v1: number, every: number): AutomationEvent[] {
  const out: AutomationEvent[] = [];
  for (let t = t0 + every; t <= t1; t += every) out.push({ t, p, v: r3(v0 + ((v1 - v0) * (t - t0)) / (t1 - t0)) });
  return out;
}

const PARAMS_SET: Partial<Record<ParamId, number>> = {
  'bass1.wave': 0, 'bass1.cutoff': 0.3, 'bass1.reso': 0.72, 'bass1.envmod': 0.45, 'bass1.decay': 0.38,
  'bass1.accent': 0.8, 'bass1.level': 0.78, 'bass1.delaySend': 0.22, 'bass1.dist': 1,
  'bass2.wave': 1, 'bass2.cutoff': 0.32, 'bass2.reso': 0.5, 'bass2.envmod': 0.35, 'bass2.decay': 0.3,
  'bass2.accent': 0.55, 'bass2.level': 0.58, 'bass2.pan': 0.38, 'bass2.delaySend': 0.1,
  'drumA.level': 0.82, 'drumA.bd.level': 0.95, 'drumA.bd.tone': 0.45, 'drumA.bd.decay': 0.65,
  'drumA.cp.level': 0.7, 'drumA.oh.level': 0.6, 'drumA.ch.level': 0.55, 'drumA.rs.level': 0.55,
  'drumA.cb.level': 0.45,
  'drumB.level': 0.62, 'drumB.pan': 0.56, 'drumB.ch.level': 0.65, 'drumB.ch.decay': 0.3,
  'drumB.oh.level': 0.6, 'drumB.oh.decay': 0.35, 'drumB.rd.level': 0.45, 'drumB.sd.level': 0.7,
  'drumB.sd.snappy': 0.65, 'drumB.cr.level': 0.6,
  'delay.steps': 2, 'delay.feedback': 0.42, 'delay.pan': 0.62, 'delay.level': 0.6,
  'bass1.reverbSend': 0.25, 'bass2.reverbSend': 0.5, 'drumA.reverbSend': 0.38, 'drumB.reverbSend': 0.5,
  'reverb.size': 0.6, 'reverb.decay': 0.45, 'reverb.damp': 0.55, 'reverb.level': 0.7,
  'bass1.distDrive': 0.35, 'bass1.distShape': 0.45,
  'comp.target': 1, 'comp.ratio': 0.35, 'comp.threshold': 0.55,
  'pcf.target': 2, 'pcf.mode': 0, 'pcf.freq': 0.42, 'pcf.q': 0.62, 'pcf.amount': 0.6, 'pcf.decay': 0.28,
  'master.level': 0.8,
};

function demoAutomation(params: Record<ParamId, number>): AutomationEvent[] {
  const cut: ParamId = 'bass1.cutoff';
  const reso: ParamId = 'bass1.reso';
  const env: ParamId = 'bass1.envmod';
  const ev: AutomationEvent[] = [
    { t: 0, p: cut, v: params[cut] },
    { t: 0, p: reso, v: params[reso] },
    { t: 0, p: env, v: params[env] },
    // Build: the filter opens slowly over 16 bars.
    ...ramp(cut, 0, bar(16), params[cut], 0.62, 4),
    // Peak: a slow wobble around the open position (two-bar sine).
    ...Array.from({ length: 31 }, (_, k) => ({
      t: bar(16) + 4 * (k + 1),
      p: cut,
      v: r3(0.62 + 0.06 * Math.sin((Math.PI * 2 * 4 * (k + 1)) / 32)),
    })),
    // Breakdown: closes, then re-opens with the resonance climbing.
    { t: bar(24), p: cut, v: 0.34 },
    ...ramp(cut, bar(24), bar(28) - 2, 0.34, 0.72, 2),
    { t: bar(28), p: cut, v: 0.56 },
    ...ramp(cut, bar(28), bar(32) - 4, 0.56, 0.5, 8),
    // Env mod rises through the build, eases back at the return.
    ...ramp(env, bar(8), bar(16), params[env], 0.72, 8),
    { t: bar(28), p: env, v: 0.6 },
    // Resonance climbs in the breakdown, drops back at the return.
    ...ramp(reso, bar(24), bar(28) - 4, params[reso], 0.92, 4),
    { t: bar(28), p: reso, v: 0.74 },
  ];
  return ev;
}

export function createDemoSong(): Song {
  const song = createEmptySong();
  song.name = 'Night Shift (demo)';
  song.tempo = 130;
  song.shuffle = 0.08;
  Object.assign(song.params, PARAMS_SET);

  const place = <T>(list: T[], items: T[]) => items.forEach((p, i) => (list[i] = p));
  place(song.patterns.bass1, BASS1.map((p) => structuredClone(p)));
  place(song.patterns.bass2, BASS2.map((p) => structuredClone(p)));
  place(song.patterns.drumA, KIT_A.map((p) => structuredClone(p)));
  place(song.patterns.drumB, KIT_B.map((p) => structuredClone(p)));
  place(song.patterns.pcf, PCF.map((p) => structuredClone(p)));

  const length = 32;
  song.arrangement.length = length;
  for (const t of TRACK_IDS) {
    const cells = ARRANGEMENT[t].split(/\s+/).filter(Boolean).map((x) => Number(x) - 1);
    if (cells.length !== length || cells.some((c) => c < -1 || c >= PATTERN_COUNT)) {
      throw new Error(`demo arrangement for ${t} is malformed`);
    }
    song.arrangement.tracks[t] = cells;
  }
  song.arrangement.loop = { enabled: false, start: 0, end: length };
  // Pattern mode plays the full groove (riff, counter-line, full beat with hats).
  song.selected = { bass1: 0, bass2: 0, drumA: 2, drumB: 0, pcf: 0 };
  song.automation = demoAutomation(song.params);
  // Canonical ordering and a final validity guarantee.
  return normalizeSong(song);
}
