/**
 * The built-in demo songs. The first one is what a new user hears; all of them are in the File
 * menu. Each song is written out in its own file under demos/ (see demos/build.ts for the
 * notation).
 */
import type { Song } from './types';
import { blueHour } from './demos/blueHour';
import { lowOrbit } from './demos/lowOrbit';
import { nightShift } from './demos/nightShift';
import { technoupplevelse } from './demos/technoupplevelse';
import { voltage } from './demos/voltage';

export { bassLine, chordLine, drumBeat } from './demos/build';

export interface DemoSong {
  /** Stable id (not shown). */
  id: string;
  /** The name in the menu. */
  name: string;
  /** A few words on what it is, shown next to the name. */
  style: string;
  /** A fresh copy of the song. */
  create(): Song;
}

/** In menu order. The first is the default. */
export const DEMO_SONGS: readonly DemoSong[] = [
  { id: 'night-shift', name: 'Night Shift', style: 'acid house · 130', create: nightShift },
  { id: 'voltage', name: 'Voltage', style: 'acid techno · 140', create: voltage },
  { id: 'blue-hour', name: 'Blue Hour', style: 'deep house · 122', create: blueHour },
  { id: 'low-orbit', name: 'Low Orbit', style: 'electro · 126', create: lowOrbit },
  { id: 'technoupplevelse', name: 'En God Technoupplevelse', style: 'berlin techno · 132', create: technoupplevelse },
];

/** A fresh copy of a demo song: the one with this id, or the default one. */
export function createDemoSong(id?: string): Song {
  return (DEMO_SONGS.find((d) => d.id === id) ?? DEMO_SONGS[0]).create();
}
