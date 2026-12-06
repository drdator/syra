/**
 * "Blue Hour": deep house, 122 BPM, D minor, swung, 36 bars.
 *
 *   The chord synth leads: a four-bar round of ninth and seventh chords (Dm9, Bbmaj9, Gm7, Am7)
 *   stabbed on a 3-3-4-3-3 rhythm, sent through the pattern filter, which plucks every stab and
 *   opens slowly over the build, and into a dotted-eighth echo.
 *   bass1 (square, round and low) walks the roots; bass2 (saw, resonant) throws in acid licks.
 *   Kit B (909) is kick, clap, open hat and ride; Kit A (808) the swung hats, rim and congas.
 *
 * Arrangement: intro (0-3, filtered chords and hats), kick (4-7), bass and clap (8-15, the
 * filter open by 12, licks from 13), full (16-19), breakdown (20-23, the chords held as pads
 * under a lick, no kick), drop (24-31), outro (32-35, the filter closes again).
 */
import type { Song } from '../types';
import { bar, bassLine, buildDemo, chordLine, drumBeat, heldChord, pcfTriggers, ramp, set } from './build';

/** A chord stabbed on the song's rhythm: steps 1, 4, 7, 11 and 14, the first and fourth leaning in. */
const stabs = (c: string, last = `- ${c} - -`) => chordLine(`${c}^ - - ${c} | - - ${c} - | - - ${c}^ - | ${last}`);

const CHORD = [
  // A1..A4: the round.
  stabs('D3:min9'),
  stabs('A#2:maj9'),
  stabs('G3:min7'),
  // The last bar pushes back to the top with two more stabs.
  stabs('A3:min7', 'A3:min7 - A3:min7 -'),
  // A5..A8: the same chords held for the breakdown (let go just before the bar line).
  heldChord('D3:min9', 15),
  heldChord('A#2:maj9', 15),
  heldChord('G3:min7', 15),
  heldChord('A3:min7', 15),
];

const BASS = [
  // One bar per chord: long roots in threes (a note that slides into itself is held), an octave
  // pop, then a walk up to the next root.
  bassLine('D2^~  D2  -  D2~  | D2  -  D3  -  | -  D2~  D2  D2~  | F2  -  A2~ A2'),
  bassLine('A#1^~ A#1 -  A#1~ | A#1 -  A#2 -  | -  A#1~ A#1 A#1~ | D2  -  F2~ F2'),
  bassLine('G1^~  G1  -  G1~  | G1  -  G2  -  | -  G1~  G1  G1~  | A#1 -  D2~ D2'),
  bassLine('A1^~  A1  -  A1~  | A1  -  A2  -  | -  A1~  A1  C2~  | E2  -  G2^~ A2'),
];

const LICK = [
  // A1: an answer in the second half of the bar.
  bassLine('-   -   -   -   | -   -   -   -   | D3^~ F3  D3  A3^~ | G3  F3~ D3  -'),
  // A2: a longer one over the last chord of the round.
  bassLine('-   -   A3^ -   | G3~ A3  -   E3  | -   -   C4^~ A3  | G3~ E3  D3^ -'),
  // A3: breakdown: slow slides.
  bassLine('D3^~ D3~ D3 -   | -   -   -   -   | A3^~ G3~ F3  -   | -   -   -   -'),
  // A4: a bubbling line for the full sections.
  bassLine('D3  -   D3  F3^ | -   D3  -   A3~ | G3  -   D3^ -   | F3~ G3  -   D3'),
];

const KIT_B = [
  // A1: kick.
  drumBeat('drumB', { bd: 'x...x...x...x...' }),
  // A2: kick and off-beat open hat.
  drumBeat('drumB', { bd: 'x...x...x...x...', oh: '..x...x...x...x.' }),
  // A3: with the clap.
  drumBeat('drumB', { bd: 'x...x...x...x...', cp: '....x.......x...', oh: '..x...x...x...x.' }),
  // A4: with a quiet ride.
  drumBeat('drumB', { bd: 'x...x...x...x...', cp: '....x.......x...', oh: '..x...x...x...x.', rd: 'x.x.x.x.x.x.x.x.' }),
  // A5: and a crash on the one.
  drumBeat('drumB', { bd: 'x...x...x...x...', cp: '....x.......x...', oh: '..x...x...x...x.', rd: '..x.x.x.x.x.x.x.', cr: 'x...............' }),
  // A6: turnaround: the clap doubles, a snare pushes into the next bar.
  drumBeat('drumB', { bd: 'x...x...x...x...', cp: '....x.......x..x', oh: '..x...x...x...x.', sd: '..........x..x..' }),
  // A7: breakdown: clap and open hat.
  drumBeat('drumB', { cp: '....x.......x...', oh: '..x...x...x...x.' }),
  // A8: and a soft snare roll back in.
  drumBeat('drumB', { cp: '....x.......x...', oh: '..x...x...x.....', sd: '........x.x.xxXX' }),
];

const KIT_A = [
  // A1: swung hats: every sixteenth but the off-beat, where the open hat goes.
  drumBeat('drumA', { ch: 'xx.Xxx.Xxx.Xxx.X' }),
  // A2: with the rim.
  drumBeat('drumA', { ch: 'xx.Xxx.Xxx.Xxx.X', rs: '.......x..x....x' }),
  // A3: and congas (the toms, tuned up).
  drumBeat('drumA', { ch: 'xx.Xxx.Xxx.Xxx.X', rs: '.......x..x....x', ht: '...x......x.....', mt: '......x......x..' }),
];

const PCF = [
  // The filter plucks with the stabs.
  pcfTriggers('x..x..x...x..x..'),
  pcfTriggers('x..x..x...x.x.x.'),
];

const FREQ = 'pcf.freq';

export function blueHour(): Song {
  return buildDemo({
    name: 'Blue Hour (demo)',
    tempo: 122,
    shuffle: 0.42,
    params: {
      'bass1.wave': 1, 'bass1.cutoff': 0.08, 'bass1.reso': 0.25, 'bass1.envmod': 0.22, 'bass1.decay': 0.55,
      'bass1.accent': 0.45, 'bass1.slide': 0.55, 'bass1.level': 0.86, 'bass1.duck': 0.25,
      'bass2.wave': 0, 'bass2.cutoff': 0.55, 'bass2.reso': 0.3, 'bass2.envmod': 0.6, 'bass2.decay': 0.45,
      'bass2.accent': 0.75, 'bass2.level': 0.6, 'bass2.pan': 0.36, 'bass2.delaySend': 0.4, 'bass2.reverbSend': 0.35,
      'bass2.duck': 0.25,
      'drumB.level': 0.84, 'drumB.bd.level': 0.95, 'drumB.bd.tune': 0.4, 'drumB.bd.attack': 0.4, 'drumB.bd.decay': 0.6,
      'drumB.cp.level': 0.7, 'drumB.oh.level': 0.5, 'drumB.oh.decay': 0.4, 'drumB.rd.level': 0.32, 'drumB.cr.level': 0.5,
      'drumB.sd.level': 0.55, 'drumB.reverbSend': 0.12,
      'drumA.level': 0.75, 'drumA.pan': 0.58, 'drumA.ch.level': 0.75, 'drumA.rs.level': 0.6, 'drumA.ht.level': 0.55,
      'drumA.mt.level': 0.55, 'drumA.ht.tune': 0.6, 'drumA.mt.tune': 0.65, 'drumA.reverbSend': 0.18, 'drumA.delaySend': 0.1,
      'chord.ratio': 1, 'chord.fm': 0.42, 'chord.decay': 0.36, 'chord.attack': 0.05, 'chord.release': 0.55,
      'chord.detune': 0.3, 'chord.accent': 0.6, 'chord.level': 0.84, 'chord.delaySend': 0.38, 'chord.reverbSend': 0.5,
      'chord.duck': 0.5,
      'pcf.target': 5, 'pcf.mode': 0, 'pcf.freq': 0.7, 'pcf.q': 0.4, 'pcf.amount': 0.55, 'pcf.decay': 0.4,
      'delay.steps': 2, 'delay.feedback': 0.5, 'delay.pan': 0.6, 'delay.level': 0.55,
      'reverb.size': 0.75, 'reverb.decay': 0.6, 'reverb.damp': 0.75, 'reverb.level': 0.52,
      'comp.target': 1, 'comp.ratio': 0.3, 'comp.threshold': 0.5,
      'master.level': 0.8,
    },
    patterns: { bass1: BASS, bass2: LICK, drumA: KIT_A, drumB: KIT_B, pcf: PCF, chord: CHORD },
    arrangement: {
      //      intro   | kick    | bass, clap        | full    | brk     | drop              | outro
      chord: '1 2 3 4  1 2 3 4  1 2 3 4 1 2 3 4  1 2 3 4  5 6 7 8  1 2 3 4 1 2 3 4  1 2 3 4',
      bass1: '0 0 0 0  0 0 0 0  1 2 3 4 1 2 3 4  1 2 3 4  0 0 0 0  1 2 3 4 1 2 3 4  1 2 3 4',
      bass2: '0 0 0 0  0 0 0 0  0 0 0 0 0 1 0 2  4 1 4 2  3 0 3 2  4 1 4 2 4 1 4 2  0 1 0 0',
      drumB: '0 0 0 0  1 1 2 2  3 3 3 3 3 3 3 6  5 4 4 4  7 7 7 8  5 4 4 4 4 4 4 6  5 3 2 1',
      drumA: '1 1 1 1  1 1 2 2  2 2 2 2 3 3 3 3  3 3 3 3  1 1 1 1  3 3 3 3 3 3 3 3  2 2 1 1',
      pcf: '  1 1 1 2  1 1 1 2  1 1 1 2 1 1 1 2  1 1 1 2  1 1 1 2  1 1 1 2 1 1 1 2  1 1 1 2',
    },
    // Pattern mode plays the first chord of the round with the full beat and the filter open.
    selected: { bass1: 1, bass2: 4, drumA: 3, drumB: 4, pcf: 1, chord: 1 },
    automation: [
      // The song starts with the filter on the chords nearly shut; it opens over twelve bars...
      set(FREQ, 0.25, 0.22),
      ...ramp(FREQ, bar(0), bar(12), 0.22, 0.6),
      ...ramp(FREQ, bar(12), bar(20), 0.6, 0.7),
      // ...shuts for the breakdown and opens again into the drop...
      set(FREQ, bar(20), 0.3),
      ...ramp(FREQ, bar(20), bar(24), 0.3, 0.74),
      // ...and closes through the outro.
      ...ramp(FREQ, bar(32), bar(36) - 2, 0.74, 0.25),
      // Breakdown: the chords become pads: slow attack, long tail, a tone that stays bright, deeper
      // in the reverb, and turned down, since a held chord is much louder than a stab.
      set('chord.attack', bar(20), 0.66),
      set('chord.release', bar(20), 0.74),
      set('chord.decay', bar(20), 0.85),
      set('chord.fm', bar(20), 0.5),
      set('chord.level', bar(20), 0.62),
      set('chord.reverbSend', bar(20), 0.7),
      ...ramp('delay.feedback', bar(20), bar(24) - 4, 0.5, 0.66),
      set('chord.attack', bar(24), 0.05),
      set('chord.release', bar(24), 0.55),
      set('chord.decay', bar(24), 0.36),
      set('chord.fm', bar(24), 0.42),
      set('chord.level', bar(24), 0.84),
      set('chord.reverbSend', bar(24), 0.5),
      set('delay.feedback', bar(24), 0.5),
      // The licks get brighter each time round.
      set('bass2.cutoff', 1, 0.42),
      ...ramp('bass2.cutoff', bar(12), bar(24), 0.42, 0.6),
    ],
  });
}
