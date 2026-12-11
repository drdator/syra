/**
 * Message protocol between the main-thread bridge (WorkletEngine) and the AudioWorklet.
 * Both directions use small plain objects tagged by `t`; everything is structured-clone data.
 *
 * Main -> worklet (ToWorklet):
 *   load    whole song (plain copy, never a store proxy), with the audio of its samples
 *   sample  { pad, sample }  the recording of one pad of the sampler (Engine.setSample)
 *   p       one param by dense index (paramIndex) -- the hot path, kept tiny
 *   pq      one param that waits for the end of its track's pattern (Engine.queueParam)
 *   pl      one param taken over by hand: automation passes it by (Engine.latchParam)
 *   unlatch hand every latched param back to its automation (Engine.releaseLatches)
 *   live / hold / adv / skip   live sections (Engine.setLive, setHold, setAdvance, skipSection)
 *   loc     { bar }  go to a bar at the next bar line (Engine.locate)
 *   shift   { bars } the first bars of the arrangement were cut off (Engine.shiftBack)
 *   tm      the tempo track (Engine.setTempoMap)
 *   lt      the player's tempo, live (Engine.latchTempo)
 *   batch   several of these, handled together between two audio blocks (Engine.atomically)
 *   tempo / shuffle / pat / sel / mode / arr / auto
 *   play    { bar }  (bar only matters in song mode)
 *   stop
 *   settle  every gliding value jumps to where it is going (offline: before a measurement)
 *   lim     report how hard the master limiter was driven since the last time asked (offline:
 *           after a measurement)
 *   drum    audition a drum voice (pitch: a sampler pad's semitones higher, -12..12, as a hit's)
 *   bass    audition a bass note
 *   chord   audition a chord (MIDI root, chord type)
 *
 * Worklet -> main (FromWorklet):
 *   pos     a position update; `a` = active pattern per track in TRACK_IDS order, `trimmed` = bars
 *           cut off the front so far (Engine.shiftBack)
 *   meter   `d` = post-fader device peaks (DEVICE_IDS order), `m` = master [L, R]
 *   pq      a queued param change was applied (dense index, value)
 *   lim     asked for with `lim`: `peak` = the highest level into the master limiter since the
 *           last one, `over` = the frames it was over the limiter's ceiling on, `ceil` = that ceiling
 *   error   something threw inside the worklet (audio keeps running)
 */
import type { AnyPattern, Arrangement, AutomationEvent, PlayMode, Song, TempoPoint } from '../model/types';

/**
 * The worklet processor (worklet.ts), which runs the engine: Rust, compiled to WebAssembly. The
 * messages cross as JSON text: each ToWorklet as UTF-8 bytes in an ArrayBuffer, and back a JSON
 * array of FromWorklet the same way. The iOS app's native engine takes and gives the same text.
 */
export const PROCESSOR_NAME = 'syra-engine';

/**
 * What the engine is told of the recording on a pad: `data` is its audio, as base64 of 16-bit
 * little-endian frames at `rate` frames a second. Without `data` the pad keeps the recording it
 * has, if that is the one `id` names, and is left empty otherwise.
 */
export interface PadSample {
  id: string;
  rate: number;
  data?: string;
  /** How the pad plays it: as SampleRef says (each left out where the song leaves it out). */
  fit?: number;
  in?: number;
  out?: number;
  reverse?: boolean;
  fadeIn?: number;
  fadeOut?: number;
}

/** The song as the engine takes it: the document, with the audio of its samples in it. */
export type EngineSong = Omit<Song, 'samples'> & { samples?: (PadSample | null)[] };

export type ToWorklet =
  | { t: 'load'; song: EngineSong }
  | { t: 'p'; i: number; v: number }
  | { t: 'pq'; i: number; v: number }
  | { t: 'pl'; i: number; v: number }
  | { t: 'unlatch' }
  | { t: 'live'; on: boolean }
  | { t: 'hold'; on: boolean }
  | { t: 'adv'; on: boolean }
  | { t: 'skip' }
  | { t: 'loc'; bar: number }
  | { t: 'shift'; bars: number }
  | { t: 'tm'; p: TempoPoint[] }
  | { t: 'lt'; v: number }
  | { t: 'batch'; ms: ToWorklet[] }
  | { t: 'tempo'; v: number }
  | { t: 'shuffle'; v: number }
  | { t: 'pat'; track: number; index: number; pattern: AnyPattern }
  | { t: 'sel'; track: number; index: number }
  | { t: 'mode'; mode: PlayMode }
  | { t: 'arr'; arrangement: Arrangement }
  | { t: 'auto'; events: AutomationEvent[] }
  | { t: 'play'; bar: number }
  | { t: 'stop' }
  | { t: 'settle' }
  | { t: 'lim' }
  | { t: 'sample'; pad: number; sample: PadSample | null }
  | { t: 'drum'; device: number; voice: number; accent: boolean; pitch?: number }
  | { t: 'bass'; device: number; note: number; accent: boolean }
  | { t: 'chord'; note: number; type: number; accent: boolean };

export type FromWorklet =
  | { t: 'pos'; playing: boolean; mode: PlayMode; step: number; bpm: number; trimmed: number; a: number[] }
  | { t: 'meter'; d: number[]; m: [number, number]; pads?: number[] }
  | { t: 'pq'; i: number; v: number }
  | { t: 'lim'; peak: number; over: number; ceil: number }
  | { t: 'error'; message: string };
