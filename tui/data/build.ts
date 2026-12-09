/**
 * The data the terminal app (tui/) takes from the web app's model, so that both name, range and
 * fill their controls from one place: the parameter registry, the presets, the chord types, the
 * drum voices and the demo songs. `npm run tui:data` writes it to tui/data/*.json, which are
 * checked in and built into the program; a test (src/model/tuiData.test.ts) fails when they are
 * out of date.
 */
import { CHORD_MODES, CHORD_TYPES } from '../../src/model/chords';
import { createDemoSong, DEMO_SONGS } from '../../src/model/demo';
import { emptyPattern } from '../../src/model/factory';
import { DEVICE_IDS, KIT_VOICE_PARAMS, KIT_VOICES, TRACK_IDS, VOICE_LABELS } from '../../src/model/ids';
import { PARAMS, paramSpec } from '../../src/model/params';
import { PRESETS } from '../../src/model/presets';
import type { Song } from '../../src/model/types';
import { formatParam, paramLabel } from '../../src/ui/format';

/** Values every readout is checked at (the terminal app has its own copy of formatParam). */
function samples(kind: string, max: number): number[] {
  if (kind === 'switch') return [0, 1];
  if (kind === 'select') return Array.from({ length: max + 1 }, (_, i) => i);
  return [0, 0.01, 0.1, 0.25, 0.33, 0.49, 0.5, 0.51, 0.6, 0.75, 0.9, 0.99, 1];
}

export function buildTuiData(): Record<string, string> {
  const model = {
    params: PARAMS.map((p) => ({
      id: p.id,
      label: p.label,
      kind: p.kind,
      def: p.def,
      ...(p.options ? { options: p.options } : {}),
      ...(p.bipolar ? { bipolar: true } : {}),
    })),
    chordTypes: CHORD_TYPES.map((c) => ({ name: c.name, short: c.short })),
    chordModes: CHORD_MODES.map((m) => ({ name: m.name, select: m.select, options: m.options, bright: m.bright })),
    kits: Object.fromEntries(
      (['drumA', 'drumB', 'sampler'] as const).map((kit) => [
        kit,
        KIT_VOICES[kit].map((v) => ({
          id: v,
          name: VOICE_LABELS[v],
          params: (KIT_VOICE_PARAMS[kit] as Record<string, readonly string[]>)[v],
        })),
      ]),
    ),
    presets: Object.fromEntries(DEVICE_IDS.map((d) => [d, PRESETS[d].map((p) => ({ name: p.name, ...(p.group ? { group: p.group } : {}), values: p.values }))])),
    demos: DEMO_SONGS.map((d) => ({ id: d.id, name: d.name })),
  };

  const readouts: Record<string, [number, string, string][]> = {};
  for (const p of PARAMS) {
    const max = p.kind === 'select' ? (p.options?.length ?? 1) - 1 : 1;
    readouts[p.id] = samples(paramSpec(p.id).kind, max).flatMap((v) =>
      (p.id.startsWith('chord.') ? [0, 1] : [0]).map((mode): [number, string, string] => [v, formatParam(p.id, v, mode), paramLabel(p.id, mode)]),
    );
  }

  const files: Record<string, string> = {
    'model.json': JSON.stringify(model, null, 1) + '\n',
    'readouts.json': JSON.stringify(readouts) + '\n',
  };
  for (const d of DEMO_SONGS) files[`demo-${d.id}.json`] = JSON.stringify(sparse(createDemoSong(d.id))) + '\n';
  return files;
}

/**
 * A song with null in place of every empty pattern, which is most of them: a fifth of the size,
 * and still a song file (whoever reads one takes anything that is not a pattern for an empty one).
 */
function sparse(song: Song): unknown {
  const patterns: Record<string, unknown[]> = {};
  for (const t of TRACK_IDS) {
    const empty = JSON.stringify(emptyPattern(t));
    patterns[t] = song.patterns[t].map((p) => (JSON.stringify(p) === empty ? null : p));
  }
  return { ...song, patterns };
}
