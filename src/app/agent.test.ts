import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { unwrap } from 'solid-js/store';
import { createAppStore } from './index';
import { FakeEngine, MemoryStorage } from './fakeEngine';
import { agentTools } from './agent';
import { songProblems } from '../model/serialize';

function setup() {
  const engine = new FakeEngine();
  const store = createAppStore(engine, { storage: new MemoryStorage(), hash: '' });
  return { engine, store, tools: agentTools(store) };
}

const groove = {
  name: 'Groove',
  mode: 'loop',
  bars: 4,
  patterns: {
    drumB: { k: { bd: 'x...x...x...x...', oh: '..x...x...x...x.' }, f: { bd: 'x...x...x...x...', sd: '............xxxx' } },
    bass1: { r: 'A1^ - A1 - C2~ D2 - A1 - - A1 - G1 - A1 -' },
  },
  arrangement: { drumB: 'k k k f', bass1: 'r' },
  params: { 'bass1.cutoff': 0.4, 'bass1.wave': 'square' },
};

describe('agent tools', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('start a set, add sections in notation, and read back what plays in the same notation', () => {
    const { store, tools } = setup();
    tools.new_session({ name: 'Friday', tempo: 132 });
    const added = tools.add_sections({
      sections: [
        { name: 'Build', mode: 'once', bars: 2, patterns: { drumB: { b: { bd: 'x...x...x...x...' } } }, arrangement: { drumB: 'b' }, automation: [{ param: 'bass1.cutoff', points: [[0, 0.1], [1.5, 0.4]] }] },
        groove,
        // Names from earlier sections of the call carry over.
        { name: 'Groove again', mode: 'loop', bars: 2, arrangement: { drumB: 'b k' } },
      ],
    }) as { added: { index: number; start: number; bars: number }[] };
    expect(added.added.map((x) => [x.index, x.start, x.bars])).toEqual([[0, 0, 2], [1, 2, 4], [2, 6, 2]]);
    const drumB = store.state.song.arrangement.tracks.drumB;
    expect(drumB.slice(6)).toEqual([drumB[0], drumB[2]]);
    expect(songProblems(unwrap(store.state.song))).toEqual([]);

    const session = tools.get_session({ section: 1 }) as {
      tempo: number;
      sections: { name: string; state: string }[];
      content: Record<string, { patterns: Record<string, unknown>; bars: string }>;
    };
    expect(session.tempo).toBe(132);
    expect(session.sections.map((x) => [x.name, x.state])).toEqual([['Build', 'playing'], ['Groove', 'next'], ['Groove again', 'queued']]);
    // The patterns come back under their slot names, written as they were given.
    const drums = session.content.drumB;
    expect(Object.values(drums.patterns)).toEqual([groove.patterns.drumB.k, groove.patterns.drumB.f]);
    expect(drums.bars.split(' ').map((n) => Object.keys(drums.patterns).indexOf(n))).toEqual([0, 0, 0, 1]);
    expect(Object.values(session.content.bass1.patterns)).toEqual([groove.patterns.bass1.r]);
    // Params at a section's start: the first section's set where the song starts.
    expect(store.state.song.params['bass1.cutoff']).toBe(0.1);
    expect(store.state.song.automation.some((e) => e.p === 'bass1.wave' && e.v === 1 && e.t === 32)).toBe(true);
  });

  it('a section can set the tempo or ramp it', () => {
    const { store, tools } = setup();
    tools.new_session({ tempo: 130 });
    tools.add_sections({ sections: [groove, { ...groove, name: 'Faster', tempo: [[0, 130], [2, 136]] }, { ...groove, name: 'Fast', tempo: 136 }] });
    expect(unwrap(store.state.song.tempoMap)).toEqual([{ t: 0, bpm: 130 }, { t: 64, bpm: 130 }, { t: 96, bpm: 136 }, { t: 128, bpm: 136 }]);
    const s = tools.get_session({}) as { sections: { name: string; tempoAtStart: number }[] };
    expect(s.sections.map((x) => x.tempoAtStart)).toEqual([130, 130, 136]);
    expect(songProblems(unwrap(store.state.song))).toEqual([]);
    expect(() => tools.add_sections({ sections: [{ ...groove, tempo: 400 }] })).not.toThrow();
    expect(() => tools.add_sections({ sections: [{ ...groove, tempo: [[0, 900]] }] })).toThrow(/outside 40..250/);
  });

  it('a later section can play patterns already in the song by slot name', () => {
    const { store, tools } = setup();
    tools.new_session({ tempo: 130 });
    tools.add_sections({ sections: [groove] });
    const slot = (tools.get_session({}) as { content: { bass1: { bars: string } } }).content.bass1.bars.split(' ')[0];
    tools.add_sections({ sections: [{ name: 'Bass only', mode: 'loop', bars: 2, arrangement: { bass1: slot } }] });
    const arr = store.state.song.arrangement;
    expect(arr.tracks.bass1.slice(4)).toEqual([arr.tracks.bass1[0], arr.tracks.bass1[0]]);
    expect(arr.tracks.drumB.slice(4)).toEqual([-1, -1]);
  });

  it('tells the agent what is wrong with a call', () => {
    const { store, tools } = setup();
    tools.new_session({ tempo: 130 });
    const bad = (s: object) => () => tools.add_sections({ sections: [{ name: 'X', mode: 'loop', bars: 2, ...s }] });
    expect(bad({ patterns: { bass1: { r: 'A1 Q2' } }, arrangement: { bass1: 'r' } })).toThrow(/bass1 pattern r: bad bass token Q2/);
    expect(bad({ patterns: { bass1: { r: 'A1' } } })).toThrow(/no arrangement line/);
    expect(bad({ arrangement: { bass1: 'zz' } })).toThrow(/plays zz, which is neither/);
    expect(bad({ params: { 'bass1.wave': 'sine' } })).toThrow(/no option sine \(options: saw, square\)/);
    expect(bad({ mode: 'sometimes' })).toThrow(/mode must be loop or once/);
    expect(() => tools.get_session({ section: 5 })).toThrow(/no section 5/);
    expect(store.state.song.arrangement.sections).toEqual([]);
  });

  it('timing and curves: when the queued sections start, and the playing section\'s automation in the form it was given', async () => {
    const { engine, store, tools } = setup();
    tools.new_session({ tempo: 120 });
    tools.add_sections({
      sections: [
        { ...groove, automation: [{ param: 'delay.feedback', points: [[0, 0.2], [2, 0.6], [3.5, 0.2]] }] },
        { name: 'B', mode: 'loop', bars: 2, arrangement: { bass1: 'r' }, patterns: { bass1: { r: 'A1' } } },
      ],
    });
    await store.actions.startAudio();
    store.actions.play();
    engine.emitPosition(24, { mode: 'song', tempo: 120 });
    const s = tools.get_session({}) as {
      timing: { barsLeftInPass: number; secondsLeftInPass: number };
      sections: { startsInSeconds?: number }[];
      curves: { automation: { param: string; points: [number, unknown][] }[] };
    };
    // Bar 1.5 of a 4-bar section at 2 s a bar.
    expect(s.timing).toEqual({ barsLeftInPass: 2.5, secondsLeftInPass: 5 });
    expect(s.sections.map((x) => x.startsInSeconds)).toEqual([undefined, 5]);
    const fb = s.curves.automation.find((l) => l.param === 'delay.feedback');
    expect(fb?.points).toEqual([[0, 0.2], [2, 0.6], [3.5, 0.2]]);
    // Hold keeps the loop: nothing can say when B starts.
    store.actions.setHold(true);
    expect((tools.get_session({}) as { sections: { startsInSeconds?: number }[] }).sections[1].startsInSeconds).toBeUndefined();
  });

  it('what is queued can be replaced in part, renamed, switched between loop and once, or taken away', async () => {
    const { engine, store, tools } = setup();
    tools.new_session({ tempo: 120 });
    const one = (name: string) => ({ name, mode: 'loop', bars: 1, patterns: { bass1: { r: 'A1 C2' } }, arrangement: { bass1: 'r' } });
    tools.add_sections({ sections: [one('A'), one('B'), one('C')] });
    await store.actions.startAudio();
    store.actions.play();
    engine.emitPosition(0, { mode: 'song' });
    const names = () => store.state.song.arrangement.sections.map((x) => `${x.name}:${x.mode}`);

    tools.add_sections({ replaceFrom: 2, sections: [one('C2'), one('D')] });
    expect(names()).toEqual(['A:loop', 'B:loop', 'C2:loop', 'D:loop']);
    expect(() => tools.add_sections({ replaceFrom: 0, sections: [one('X')] })).toThrow(/not one that is still to come/);

    tools.update_section({ index: 0, mode: 'once', name: 'Intro' });
    expect(names()[0]).toBe('Intro:once');
    tools.clear_queued({ from: 3 });
    expect(names()).toEqual(['Intro:once', 'B:loop', 'C2:loop']);
    expect(() => tools.clear_queued({ from: 0 })).toThrow(/has played or is playing/);
    store.actions.undo();
    expect(names()).toHaveLength(4);
  });

  it('check_sections measures sections offline without changing anything', async () => {
    // The measuring fetches the engine's module, as the page does: here it comes from disk.
    const module = readFileSync(fileURLToPath(new URL('../engine/wasm/syra_engine.wasm', import.meta.url)));
    vi.stubGlobal('fetch', async () => new Response(module));
    const { store, tools } = setup();
    tools.new_session({ tempo: 130 });
    tools.add_sections({ sections: [groove] });
    const before = structuredClone(unwrap(store.state.song));
    const loud = { ...groove, name: 'Loud', bars: 2, arrangement: { drumB: 'k f', bass1: 'r' }, params: { ...groove.params, 'drumB.level': 1, 'bass1.level': 0.05 } };
    const r = (await tools.check_sections({ sections: [loud] })) as {
      playingNow: { rmsDb: number };
      sections: { name: string; instrumentPeakDb: Record<string, number | string>; notes: string[] }[];
    };
    expect(r.sections[0].name).toBe('Loud');
    expect(r.sections[0].instrumentPeakDb.chord).toBe('silent');
    expect(r.sections[0].instrumentPeakDb.drumB).toBeGreaterThan(r.playingNow.rmsDb);
    expect(r.sections[0].notes.some((n) => /bass1 is .* dB under drumB/.test(n))).toBe(true);
    expect(unwrap(store.state.song)).toEqual(before);
  });
});
