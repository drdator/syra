/**
 * "En God Technoupplevelse": Berlin techno in the 2008 Tresor and Berghain vein, 132 BPM,
 * D minor, 48 bars. The title is a nod to Sweden's culture minister Niels Paarup-Petersen, who
 * named a good techno experience as something he enjoys.
 *
 *   Kit B (909) is the floor: a low, long kick, sixteenth hats, the clap far back in the
 *   reverb, the ride at the peaks. bass1 (square, almost shut) is the rumble: a low D held
 *   between the kicks and ducked hard by them, so the kick seems to have a tail. bass2 (saw,
 *   dirty) is the tool: a one-note sequence whose filter is the whole performance, swept slowly
 *   over many bars. Kit A (808) is dub percussion: rim shots and low toms into the delay. The
 *   chord synth plays a single dub chord, once or twice a bar, through a dotted-eighth echo and
 *   a low-pass pattern filter that opens with every stab.
 *
 * Arrangement: intro (0-7, kick, then the rumble), build (8-15, hats, percussion, the tool
 * comes in shut), groove (16-23, clap, the dub chord; roll at 23), peak 1 (24-31, ride; roll at
 * 31), breakdown (32-35, no kick or rumble: the chord echoes pile up while the tool's resonance
 * climbs; roll at 35), peak 2 (36-43, the tool at its brightest), outro (44-47).
 */
import type { Song } from '../types';
import { bar, bassLine, buildDemo, chordLine, drumBeat, pcfTriggers, ramp, set, wobble } from './build';

const KIT_B = [
  // A1: kick.
  drumBeat('drumB', { bd: 'x...x...x...x...' }),
  // A2: kick and hats: off-beat open, sixteenth closed with the accent on the "e".
  drumBeat('drumB', { bd: 'x...x...x...x...', oh: '..x...x...x...x.', ch: 'xX.xxX.xxX.xxX.x' }),
  // A3: the groove: clap on two and four, a ghost snare pulling into the next beat.
  drumBeat('drumB', {
    bd: 'x...x...x...x...',
    cp: '....x.......x...',
    sd: '.........x.....x',
    oh: '..x...x...x...x.',
    ch: 'xX.xxX.xxX.xxX.x',
  }),
  // A4: peak: the ride on every eighth.
  drumBeat('drumB', {
    bd: 'x...x...x...x...',
    cp: '....x.......x...',
    sd: '.........x.....x',
    rd: 'x.x.x.x.x.x.x.x.',
    oh: '..x...x...x...x.',
    ch: 'xX.xxX.xxX.xxX.x',
  }),
  // A5: the same with a crash on the one.
  drumBeat('drumB', {
    bd: 'x...x...x...x...',
    cp: '....x.......x...',
    cr: 'X...............',
    rd: '..x.x.x.x.x.x.x.',
    oh: '..x...x...x...x.',
    ch: '.X.xxX.xxX.xxX.x',
  }),
  // A6: the kick carries on under a snare roll.
  drumBeat('drumB', { bd: 'x...x...x...x...', sd: '........x.x.xxxX', oh: '..x...x...x.....', ch: 'xX.xxX.xx.......' }),
  // A7: the roll into the drop, no kick.
  drumBeat('drumB', { sd: '....x...x.x.xxxx', cp: '............x.xX', oh: '..x...x...x...x.' }),
];

const KIT_A = [
  // A1: rim shots, into the echo.
  drumBeat('drumA', { rs: '.x...x...x..x...' }),
  // A2: and low toms answering them.
  drumBeat('drumA', { rs: '.x...x...x..x...', lt: '..x.....x.x.....', mt: '.......x......x.' }),
  // A3: the same, with the 808 cymbal washing over the start of a phrase.
  drumBeat('drumA', { rs: '.x...x...x..x...', lt: '..x.....x.x.....', mt: '.......x......x.', cy: 'x...............' }),
];

const RUMBLE = [
  // A1: a low D held from just after each kick to just before the next.
  bassLine('-   D1~ D1~ D1  | -   D1~ D1~ D1  | -   D1~ D1~ D1  | -   D1~ D1~ D1'),
  // A2: every fourth bar the last beat leans on F.
  bassLine('-   D1~ D1~ D1  | -   D1~ D1~ D1  | -   D1~ D1~ D1  | -   F1~ F1  D1'),
];

const TOOL = [
  // A1: one note and its octave; the flat second at the end of the bar for the darkness.
  bassLine('D2^ -   D2  D3  | -   D2  -   D2^ | D2  -   D3  -   | D2^ -   D#2 -'),
  // A2: peak 2: the same, with the minor third and the seventh.
  bassLine('D2^ -   D2  D3  | -   D2  -   F2^ | D2  -   D3  -   | C3^ -   D#2 -'),
  // A3: breakdown: a few notes left to ring in the echo.
  bassLine('D2^ -   -   -   | -   -   -   -   | -   -   D3^~ D#3 | -  -   -   -'),
];

const DUB = [
  // A1: the dub chord: once on the "and" of one, again quietly before beat four.
  chordLine('-   -   D3:min7^ - | -   -   -   -   | -   -   -   D3:min7 | -  -   -   -'),
  // A2: the same chord a ninth wide, and a push just before the bar line.
  chordLine('-   -   D3:min9^ - | -   -   -   -   | -   -   -   -   | -   -   D3:min9 -'),
];

// The filter opens on every stab of both chord patterns.
const PCF = [pcfTriggers('..x........x..x.')];

const CUT = 'bass2.cutoff';
const RESO = 'bass2.reso';
const FREQ = 'pcf.freq';

export function technoupplevelse(): Song {
  return buildDemo({
    name: 'En God Technoupplevelse (demo)',
    tempo: 132,
    shuffle: 0,
    params: {
      'drumB.level': 0.86, 'drumB.bd.level': 1, 'drumB.bd.tune': 0.3, 'drumB.bd.attack': 0.55, 'drumB.bd.decay': 0.78,
      'drumB.cp.level': 0.6, 'drumB.sd.level': 0.45, 'drumB.sd.tone': 0.35, 'drumB.oh.level': 0.5, 'drumB.oh.decay': 0.3,
      'drumB.ch.level': 0.5, 'drumB.ch.decay': 0.2, 'drumB.rd.level': 0.45, 'drumB.rd.tune': 0.45, 'drumB.cr.level': 0.45,
      'drumB.reverbSend': 0.28,
      'drumA.level': 0.66, 'drumA.pan': 0.38, 'drumA.rs.level': 0.6, 'drumA.lt.level': 0.7, 'drumA.mt.level': 0.6,
      'drumA.lt.tune': 0.3, 'drumA.mt.tune': 0.35, 'drumA.cy.level': 0.45, 'drumA.cy.decay': 0.8, 'drumA.cy.tone': 0.35,
      'drumA.delaySend': 0.4, 'drumA.reverbSend': 0.3,
      'bass1.wave': 1, 'bass1.cutoff': 0.16, 'bass1.reso': 0.2, 'bass1.envmod': 0.15, 'bass1.decay': 0.8,
      'bass1.accent': 0.4, 'bass1.level': 0.8, 'bass1.duck': 0.85,
      'bass2.wave': 0, 'bass2.cutoff': 0.34, 'bass2.reso': 0.55, 'bass2.envmod': 0.4, 'bass2.decay': 0.35,
      'bass2.accent': 0.6, 'bass2.level': 0.64, 'bass2.pan': 0.55, 'bass2.dist': 1, 'bass2.delaySend': 0.15,
      'bass2.reverbSend': 0.1, 'bass2.duck': 0.3,
      'chord.ratio': 1, 'chord.fm': 0.3, 'chord.decay': 0.35, 'chord.attack': 0.02, 'chord.release': 0.4,
      'chord.detune': 0.55, 'chord.accent': 0.6, 'chord.level': 0.72, 'chord.pan': 0.45, 'chord.delaySend': 0.6,
      'chord.reverbSend': 0.5, 'chord.duck': 0.4,
      'delay.steps': 2, 'delay.feedback': 0.55, 'delay.pan': 0.3, 'delay.level': 0.6,
      'reverb.size': 0.75, 'reverb.decay': 0.6, 'reverb.damp': 0.75, 'reverb.level': 0.52,
      'dist.amount': 0.45, 'dist.shape': 0.4,
      'comp.target': 1, 'comp.ratio': 0.4, 'comp.threshold': 0.5,
      'pcf.target': 5, 'pcf.mode': 0, 'pcf.freq': 0.4, 'pcf.q': 0.5, 'pcf.amount': 0.5, 'pcf.decay': 0.45,
      'duck.source': 2,
      'master.level': 0.8,
    },
    patterns: { bass1: RUMBLE, bass2: TOOL, drumA: KIT_A, drumB: KIT_B, pcf: PCF, chord: DUB },
    arrangement: {
      //      intro            | build            | groove           | peak 1           | brk     | peak 2           | outro
      drumB: '1 1 1 1 1 1 1 1  2 2 2 2 2 2 2 2  3 3 3 3 3 3 3 6  5 4 4 4 4 4 4 6  0 0 0 7  5 4 4 4 4 4 4 6  3 3 2 1',
      drumA: '0 0 0 0 0 0 0 0  0 0 0 0 1 1 1 1  3 2 2 2 2 2 2 2  3 2 2 2 2 2 2 2  1 1 1 1  3 2 2 2 2 2 2 2  2 1 1 0',
      bass1: '0 0 0 0 1 1 1 2  1 1 1 2 1 1 1 2  1 1 1 2 1 1 1 2  1 1 1 2 1 1 1 2  0 0 0 0  1 1 1 2 1 1 1 2  1 1 1 1',
      bass2: '0 0 0 0 0 0 0 0  1 1 1 1 1 1 1 1  1 1 1 1 1 1 1 1  1 1 1 1 1 1 1 1  3 3 3 3  2 2 2 2 2 2 2 2  1 1 0 0',
      pcf: '  1 1 1 1 1 1 1 1  1 1 1 1 1 1 1 1  1 1 1 1 1 1 1 1  1 1 1 1 1 1 1 1  1 1 1 1  1 1 1 1 1 1 1 1  1 1 1 1',
      chord: '0 0 0 0 0 0 0 0  0 0 0 0 0 0 0 0  1 1 1 2 1 1 1 2  1 1 1 2 1 1 1 2  2 1 2 1  1 1 1 2 1 1 1 2  0 0 0 0',
    },
    // Pattern mode plays the first peak, with the knobs as they are saved above.
    selected: { bass1: 1, bass2: 1, drumA: 2, drumB: 4, pcf: 1, chord: 1 },
    automation: [
      // The song starts from further back: the rumble duller, the tool shut, the dub filter low.
      set('bass1.cutoff', 1, 0.1),
      set(CUT, 1, 0.08),
      set(FREQ, 1, 0.25),
      set('drumB.oh.decay', 1, 0.15),
      // Intro and build: the rumble and the hats open up.
      ...ramp('bass1.cutoff', bar(4), bar(16), 0.1, 0.16),
      ...ramp('drumB.oh.decay', bar(8), bar(24), 0.15, 0.3),
      // The tool: in shut at the build, and opening slowly over sixteen bars.
      ...ramp(CUT, bar(8), bar(24), 0.08, 0.34),
      // The dub chord comes in dark and opens up.
      ...ramp(FREQ, bar(16), bar(24), 0.25, 0.4),
      // Peak 1: the tool's filter in one long, slow swing.
      ...wobble(CUT, bar(24), bar(32), 0.36, 0.08, 128, 8),
      ...ramp('delay.feedback', bar(30), bar(32), 0.55, 0.65),
      // Breakdown: the echoes pile up, the chord opens all the way, the tool's resonance climbs.
      ...ramp('delay.feedback', bar(32), bar(36) - 4, 0.65, 0.78),
      ...ramp(FREQ, bar(32), bar(36) - 2, 0.4, 0.75),
      set('chord.reverbSend', bar(32), 0.75),
      set('bass2.delaySend', bar(32), 0.45),
      ...ramp(CUT, bar(32), bar(36) - 2, 0.3, 0.55),
      ...ramp(RESO, bar(32), bar(36) - 2, 0.55, 0.82),
      // The drop: everything back, the tool brighter and dirtier than before.
      set('delay.feedback', bar(36), 0.55),
      set(FREQ, bar(36), 0.45),
      set('chord.reverbSend', bar(36), 0.5),
      set('bass2.delaySend', bar(36), 0.15),
      set(RESO, bar(36), 0.62),
      set('dist.amount', bar(36), 0.55),
      ...wobble(CUT, bar(36), bar(44), 0.44, 0.1, 64, 4),
      // Outro: the tool closes, the hats tighten, the chord sinks.
      ...ramp(CUT, bar(44), bar(47), 0.44, 0.1),
      ...ramp('drumB.oh.decay', bar(44), bar(48) - 1, 0.3, 0.12),
      set('dist.amount', bar(44), 0.45),
    ],
  });
}
