/**
 * The MIDI messages a controller sends when a knob is turned or a key or pad is pressed, and the
 * names they go by. A message's `source` is what a mapping is made to: the kind of message, its
 * channel and (for a controller or a note) its number, as `cc:<channel>:<number>`,
 * `note:<channel>:<number>` or `bend:<channel>`, channels counted from 0.
 */

export type MidiKind = 'cc' | 'note' | 'bend';

export interface MidiEvent {
  kind: MidiKind;
  /** 0..15. */
  channel: number;
  /** Controller or note number, 0..127; 0 for pitch bend. */
  number: number;
  /** 0..1: the controller's value, the wheel's position, a key's velocity (0 when let go). */
  value: number;
  /** A key went down; a controller or the wheel is in its upper half (64 and up of 127). */
  on: boolean;
  source: string;
}

/**
 * One MIDI message as an event, or null for everything a mapping has no use for (clock, sysex,
 * aftertouch, program changes, the channel mode messages 120..127).
 */
export function parseMidi(data: ArrayLike<number>): MidiEvent | null {
  if (!data || data.length < 3) return null;
  const status = data[0] & 0xf0;
  const channel = data[0] & 0x0f;
  const a = data[1] & 0x7f;
  const b = data[2] & 0x7f;
  switch (status) {
    case 0x90: // note on (with velocity 0: a note off)
    case 0x80:
      return { kind: 'note', channel, number: a, value: status === 0x90 ? b / 127 : 0, on: status === 0x90 && b > 0, source: `note:${channel}:${a}` };
    case 0xb0:
      if (a >= 120) return null;
      return { kind: 'cc', channel, number: a, value: b / 127, on: b >= 64, source: `cc:${channel}:${a}` };
    case 0xe0: {
      const v = (b << 7) | a;
      return { kind: 'bend', channel, number: 0, value: v / 16383, on: v >= 8192, source: `bend:${channel}` };
    }
    default:
      return null;
  }
}

interface Source {
  kind: MidiKind;
  channel: number;
  number: number;
}

/** A source string taken apart, or null if it is none. */
export function parseSource(source: unknown): Source | null {
  if (typeof source !== 'string') return null;
  const m = /^(?:(cc|note):(\d{1,2}):(\d{1,3})|(bend):(\d{1,2}))$/.exec(source);
  if (!m) return null;
  const kind = (m[1] ?? m[4]) as MidiKind;
  const channel = Number(m[2] ?? m[5]);
  const number = Number(m[3] ?? 0);
  return channel <= 15 && number <= 127 ? { kind, channel, number } : null;
}

const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/** A note number as a name, with middle C (60) as C3, the way Ableton Live counts octaves. */
export function noteName(number: number): string {
  return `${NOTES[number % 12]}${Math.floor(number / 12) - 2}`;
}

/** A source as it is printed on a control: "CC 21", "C3", "Bend". */
export function sourceShort(source: string): string {
  const s = parseSource(source);
  if (!s) return '?';
  return s.kind === 'cc' ? `CC ${s.number}` : s.kind === 'note' ? noteName(s.number) : 'Bend';
}

/** A source in full: "CC 21, channel 1", "Note C3, channel 10", "Pitch bend, channel 1". */
export function sourceText(source: string): string {
  const s = parseSource(source);
  if (!s) return 'Unknown';
  const what = s.kind === 'cc' ? `CC ${s.number}` : s.kind === 'note' ? `Note ${noteName(s.number)}` : 'Pitch bend';
  return `${what}, channel ${s.channel + 1}`;
}
