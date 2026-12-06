/**
 * The tools an agent uses to play along: what each one does with the store, given the arguments
 * the agent sent (JSON, unchecked). The bridge in tools/live-bridge carries the calls here
 * (agentLink.ts) and describes them to the agent. A handler throws an Error that says what was
 * wrong, so the agent can fix its call.
 */
import { unwrap } from 'solid-js/store';
import { CHORD_TYPES } from '../model/chords';
import { BANK_NAMES, KIT_VOICES, MAX_TEMPO, MIN_TEMPO, PATTERNS_PER_BANK, STEPS_PER_BAR, TRACK_IDS, patternName, type TrackId } from '../model/ids';
import { appendSections, dropSections, sectionAsNew, sectionAt, sectionEnd, withAppended, type NewSection } from '../model/live';
import { analyzeBars, type Levels } from '../engine/analyze';
import { tempoAt } from '../model/tempo';
import { formatBass, formatChords, formatDrums, formatPcf, parseBass, parseChords, parseDrums, parsePcf } from '../model/notation';
import { isPatternEmpty } from '../model/ops';
import { PARAMS, isParamId, paramSpec, type ParamId } from '../model/params';
import type { AnyPattern, BassPattern, ChordPattern, DrumPattern, PcfPattern, SectionMode, Song } from '../model/types';
import type { AppStore } from './types';

export type AgentTool = (args: Record<string, unknown>) => unknown;

const SLOT = /^[A-D][1-8]$/;

function slotIndex(name: string): number {
  return BANK_NAMES.indexOf(name[0] as (typeof BANK_NAMES)[number]) * PATTERNS_PER_BANK + Number(name[1]) - 1;
}

function formatPattern(track: TrackId, p: AnyPattern): unknown {
  switch (track) {
    case 'bass1':
    case 'bass2':
      return formatBass(p as BassPattern);
    case 'chord':
      return formatChords(p as ChordPattern);
    case 'pcf':
      return formatPcf(p as PcfPattern);
    default:
      return formatDrums(track, p as DrumPattern);
  }
}

function parsePattern(track: TrackId, text: unknown): AnyPattern {
  switch (track) {
    case 'bass1':
    case 'bass2':
      if (typeof text !== 'string') throw new Error('a bass pattern is a string of notes');
      return parseBass(text);
    case 'chord':
      if (typeof text !== 'string') throw new Error('a chord pattern is a string of chords');
      return parseChords(text);
    case 'pcf':
      if (typeof text !== 'string') throw new Error('a filter pattern is a string of x and .');
      return parsePcf(text);
    default:
      if (!text || typeof text !== 'object' || Array.isArray(text)) throw new Error('a drum pattern is an object of rows, one per voice');
      return parseDrums(track, text as Record<string, string>);
  }
}

/** A param value as the agent may give it: a number, or for a menu one of its options. */
function paramValue(id: ParamId, v: unknown): number {
  const spec = paramSpec(id);
  if (typeof v === 'string' && spec.options) {
    const i = spec.options.indexOf(v);
    if (i < 0) throw new Error(`${id} has no option ${v} (options: ${spec.options.join(', ')})`);
    return i;
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${id}: ${JSON.stringify(v)} is not a value`);
  return v;
}

const describeValue = (id: ParamId, v: number) => {
  const spec = paramSpec(id);
  return spec.options ? (spec.options[v] ?? v) : Math.round(v * 1000) / 1000;
};

const asRecord = (x: unknown, what: string): Record<string, unknown> => {
  if (x === undefined) return {};
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw new Error(`${what} must be an object`);
  return x as Record<string, unknown>;
};

/** A section of the set by its number, as appendSections takes it (see agentTools). */
type Repeat = (n: number) => NewSection;

/**
 * One section of an add_sections call. `named`: the patterns named by the sections before it in
 * the call. A section given as { repeat: n } plays section n of the set again.
 */
function readSection(raw: unknown, k: number, named: Map<string, AnyPattern>, known: ReadonlyMap<string, AnyPattern>, repeat: Repeat): NewSection {
  const s = asRecord(raw, `section ${k + 1}`);
  if (s.repeat !== undefined) {
    if (typeof s.repeat !== 'number' || !Number.isInteger(s.repeat)) throw new Error(`section ${k + 1}: repeat takes a section number`);
    const again = repeat(s.repeat);
    if (s.mode !== undefined && s.mode !== 'loop' && s.mode !== 'once') throw new Error(`section ${k + 1}: mode must be loop or once`);
    return { ...again, name: typeof s.name === 'string' ? s.name : again.name, mode: (s.mode as SectionMode | undefined) ?? again.mode };
  }
  const name = typeof s.name === 'string' ? s.name : `Section ${k + 1}`;
  const what = `section ${k + 1} (${name})`;
  const bars = s.bars;
  if (typeof bars !== 'number' || !Number.isInteger(bars) || bars < 1) throw new Error(`${what}: bars must be a whole number of bars`);
  if (s.mode !== 'loop' && s.mode !== 'once') throw new Error(`${what}: mode must be loop or once`);

  const patterns = asRecord(s.patterns, `${what}: patterns`);
  const local = new Map<string, AnyPattern>();
  for (const [track, byName] of Object.entries(patterns)) {
    if (!(TRACK_IDS as readonly string[]).includes(track)) throw new Error(`${what}: unknown track ${track} (tracks: ${TRACK_IDS.join(', ')})`);
    for (const [pname, text] of Object.entries(asRecord(byName, `${what}: patterns.${track}`))) {
      if (SLOT.test(pname)) throw new Error(`${what}: pattern name ${pname} looks like a slot; use another name`);
      try {
        local.set(`${track}/${pname}`, parsePattern(track as TrackId, text));
      } catch (e) {
        throw new Error(`${what}: ${track} pattern ${pname}: ${(e as Error).message}`);
      }
    }
  }

  const tracks: NewSection['tracks'] = {};
  for (const [track, line] of Object.entries(asRecord(s.arrangement, `${what}: arrangement`))) {
    if (!(TRACK_IDS as readonly string[]).includes(track)) throw new Error(`${what}: unknown track ${track} in arrangement`);
    if (typeof line !== 'string') throw new Error(`${what}: arrangement.${track} must be a string like "a a b -"`);
    const tokens = line.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    if (tokens.length > bars) throw new Error(`${what}: arrangement.${track} has ${tokens.length} bars, the section ${bars}`);
    tracks[track as TrackId] = Array.from({ length: bars }, (_, b) => {
      const tok = tokens[b % tokens.length];
      if (tok === '-') return null;
      const key = `${track}/${tok}`;
      const p = local.get(key) ?? named.get(key) ?? known.get(key);
      if (p) return p;
      if (SLOT.test(tok)) return slotIndex(tok);
      throw new Error(`${what}: arrangement.${track} plays ${tok}, which is neither one of its patterns, a ${track} pattern named earlier in the set, nor a slot (A1..D8)`);
    });
  }
  for (const [key, p] of local) {
    const [track] = key.split('/');
    if (!tracks[track as TrackId]) throw new Error(`${what}: ${track} has patterns but no arrangement line to play them`);
    named.set(key, p);
  }

  const automation: NewSection['automation'] = [];
  for (const [id, v] of Object.entries(asRecord(s.params, `${what}: params`))) {
    if (!isParamId(id)) throw new Error(`${what}: unknown param ${id}`);
    automation.push({ t: 0, p: id, v: paramValue(id, v) });
  }
  if (s.automation !== undefined && !Array.isArray(s.automation)) throw new Error(`${what}: automation must be a list`);
  for (const lane of (s.automation ?? []) as unknown[]) {
    const l = asRecord(lane, `${what}: automation`);
    const id = l.param;
    if (typeof id !== 'string' || !isParamId(id)) throw new Error(`${what}: unknown param ${String(id)} in automation`);
    if (!Array.isArray(l.points) || l.points.length === 0) throw new Error(`${what}: ${id} needs points: [[bar, value], ...]`);
    for (const pt of l.points as unknown[]) {
      if (!Array.isArray(pt) || pt.length !== 2 || typeof pt[0] !== 'number') throw new Error(`${what}: ${id} points are [bar, value] pairs`);
      automation.push({ t: Math.round(pt[0] * STEPS_PER_BAR * 4) / 4, p: id, v: paramValue(id, pt[1]) });
    }
  }
  let tempo: NewSection['tempo'];
  if (typeof s.tempo === 'number') tempo = [{ t: 0, bpm: s.tempo }];
  else if (s.tempo !== undefined) {
    if (!Array.isArray(s.tempo)) throw new Error(`${what}: tempo is a bpm, or [[bar, bpm], ...]`);
    tempo = (s.tempo as unknown[]).map((pt) => {
      if (!Array.isArray(pt) || pt.length !== 2 || typeof pt[0] !== 'number' || typeof pt[1] !== 'number') {
        throw new Error(`${what}: tempo points are [bar, bpm] pairs`);
      }
      if (pt[1] < MIN_TEMPO || pt[1] > MAX_TEMPO) throw new Error(`${what}: tempo ${pt[1]} is outside ${MIN_TEMPO}..${MAX_TEMPO}`);
      return { t: Math.round(pt[0] * STEPS_PER_BAR * 4) / 4, bpm: pt[1] };
    });
  }
  return { name, mode: s.mode, bars, tracks, automation, tempo };
}

/** Per track: the patterns `bars` play, by slot name, and which slot each bar plays. */
function sectionContent(song: Song, from: number, to: number, names: Map<string, string>) {
  const out: Record<string, { patterns: Record<string, unknown>; bars: string }> = {};
  for (const t of TRACK_IDS) {
    const cells = song.arrangement.tracks[t].slice(from, to);
    if (cells.every((c) => c < 0)) continue;
    const patterns: Record<string, unknown> = {};
    const label = (c: number) => names.get(`${t}/${JSON.stringify(song.patterns[t][c])}`) ?? patternName(c);
    for (const c of cells) if (c >= 0) patterns[label(c)] ??= formatPattern(t, song.patterns[t][c]);
    out[t] = { patterns, bars: cells.map((c) => (c < 0 ? '-' : label(c))).join(' ') };
  }
  return out;
}

const round = (x: number, d = 3) => Math.round(x * 10 ** d) / 10 ** d;

/** The automation and tempo points inside bars [from, to), in add_sections form (bars from `from`). */
function sectionCurves(song: Song, from: number, to: number) {
  const a = from * STEPS_PER_BAR;
  const b = to * STEPS_PER_BAR;
  const lanes = new Map<ParamId, [number, unknown][]>();
  for (const e of song.automation) {
    if (e.t < a || e.t >= b) continue;
    let pts = lanes.get(e.p);
    if (!pts) lanes.set(e.p, (pts = []));
    pts.push([round((e.t - a) / STEPS_PER_BAR), describeValue(e.p, e.v)]);
  }
  const tempo = song.tempoMap.filter((p) => p.t >= a && p.t < b).map((p) => [round((p.t - a) / STEPS_PER_BAR), round(p.bpm, 2)]);
  return { automation: [...lanes].map(([param, points]) => ({ param, points })), ...(tempo.length ? { tempo } : {}) };
}

/** Seconds that bars [from, to) take at the tempo track's tempos (or `now` throughout, if it is empty). */
function barSeconds(song: Song, from: number, to: number, now: number): number {
  let sec = 0;
  for (let b = from; b < to; b++) sec += 240 / (song.tempoMap.length ? tempoAt(song.tempoMap, b * STEPS_PER_BAR, song.tempo) : now);
  return sec;
}

/** Hints about a measured section, compared with `ref` (what plays now). */
function levelNotes(l: Levels, ref: Levels | null): string[] {
  const notes: string[] = [];
  if (l.overloaded) notes.push(`it overloads the master limiter (${l.limiterOverDb} dB over): bring levels or distortion down`);
  const heard = (Object.entries(l.devices) as [string, number][]).filter(([, v]) => v > -Infinity);
  if (heard.length) {
    const [top, max] = heard.reduce((m, x) => (x[1] > m[1] ? x : m));
    for (const [d, v] of heard) if (max - v > 18) notes.push(`${d} is ${round(max - v, 1)} dB under ${top}: it may be buried`);
  }
  if (ref && Number.isFinite(ref.rmsDb) && Number.isFinite(l.rmsDb)) {
    const diff = round(l.rmsDb - ref.rmsDb, 1);
    if (diff > 3) notes.push(`${diff} dB louder than what plays now: a jump`);
    if (diff < -6) notes.push(`${-diff} dB quieter than what plays now (fine for a breakdown)`);
  }
  return notes;
}

const showLevels = (l: Levels) => ({
  bars: l.to - l.from,
  seconds: l.seconds,
  peakDb: l.peakDb,
  rmsDb: l.rmsDb,
  limiterOverDb: l.limiterOverDb,
  overloaded: l.overloaded,
  instrumentPeakDb: Object.fromEntries(Object.entries(l.devices).map(([d, v]) => [d, Number.isFinite(v) ? v : 'silent'])),
});

/** The sections of a call, and the patterns it names ("track/name"). */
function readSections(raw: unknown, known: ReadonlyMap<string, AnyPattern>, repeat: Repeat): { list: NewSection[]; named: Map<string, AnyPattern> } {
  if (!Array.isArray(raw)) throw new Error('sections must be a list');
  const named = new Map<string, AnyPattern>();
  return { list: raw.map((s, k) => readSection(s, k, named, known, repeat)), named };
}

/** Per track, the name the agent last gave each pattern (by content). */
function namesByContent(known: ReadonlyMap<string, AnyPattern>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, p] of known) {
    const [track, name] = key.split('/');
    out.set(`${track}/${JSON.stringify(p)}`, name);
  }
  return out;
}

/** A section in the form add_sections takes: its patterns under the names the agent gave them, or p1, p2... */
function formatSection(sec: NewSection, known: Map<string, string>) {
  const patterns: Record<string, Record<string, unknown>> = {};
  const arrangement: Record<string, string> = {};
  for (const t of TRACK_IDS) {
    const cells = sec.tracks[t];
    if (!cells) continue;
    const names = new Map<string, string>();
    const own: Record<string, unknown> = {};
    arrangement[t] = cells
      .map((c) => {
        if (c === null) return '-';
        if (typeof c === 'number') return patternName(c);
        const key = JSON.stringify(c);
        let n = names.get(key);
        if (!n) {
          n = known.get(`${t}/${key}`);
          for (let k = names.size + 1; !n || Object.hasOwn(own, n); k++) n = `p${k}`;
          names.set(key, n);
          own[n] = formatPattern(t, c);
        }
        return n;
      })
      .join(' ');
    if (names.size) patterns[t] = own;
  }
  const params: Record<string, unknown> = {};
  const lanes = new Map<ParamId, [number, unknown][]>();
  for (const e of sec.automation) {
    if (e.t === 0) params[e.p] = describeValue(e.p, e.v);
    else {
      let pts = lanes.get(e.p);
      if (!pts) lanes.set(e.p, (pts = []));
      pts.push([round(e.t / STEPS_PER_BAR), describeValue(e.p, e.v)]);
    }
  }
  const tempo = sec.tempo?.length === 1 && sec.tempo[0].t === 0 ? round(sec.tempo[0].bpm, 2) : sec.tempo?.map((p) => [round(p.t / STEPS_PER_BAR), round(p.bpm, 2)]);
  return {
    name: sec.name,
    mode: sec.mode,
    bars: sec.bars,
    patterns,
    arrangement,
    params,
    automation: [...lanes].map(([param, points]) => ({ param, points })),
    ...(tempo !== undefined ? { tempo } : {}),
  };
}

/**
 * The tools. Sections are numbered from the start of the set and keep their numbers: a rolling
 * set cuts what has played off the song (Actions.playedSections keeps it), so section n of the
 * set is section n - transport.played of the song.
 */
export function agentTools(store: AppStore): Record<string, AgentTool> {
  const { state, actions } = store;
  const song = () => unwrap(state.song);
  const currentBar = () => (state.transport.playing ? state.transport.bar : state.transport.startBar);
  const playingSection = () => sectionAt(song().arrangement, currentBar());
  const number = (i: number) => state.transport.played + i;

  /** The song's index of section `x` of the set, which must still be in the song. */
  const inSong = (x: unknown, what: string) => {
    if (typeof x !== 'number' || !Number.isInteger(x)) throw new Error(`${what}: ${String(x)} is not a section number`);
    const i = x - state.transport.played;
    if (i < 0) throw new Error(`${what}: section ${x} has played and was cut from the set; play it again with add_sections and { "repeat": ${x} }`);
    if (i >= song().arrangement.sections.length) throw new Error(`${what}: there is no section ${x}`);
    return i;
  };
  const played = (n: number) => actions.playedSections().find((p) => p.number === n)?.section;
  const repeat: Repeat = (n) => structuredClone(played(n) ?? sectionAsNew(song(), inSong(n, 'repeat')));
  const known = () => actions.namedPatterns();

  /**
   * Render `list` (in place of section `replaceFrom` on, if given) after what is in the song,
   * offline, and measure it beside the section playing now.
   */
  async function measure(list: NewSection[], replaceFrom?: number) {
    const base = structuredClone(song());
    const arr = base.arrangement;
    const cur = playingSection();
    const from = replaceFrom === undefined ? base : { ...base, ...dropSections(base, replaceFrom) };
    const r = appendSections(from, list);
    const ranges: { from: number; to: number }[] = [];
    let bar = r.firstBar;
    for (const x of list) {
      ranges.push({ from: bar, to: bar + x.bars });
      bar += x.bars;
    }
    const [ref, ...levels] = await analyzeBars(withAppended(from, r), [{ from: cur < 0 ? 0 : arr.sections[cur].start, to: sectionEnd(arr, cur) }, ...ranges]);
    return report(cur < 0 ? 'start' : arr.sections[cur].name, ref, list.map((x) => x.name), levels);
  }

  const report = (playing: string, ref: Levels, names: string[], levels: Levels[]) => ({
    playingNow: { name: playing, ...showLevels(ref) },
    sections: levels.map((l, k) => ({ name: names[k], ...showLevels(l), notes: levelNotes(l, ref) })),
    note: 'Rendered offline from each section\'s first bar with its own settings; knobs the player holds now are not in it.',
  });

  return {
    describe_instrument: () => ({
      tracks: {
        bass1: 'mono bass synth (303 style): notes with accent ^ and slide ~',
        bass2: 'a second mono bass synth, same notation',
        drumA: `drum machine, 808 style; voices ${KIT_VOICES.drumA.join(' ')}`,
        drumB: `drum machine, 909 style; voices ${KIT_VOICES.drumB.join(' ')}`,
        chord: 'polyphonic FM chord synth: one chord per step. With the param chord.arp on (Up, Down, Up-Down, Random) the notes of a chord are struck one at a time instead, walking through the chord and starting over with every new chord; chord.arpRate is how often (1/16: a note for every step with a chord; at the other rates, steps with the same chord that follow each other hold it down and the notes are struck that far apart)',
        pcf: 'pattern-controlled filter: each x opens a filter on the channel pcf.target names',
      },
      chords: CHORD_TYPES.map((c) => c.id),
      params: PARAMS.map((p) => ({
        id: p.id,
        label: p.label,
        kind: p.kind,
        default: p.options ? p.options[p.def] : p.def,
        ...(p.options ? { options: p.options } : {}),
      })),
    }),

    get_session: (args) => {
      const s = song();
      const arr = s.arrangement;
      const cur = playingSection();
      const params: Record<string, unknown> = {};
      for (const spec of PARAMS) {
        const v = state.live[spec.id];
        if (v !== spec.def) params[spec.id] = describeValue(spec.id, v);
      }
      const free: Record<string, number> = {};
      for (const t of TRACK_IDS) {
        free[t] = s.patterns[t].filter((p, i) => isPatternEmpty(p) && i !== s.selected[t] && !arr.tracks[t].includes(i)).length;
      }
      const now = state.transport.tempo;
      // When each section after the playing one starts, if nothing holds playback back.
      const playing = state.transport.playing;
      const left = playing ? sectionEnd(arr, cur) - state.transport.step / STEPS_PER_BAR : 0;
      const held = state.transport.hold && cur >= 0 && arr.sections[cur].mode === 'loop' && !state.transport.advance;
      let t = (left * 240) / now;
      const startsIn: (number | null)[] = arr.sections.map((x, i) => {
        if (!playing || i <= cur || held) return null;
        const at = t;
        t += barSeconds(s, x.start, sectionEnd(arr, i), now);
        return round(at, 1);
      });
      const m = state.meters;
      let shown: Record<string, unknown> = {};
      if (args.section !== undefined) {
        const again = typeof args.section === 'number' ? played(args.section) : undefined;
        if (again) shown = { shownSection: { number: args.section, played: true, ...formatSection(again, namesByContent(known())) } };
        else {
          const i = inSong(args.section, 'section');
          const from = arr.sections[i].start;
          const to = sectionEnd(arr, i);
          shown = { shownSection: { number: args.section, content: sectionContent(s, from, to, namesByContent(known())), curves: sectionCurves(s, from, to) } };
        }
      }
      return {
        name: s.name,
        tempo: round(now, 2),
        songTempo: s.tempo,
        secondsPerBar: round(240 / now, 2),
        playing,
        live: state.transport.live,
        hold: state.transport.hold,
        rolling: state.transport.rolling,
        timing: playing
          ? { barsLeftInPass: round(left, 2), secondsLeftInPass: round((left * 240) / now, 1), ...(held ? { held: 'the playing section repeats until the player presses Next' } : {}) }
          : 'stopped',
        levelsNow: playing
          ? {
              masterPeakDb: Math.max(...m.master.map((x) => (x > 0 ? round(20 * Math.log10(x), 1) : -99))),
              instrumentPeakDb: Object.fromEntries(Object.entries(m.devices).map(([d, x]) => [d, x > 0 ? round(20 * Math.log10(x), 1) : 'silent'])),
            }
          : 'stopped',
        playingSection: cur < 0 ? null : number(cur),
        sections: arr.sections.map((x, i) => ({
          number: number(i),
          name: x.name,
          mode: x.mode,
          bars: sectionEnd(arr, i) - x.start,
          ...(s.tempoMap.length ? { tempoAtStart: round(tempoAt(s.tempoMap, x.start * STEPS_PER_BAR, s.tempo), 2) } : {}),
          state: i < cur ? 'played' : i === cur ? 'playing' : i === cur + 1 ? 'next' : 'queued',
          ...(startsIn[i] !== null ? { startsInSeconds: startsIn[i] } : {}),
        })),
        playedAndCut: state.transport.played,
        params,
        freePatternSlots: free,
        ...shown,
      };
    },

    list_played: () =>
      actions.playedSections().map((p) => ({
        number: p.number,
        name: p.section.name,
        mode: p.section.mode,
        bars: p.section.bars,
        tracks: TRACK_IDS.filter((t) => p.section.tracks[t]?.some((c) => c !== null)).join(' '),
      })),

    check_sections: async (args) => {
      if (args.sections !== undefined) {
        const replaceFrom = args.replaceFrom === undefined ? undefined : inSong(args.replaceFrom, 'replaceFrom');
        return measure(readSections(args.sections, known(), repeat).list, replaceFrom);
      }
      const arr = song().arrangement;
      const cur = playingSection();
      const range = (i: number) => ({ from: i < 0 ? 0 : arr.sections[i].start, to: sectionEnd(arr, i) });
      const picks = Array.isArray(args.existing) ? args.existing.map((x) => inSong(x, 'existing')) : [cur + 1 < arr.sections.length ? cur + 1 : cur];
      const [ref, ...levels] = await analyzeBars(structuredClone(song()), [range(cur), ...picks.map(range)]);
      return report(cur < 0 ? 'start' : arr.sections[cur].name, ref, picks.map((i) => arr.sections[i]?.name ?? 'start'), levels);
    },

    add_sections: async (args) => {
      const { list, named } = readSections(args.sections, known(), repeat);
      const replaceFrom = () => (args.replaceFrom === undefined ? undefined : inSong(args.replaceFrom, 'replaceFrom'));
      let check: Awaited<ReturnType<typeof measure>> | undefined;
      if (args.check === true) {
        check = await measure(list, replaceFrom());
        if (check.sections.some((x) => x.overloaded)) {
          return { added: [], refused: 'a section overloads the master limiter, so nothing was added: bring its levels or distortion down and try again', check };
        }
      }
      // Measuring takes a moment, while playback goes on: the song is read again now.
      const r = actions.appendSections(list, replaceFrom());
      actions.namePatterns(named);
      const arr = song().arrangement;
      const first = arr.sections.length - list.length;
      return {
        added: arr.sections.slice(first).map((x, k) => ({ number: number(first + k), name: x.name, mode: x.mode, bars: sectionEnd(arr, first + k) - x.start })),
        newPatterns: r.patterns.map((w) => `${w.track} ${patternName(w.index)}`),
        note: state.transport.hold
          ? 'The player has Hold on: the playing section repeats until they press Next.'
          : 'Playback moves on into these when the playing section ends its pass.',
        ...(check ? { check } : {}),
      };
    },

    clear_queued: (args) => {
      const n = song().arrangement.sections.length;
      const from = args.from === undefined ? undefined : inSong(args.from, 'from');
      if (from !== undefined && from <= playingSection()) throw new Error(`section ${String(args.from)} has played or is playing; only what is still to come can be taken away`);
      actions.dropPendingSections(from);
      return { removed: n - song().arrangement.sections.length };
    },

    update_section: (args) => {
      const i = inSong(args.section, 'section');
      if (args.mode !== undefined && args.mode !== 'loop' && args.mode !== 'once') throw new Error('mode must be loop or once');
      if (args.name !== undefined && typeof args.name !== 'string') throw new Error('name must be a string');
      actions.updateSection(i, { name: args.name as string | undefined, mode: args.mode as SectionMode | undefined });
      const x = song().arrangement.sections[i];
      return { number: number(i), name: x.name, mode: x.mode };
    },

    new_session: (args) => {
      const tempo = args.tempo;
      if (typeof tempo !== 'number' || tempo < MIN_TEMPO || tempo > MAX_TEMPO) throw new Error(`tempo must be ${MIN_TEMPO} to ${MAX_TEMPO} bpm`);
      if (state.transport.playing) throw new Error('the player is playing; a new session would replace what plays. Add sections instead.');
      actions.startLiveSet(typeof args.name === 'string' ? args.name : 'Live set', tempo);
      return {
        ok: true,
        note: 'Blank rolling set in song mode with Live on: sections that have played are cut from the song as it goes on (list_played, and { "repeat": n } plays one again). Add the first sections, then the player presses Play.',
      };
    },
  };
}
