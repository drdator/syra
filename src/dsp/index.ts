/**
 * The production DSP factory. CONTRACT FILE: the class names, file paths and one-argument
 * (sampleRate) constructors below are fixed.
 */
import { BassVoice } from './bass/BassVoice';
import { ChordSynth } from './chord/ChordSynth';
import { KitA } from './drums/kitA/KitA';
import { KitB } from './drums/kitB/KitB';
import { Compressor } from './fx/Compressor';
import { Delay } from './fx/Delay';
import { Distortion } from './fx/Distortion';
import { Limiter } from './fx/Limiter';
import { PatternFilter } from './fx/PatternFilter';
import { Reverb } from './fx/Reverb';
import type { DspFactory } from './types';

export * from './types';
export { BassVoice, ChordSynth, KitA, KitB, Compressor, Delay, Distortion, Limiter, PatternFilter, Reverb };

export const realDsp: DspFactory = {
  bass: (sr) => new BassVoice(sr),
  chord: (sr) => new ChordSynth(sr),
  kitA: (sr) => new KitA(sr),
  kitB: (sr) => new KitB(sr),
  distortion: (sr) => new Distortion(sr),
  delay: (sr) => new Delay(sr),
  reverb: (sr) => new Reverb(sr),
  compressor: (sr) => new Compressor(sr),
  patternFilter: (sr) => new PatternFilter(sr),
  limiter: (sr) => new Limiter(sr),
};
