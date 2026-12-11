/**
 * The sampler through the engine as the web app runs it: the song as the app's glue hands it over
 * (plainSong, with the audio of its samples from sampleBank), and the messages of MessageEngine.
 */
import { describe, expect, it } from 'vitest';
import { PAD_COUNT } from '../model/ids';
import { SAMPLE_RATE, sampleBank, sampleFromAudio, sampleRef, sampleRefWith, type SampleData, type SampleRef } from '../model/samples';
import type { Song } from '../model/types';
import { MessageEngine, plainSong } from './MessageEngine';
import type { ToWorklet } from './protocol';
import { drum, song as emptySong } from './test/songs';
import { LiveCore, peakOf } from './test/wasm';

const FS = 48000;
/** At 120 BPM a step is 6000 frames. */
const STEP = 6000;

/** A tone of `hz`, `seconds` long, as a sample. */
function tone(hz: number, seconds: number, level = 0.8): SampleData {
  const rate = 44100;
  const x = new Float32Array(Math.round(seconds * rate));
  // It starts at its top, so the first frame is not silence that is cut off.
  for (let i = 0; i < x.length; i++) x[i] = level * Math.cos((2 * Math.PI * hz * i) / rate);
  return sampleFromAudio([x], rate)!;
}

/** A song with samples on its pads and hits on the given steps of each. */
function withPads(pads: { data: SampleData; steps: number[]; hit?: 1 | 2 }[]): Song {
  const s = emptySong(120);
  s.shuffle = 0;
  s.samples = Array.from({ length: PAD_COUNT }, (_, i) => (pads[i] ? sampleRef(sampleBank.add(pads[i].data), `pad ${i + 1}`, pads[i].data) : null));
  pads.forEach((p, i) => drum(s, 'sampler', 0, i, p.steps, p.hit ?? 1));
  return s;
}

/** Render `frames` frames of the song's selected patterns going round; the left channel. */
function play(song: Song, frames: number, edit?: (core: LiveCore) => void): Float32Array {
  const core = new LiveCore(FS).start(plainSong(song), 'pattern');
  edit?.(core);
  const out = new Float32Array(frames);
  const L = new Float32Array(128);
  const R = new Float32Array(128);
  for (let done = 0; done < frames; done += 128) {
    core.process(L, R);
    out.set(L.subarray(0, Math.min(128, frames - done)), done);
  }
  core.dispose();
  return out;
}

/** The pitch of a stretch of sound, from how often it passes zero going up. */
function pitch(x: Float32Array, from: number, to: number): number {
  // (Whole frames: 0.55 * 48000 is not quite one.)
  from = Math.round(from);
  to = Math.round(to);
  let n = 0;
  for (let i = from + 1; i < to; i++) if (x[i - 1] <= 0 && x[i] > 0) n++;
  return (n * FS) / (to - from);
}

describe('the sampler in the engine of the web app', () => {
  it('a hit on a pad plays its sample: at its own pitch, for as long as it is, and nothing before or after', () => {
    const x = play(withPads([{ data: tone(440, 0.1), steps: [4] }]), 16 * STEP);
    expect(peakOf(x, 0, 4 * STEP)).toBe(0);
    expect(peakOf(x, 4 * STEP, 4 * STEP + 0.1 * FS)).toBeGreaterThan(0.2);
    expect(pitch(x, 4 * STEP, 4 * STEP + 0.09 * FS)).toBeCloseTo(440, -1);
    // 0.1 s of sound, and the few milliseconds that the end of it takes to be let down.
    expect(peakOf(x, 4 * STEP + 0.11 * FS, 16 * STEP)).toBe(0);
  });

  it('a pad without a sample is silent, and so is a song that names a sample whose audio is not here', () => {
    const s = withPads([{ data: tone(440, 0.1), steps: [0] }]);
    drum(s, 'sampler', 0, 3, [0, 4, 8]);
    const heard = play(s, 4 * STEP);
    // Pad 4 adds nothing to pad 1.
    const alone = play(withPads([{ data: tone(440, 0.1), steps: [0] }]), 4 * STEP);
    expect(Array.from(heard)).toEqual(Array.from(alone));
    s.samples![0] = { id: '0123456789abcdef', name: 'gone', rate: SAMPLE_RATE, frames: 2000 };
    expect(peakOf(play(s, 4 * STEP))).toBe(0);
  });

  it('Tune plays it an octave down to an octave up; Decay fades it out', () => {
    const base = () => withPads([{ data: tone(440, 0.2), steps: [0] }]);
    const low = base();
    low.params['sampler.p1.tune'] = 0;
    const high = base();
    high.params['sampler.p1.tune'] = 1;
    expect(pitch(play(low, 2 * STEP), 0, 0.15 * FS)).toBeCloseTo(220, -1);
    expect(pitch(play(high, STEP), 0, 0.09 * FS)).toBeCloseTo(880, -1);
    // An octave up it is over in half the time.
    expect(peakOf(play(high, 4 * STEP), 0.11 * FS)).toBe(0);
    expect(peakOf(play(low, 16 * STEP), 0.3 * FS, 0.39 * FS)).toBeGreaterThan(0.2);

    const short = base();
    short.params['sampler.p1.decay'] = 0;
    const cut = play(short, 2 * STEP);
    expect(peakOf(cut, 0, 0.005 * FS)).toBeGreaterThan(0.2);
    expect(peakOf(cut, 0.03 * FS)).toBeLessThan(0.001);
  });

  it('an accented hit is louder, by the Accent knob; Level sets the pad', () => {
    const at = (hit: 1 | 2, set: (s: Song) => void = () => {}) => {
      const s = withPads([{ data: tone(440, 0.1), steps: [0], hit }]);
      set(s);
      return peakOf(play(s, STEP));
    };
    const plain = at(1);
    expect(at(2) / plain).toBeCloseTo(1.3, 1);
    expect(at(2, (s) => (s.params['sampler.accent'] = 0)) / plain).toBeCloseTo(1, 2);
    expect(at(1, (s) => (s.params['sampler.p1.level'] = 0.4)) / plain).toBeCloseTo(0.25, 1);
    expect(at(1, (s) => (s.params['sampler.p1.level'] = 0))).toBe(0);
  });

  it('pads sound together, each with its own sample, and a pad that is hit again starts over', () => {
    const two = play(withPads([{ data: tone(220, 0.2), steps: [0] }, { data: tone(1760, 0.05), steps: [0] }]), STEP);
    const one = play(withPads([{ data: tone(220, 0.2), steps: [0] }]), STEP);
    // The short high one is in the first 50 ms and gone after.
    expect(Array.from(two.subarray(0, 100))).not.toEqual(Array.from(one.subarray(0, 100)));
    expect(Array.from(two.subarray(0.07 * FS, STEP))).toEqual(Array.from(one.subarray(0.07 * FS, STEP)));
    // A second long tone, a step after the first: one voice, so the first is not there under it.
    const again = play(withPads([{ data: tone(220, 0.4), steps: [0, 1] }]), 3 * STEP);
    const once = play(withPads([{ data: tone(220, 0.4), steps: [0] }]), STEP);
    expect(peakOf(again, STEP + 500, 2 * STEP)).toBeCloseTo(peakOf(once, 500, STEP), 2);
  });

  it('rolls and chances are those of a drum machine', () => {
    const s = withPads([{ data: tone(1000, 0.01), steps: [0] }]);
    s.patterns.sampler[0].rolls = s.patterns.sampler[0].rows.map((r) => r.map(() => 1));
    s.patterns.sampler[0].rolls![0][0] = 4;
    const x = play(s, STEP);
    for (let k = 0; k < 4; k++) {
      expect(peakOf(x, k * 1500, k * 1500 + 400), `hit ${k}`).toBeGreaterThan(0.2);
      expect(peakOf(x, k * 1500 + 700, (k + 1) * 1500), `after hit ${k}`).toBe(0);
    }
  });

  it('a fitted pad plays its whole sample in its steps, at the tempo of the song, whatever Tune says', () => {
    /** Where the sound of one hit at step 0 ends, in frames. */
    const end = (bpm: number, fit?: number, tune = 0.5) => {
      const s = withPads([{ data: tone(440, 0.5), steps: [0] }]);
      s.tempo = bpm;
      s.patterns.sampler[0].length = 16;
      if (fit) s.samples![0]!.fit = fit;
      s.params['sampler.p1.tune'] = tune;
      const x = play(s, 12 * STEP);
      let last = 0;
      for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > 0.01) last = i;
      return last;
    };
    // As it is: half a second.
    expect(end(120) / FS).toBeCloseTo(0.5, 2);
    // Fitted to 8 steps: a second at 120 BPM (a step is 1/8 s), 0.8 s at 150, the same with Tune up.
    expect(end(120, 8) / FS).toBeCloseTo(1, 2);
    expect(end(150, 8) / FS).toBeCloseTo(0.8, 2);
    expect(end(120, 8, 1) / FS).toBeCloseTo(1, 2);
    // Fitted, the pitch follows the length: twice as long is an octave down.
    const s = withPads([{ data: tone(440, 0.5), steps: [0] }]);
    s.samples![0]!.fit = 8;
    expect(pitch(play(s, 4 * STEP), 0, 0.5 * FS)).toBeCloseTo(220, -1);
    // Fitted while it plays, from a message that names the sample the pad has.
    const live = play(withPads([{ data: tone(440, 0.5), steps: [0] }]), 4 * STEP, (core) =>
      core.send({ t: 'sample', pad: 0, sample: { id: s.samples![0]!.id, rate: SAMPLE_RATE, fit: 8 } }),
    );
    expect(pitch(live, 0, 0.5 * FS)).toBeCloseTo(220, -1);
  });

  it('a pad plays from its In mark to its Out mark, backwards when reversed, with its fades', () => {
    // Half a second of 440 Hz, then half a second of 880 Hz: which half plays says where.
    const rate = 44100;
    const two = new Float32Array(rate);
    for (let i = 0; i < two.length; i++) two[i] = 0.8 * Math.cos((2 * Math.PI * (i < rate / 2 ? 440 : 880) * i) / rate);
    const data = sampleFromAudio([two], rate)!;
    const song = (edit: Partial<SampleRef>) => {
      const s = withPads([{ data, steps: [0] }]);
      s.samples![0] = sampleRefWith(s.samples![0]!, edit);
      return s;
    };
    const half = Math.round(data.pcm.length / 2);
    /** A pitch within 3% of `hz` (as near as counting crossings gets it). */
    const near = (got: number, hz: number) => expect(Math.abs(got - hz), `${got} Hz`).toBeLessThan(hz * 0.03);
    // The second half alone: 880 Hz from the start, half a second long.
    const late = play(song({ in: half }), 16 * STEP);
    near(pitch(late, 0, 0.2 * FS), 880);
    expect(peakOf(late, 0.52 * FS)).toBe(0);
    // The first half alone, and backwards: 440 Hz all through, as long.
    const early = play(song({ out: half, reverse: true }), 16 * STEP);
    near(pitch(early, 0.05 * FS, 0.45 * FS), 440);
    expect(peakOf(early, 0.52 * FS)).toBe(0);
    // Reversed whole: the 880 Hz half comes first.
    const back = play(song({ reverse: true }), 16 * STEP);
    near(pitch(back, 0.05 * FS, 0.45 * FS), 880);
    near(pitch(back, 0.55 * FS, 0.95 * FS), 440);
    // A fade in of a quarter of a second: quiet at first, full after.
    const faded = play(song({ fadeIn: Math.round(data.pcm.length / 4) }), 16 * STEP);
    const plain = play(song({}), 16 * STEP);
    expect(peakOf(faded, 0, 0.02 * FS)).toBeLessThan(peakOf(plain, 0, 0.02 * FS) * 0.1);
    expect(peakOf(faded, 0.1 * FS, 0.15 * FS) / peakOf(plain, 0.1 * FS, 0.15 * FS)).toBeCloseTo(0.5, 0);
    expect(peakOf(faded, 0.3 * FS, 0.4 * FS)).toBeCloseTo(peakOf(plain, 0.3 * FS, 0.4 * FS), 5);
    // Fitted, the part between the marks lasts the steps: half a second in 8 steps is a second.
    const fitted = play(song({ in: half, fit: 8 }), 16 * STEP);
    expect(peakOf(fitted, 0.9 * FS, 0.98 * FS)).toBeGreaterThan(0.2);
    expect(peakOf(fitted, 1.02 * FS)).toBe(0);
    near(pitch(fitted, 0, 0.4 * FS), 440);
    // Changed by a message that names the sample the pad has.
    const s = withPads([{ data, steps: [0] }]);
    const live = play(s, 16 * STEP, (core) => core.send({ t: 'sample', pad: 0, sample: { id: s.samples![0]!.id, rate: SAMPLE_RATE, in: half } }));
    expect(Array.from(live)).toEqual(Array.from(late));
  });

  it('a pitched hit plays its pad faster or slower; a pad is heard by hand at a pitch', () => {
    const data = sampleFromAudio([new Float32Array(26040).fill(0.5)], SAMPLE_RATE)!;
    /** Seconds from the start to where the hit has gone quiet. */
    const lastSound = (x: Float32Array) => {
      for (let i = Math.round(0.05 * FS); i < x.length; i++) if (Math.abs(x[i]) < 0.001) return i / FS;
      return x.length / FS;
    };
    // At 60 BPM the pattern comes round every four seconds: the hit has ended before.
    const pitched = (semitones: number) => {
      const s = withPads([{ data, steps: [0] }]);
      s.tempo = 60;
      const p = s.patterns.sampler[0];
      p.pitch = p.rows.map((r) => r.map(() => 0));
      p.pitch[0][0] = semitones;
      return s;
    };
    const long = 40 * STEP;
    expect(lastSound(play(pitched(0), long))).toBeCloseTo(1, 1);
    expect(lastSound(play(pitched(12), long))).toBeCloseTo(0.5, 1);
    expect(lastSound(play(pitched(-12), long))).toBeCloseTo(2, 1);
    // By hand, through the message the app sends.
    const s = withPads([{ data, steps: [] }]);
    const byHand = (pitch?: number) =>
      lastSound(
        play(s, long, (core) =>
          core.send(pitch === undefined ? { t: 'drum', device: 2, voice: 0, accent: false } : { t: 'drum', device: 2, voice: 0, accent: false, pitch }),
        ),
      );
    expect(byHand()).toBeCloseTo(1, 1);
    expect(byHand(12)).toBeCloseTo(0.5, 1);
    expect(byHand(-12)).toBeCloseTo(2, 1);
  });

  it('the meter reports say where in its recording each pad plays, while it sounds', () => {
    const data = sampleFromAudio([new Float32Array(SAMPLE_RATE).fill(0.5)], SAMPLE_RATE)!;
    const s = withPads([{ data, steps: [0] }]);
    s.samples![0] = sampleRefWith(s.samples![0]!, { in: 1000, out: 21000 });
    const core = new LiveCore(FS).start(plainSong(s), 'pattern');
    const L = new Float32Array(128);
    const R = new Float32Array(128);
    /** Render `seconds`; the pads of each meter report in it (null: none sounds). */
    const reports = (seconds: number) => {
      const out: (number[] | null)[] = [];
      for (let done = 0; done < seconds * FS; done += 128) {
        core.process(L, R);
        for (const m of core.take()) if (m.t === 'meter') out.push(m.pads ?? null);
      }
      return out;
    };
    const first = reports(0.5).filter((p): p is number[] => p !== null);
    expect(first.length).toBeGreaterThan(5);
    // Pad 1 goes on through its part, from its In mark, at its own speed; the others are silent.
    for (const p of first) expect(p.slice(1)).toEqual([-1, -1, -1, -1, -1, -1, -1]);
    const at = first.map((p) => p[0]);
    expect(at[0]).toBeGreaterThanOrEqual(1000);
    for (let i = 1; i < at.length; i++) expect(at[i]).toBeGreaterThan(at[i - 1]);
    // A report is 1/25 s apart: as many frames of a recording at its own rate.
    expect(at[2] - at[1]).toBeCloseTo(SAMPLE_RATE / 25, -1);
    // Past its Out mark it is silent, and the reports leave the pads out.
    core.send({ t: 'stop' });
    expect(reports(0.2).slice(-3)).toEqual([null, null, null]);
    core.dispose();
  });

  it('a stop fades out the pads that sound, quickly and without a click', () => {
    const data = sampleFromAudio([new Float32Array(2 * SAMPLE_RATE).fill(0.5)], SAMPLE_RATE)!;
    const core = new LiveCore(FS).start(plainSong(withPads([{ data, steps: [0] }])), 'pattern');
    const L = new Float32Array(128);
    const R = new Float32Array(128);
    const render = (frames: number) => {
      const out = new Float32Array(frames);
      for (let done = 0; done < frames; done += 128) {
        core.process(L, R);
        out.set(L.subarray(0, Math.min(128, frames - done)), done);
      }
      return out;
    };
    const before = render(128 * 100);
    const level = Math.abs(before[before.length - 1]);
    expect(level).toBeGreaterThan(0.2);
    core.send({ t: 'stop' });
    const after = render(128 * 100);
    core.dispose();
    // Down from where it was, a step at a time, and silent within 50 ms.
    for (let i = 1; i < 0.05 * FS; i++) expect(Math.abs(after[i])).toBeLessThanOrEqual(Math.abs(after[i - 1]) + 1e-6);
    expect(Math.abs(after[0])).toBeGreaterThan(0.9 * level);
    expect(Math.abs(after[Math.round(0.025 * FS)])).toBeLessThan(0.6 * level);
    // (What the mix does after the sampler lets a trace of the level it had go on a little.)
    expect(peakOf(after, Math.round(0.051 * FS), after.length)).toBeLessThan(0.01 * level);
  });

  it('a sample can be put on a pad, changed and taken off while the song plays', () => {
    const s = withPads([{ data: tone(440, 0.05), steps: [0, 4, 8, 12] }]);
    const other = tone(880, 0.05);
    const id = sampleBank.add(other);
    const x = play(s, 16 * STEP, (core) => {
      // Messages are taken at once here; what counts is what each bar of four steps plays.
      core.send({ t: 'sample', pad: 0, sample: plainSong({ ...s, samples: [sampleRef(id, 'other', other)] }).samples![0] });
    });
    expect(pitch(x, 0, 0.045 * FS)).toBeCloseTo(880, -2);
    const off = play(s, 4 * STEP, (core) => core.send({ t: 'sample', pad: 0, sample: null }));
    expect(peakOf(off)).toBe(0);
    // A sample named without its audio: kept if it is the one the pad has, and gone otherwise.
    const kept = play(s, 4 * STEP, (core) => core.send({ t: 'sample', pad: 0, sample: { id: s.samples![0]!.id, rate: SAMPLE_RATE } }));
    expect(peakOf(kept)).toBeGreaterThan(0.2);
    const gone = play(s, 4 * STEP, (core) => core.send({ t: 'sample', pad: 0, sample: { id: 'fedcba9876543210', rate: SAMPLE_RATE } }));
    expect(peakOf(gone)).toBe(0);
  });
});

describe('what the app sends the engine of a sample', () => {
  class Recorder extends MessageEngine {
    sent: ToWorklet[] = [];
    running = true;
    start = async () => {};
    renderWav = async () => new Blob();
    dispose = () => {};
    protected send(msg: ToWorklet) {
      this.sent.push(msg);
    }
    protected suspend() {
      return null;
    }
    protected resume() {}
  }
  const loads = (e: Recorder) => e.sent.flatMap((m) => (m.t === 'load' ? [m.song.samples] : []));

  it('the audio goes with the song once: a song loaded again names what the engine has', () => {
    const e = new Recorder();
    const s = withPads([{ data: tone(440, 0.05), steps: [0] }, { data: tone(660, 0.05), steps: [2] }]);
    e.loadSong(s);
    e.loadSong(s);
    const [first, second] = loads(e);
    expect(first![0]!.data!.length).toBeGreaterThan(1000);
    expect(first![1]!.data!.length).toBeGreaterThan(1000);
    expect(first!.slice(2)).toEqual(new Array(PAD_COUNT - 2).fill(null));
    expect(second![0]).toEqual({ id: s.samples![0]!.id, rate: SAMPLE_RATE });
    expect(second![1]).toEqual({ id: s.samples![1]!.id, rate: SAMPLE_RATE });
    // A pad that changed hands is sent again; a song without samples says nothing of them.
    const swapped = { ...s, samples: [s.samples![1], s.samples![1], ...s.samples!.slice(2)] };
    e.loadSong(swapped);
    expect(loads(e)[2]![0]!.data).toBeDefined();
    expect(loads(e)[2]![1]!.data).toBeUndefined();
    e.loadSong(emptySong());
    expect(loads(e)[3]).toBeUndefined();
    e.loadSong(s);
    expect(loads(e)[4]![0]!.data).toBeDefined();
  });

  it('one pad at a time: setSample', () => {
    const e = new Recorder();
    const s = withPads([{ data: tone(440, 0.05), steps: [0] }]);
    e.setSample(0, s.samples![0]);
    e.setSample(0, s.samples![0]);
    e.setSample(0, null);
    e.setSample(9, s.samples![0]);
    e.setSample(1, { id: '0123456789abcdef', name: 'gone', rate: SAMPLE_RATE, frames: 9 });
    e.setSample(0, { ...s.samples![0]!, fit: 16 });
    const pads = e.sent.flatMap((m) => (m.t === 'sample' ? [m] : []));
    expect(pads.map((m) => m.pad)).toEqual([0, 0, 0, 1, 0]);
    // A fitted pad says so, with its audio or without.
    expect(pads[4].sample).toMatchObject({ id: s.samples![0]!.id, fit: 16 });
    expect(pads[0].sample!.data).toBeDefined();
    expect(pads[1].sample).toEqual({ id: s.samples![0]!.id, rate: SAMPLE_RATE });
    expect(pads[2].sample).toBeNull();
    // Audio that is not here cannot be sent: the pad is left empty.
    expect(pads[3].sample).toBeNull();
  });

  it('an offline render is given all of it', () => {
    const s = withPads([{ data: tone(440, 0.05), steps: [0] }]);
    expect(plainSong(s).samples![0]!.data).toBeDefined();
    expect(plainSong(emptySong()).samples).toBeUndefined();
  });
});
