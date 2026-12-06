/**
 * MIDI control of the app: mappings from a controller's knobs, keys and pads to the controls on
 * screen, made by MIDI learn the way Ableton Live does it. Turn learning on, click a control,
 * then move something on the controller: that message is mapped to that control.
 *
 * What a message does to its control:
 *  - a knob or fader follows a controller (CC) or the pitch wheel over its whole range; a note
 *    throws it between its lowest and highest position;
 *  - a switch (or a choice of two) is flipped by a note, and by a controller each time it is
 *    pressed (its value comes up past the middle); with `follow` it is on while the controller is
 *    in its upper half instead, for a button that latches or a knob;
 *  - a menu follows a controller through its options; a note steps to the next one;
 *  - a transport button or a pattern is worked by a note or by a controller being pressed.
 *
 * A control has one mapping at most; a message may work several controls. The mappings belong
 * to this browser and its controller, not to a song: they are kept in localStorage, and can be
 * saved to a file and loaded from one (for another browser, or another controller's set).
 */
import { batch, createMemo, createRoot } from 'solid-js';
import { createStore } from 'solid-js/store';
import type { AppStore } from '../app/types';
import { paramMax, paramSpec, type ParamId } from '../model/params';
import { parseMidi, parseSource, type MidiEvent } from './message';
import { isMidiTarget, parseTarget, type MidiTarget } from './targets';

export * from './message';
export * from './targets';

export interface MidiMap {
  source: string;
  target: MidiTarget;
  /** A two-state control is on while the controller is in its upper half, rather than flipped by each press. */
  follow?: boolean;
}

/** Where the messages come from: the browser's Web MIDI (web.ts), or a test. */
export interface MidiPort {
  /** Whether the user has already allowed MIDI here, so that opening asks nothing. */
  granted?(): Promise<boolean>;
  /**
   * Start listening on every input. `message` gets each message's bytes; `inputs` the names of
   * the inputs connected, at once and whenever that changes. Resolves to a function that stops it.
   */
  open(on: { message(data: ArrayLike<number>): void; inputs(names: string[]): void }): Promise<() => void>;
}

export type MidiStatus = 'off' | 'asking' | 'on' | 'error';

export interface MidiState {
  /** There is a way to get MIDI here at all. */
  supported: boolean;
  status: MidiStatus;
  error: string | null;
  /** Names of the connected inputs. */
  inputs: string[];
  learning: boolean;
  /** Learning: the control the next message is mapped to. */
  selected: MidiTarget | null;
  maps: MidiMap[];
  /** Learning: the last message heard (`n` counts them, so the same one twice is still news). */
  heard: { source: string; n: number } | null;
}

export interface Midi {
  state: MidiState;
  /** Ask for the inputs and start listening. Safe to call again. */
  connect(): Promise<void>;
  /** Learning on or off. Turning it on connects first, if that is still to do. */
  setLearning(on: boolean): void;
  select(target: MidiTarget | null): void;
  /** The mapping of a control, if it has one (reactive). */
  mapOf(target: MidiTarget): MidiMap | undefined;
  unmap(target: MidiTarget): void;
  clear(): void;
  setFollow(target: MidiTarget, follow: boolean): void;
  /** The mappings as pretty-printed JSON text, for saving to a file. */
  exportText(): string;
  /**
   * Replace the mappings with those of a file saved by exportText, and start listening. Returns
   * how many there are now, or null (and nothing changes) if the text is no such file.
   */
  importText(text: string): number | null;
  /** A message from the controller (the port calls this). */
  receive(data: ArrayLike<number>): void;
  dispose(): void;
}

export interface MidiOptions {
  /** Defaults to none: MIDI is then not supported. */
  port?: MidiPort | null;
  /** Where the mappings are kept. Defaults to window.localStorage when available. */
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
}

export const MIDI_STORAGE_KEY = 'syra.midi';
/** What a file of mappings says it is. */
export const MIDI_FILE_FORMAT = 'syra-midi';
/** How long after a controller's last message its control counts as let go. */
export const MIDI_HAND_MS = 400;

/** A param with two positions: a switch, or a choice of two. */
export function isTwoState(target: MidiTarget): boolean {
  const t = parseTarget(target);
  if (t?.type !== 'param') return false;
  const spec = paramSpec(t.id);
  return spec.kind !== 'knob' && paramMax(spec) === 1;
}

function defaultStorage(): MidiOptions['storage'] {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

/**
 * The mappings in a saved object (`{ maps: [...] }`), without those that cannot be read or name
 * a control that does not exist, and with one per control; null if it holds no list at all.
 */
function mapsFrom(saved: unknown): MidiMap[] | null {
  const list = saved && typeof saved === 'object' ? (saved as { maps?: unknown }).maps : null;
  if (!Array.isArray(list)) return null;
  const maps = new Map<string, MidiMap>();
  for (const m of list as Partial<MidiMap>[]) {
    if (!m || !parseSource(m.source) || !isMidiTarget(m.target)) continue;
    maps.set(m.target, { source: m.source!, target: m.target, ...(m.follow === true ? { follow: true } : {}) });
  }
  return [...maps.values()];
}

function readMaps(storage: MidiOptions['storage']): MidiMap[] {
  try {
    return mapsFrom(JSON.parse(storage?.getItem(MIDI_STORAGE_KEY) ?? 'null')) ?? [];
  } catch {
    return []; // unreadable storage or a corrupt save: start without mappings
  }
}

export function createMidi(store: AppStore, options: MidiOptions = {}): Midi {
  const port = options.port ?? null;
  const storage = 'storage' in options ? options.storage : defaultStorage();

  return createRoot((disposeRoot) => {
    const [state, setState] = createStore<MidiState>({
      supported: port !== null,
      status: 'off',
      error: null,
      inputs: [],
      learning: false,
      selected: null,
      maps: readMaps(storage),
      heard: null,
    });
    const byTarget = createMemo(() => new Map(state.maps.map((m) => [m.target, m])));

    let disposed = false;
    let close: (() => void) | null = null;
    let opening: Promise<void> | null = null;
    /** Where each controller and wheel last was, to tell a press (it came up past the middle). */
    const levels = new Map<string, number>();
    /** Params a controller is moving, each with the timer that lets it go. */
    const hands = new Map<ParamId, ReturnType<typeof setTimeout>>();
    let heard = 0;

    function save() {
      try {
        storage?.setItem(MIDI_STORAGE_KEY, JSON.stringify({ v: 1, maps: state.maps }));
      } catch {
        // Quota exceeded or storage disabled: the mappings last as long as the page.
      }
    }
    function setMaps(maps: MidiMap[]) {
      setState('maps', maps);
      save();
    }

    function connect(): Promise<void> {
      if (!port || disposed || state.status === 'on') return Promise.resolve();
      opening ??= (async () => {
        setState({ status: 'asking', error: null });
        try {
          const stop = await port.open({ message: receive, inputs: (names) => setState('inputs', names) });
          if (disposed) stop();
          else {
            close = stop;
            setState('status', 'on');
          }
        } catch (err) {
          const name = err instanceof Error ? err.name : '';
          setState({
            status: 'error',
            error:
              name === 'SecurityError' || name === 'NotAllowedError'
                ? 'The browser did not allow MIDI. Allow it for this site, then try again.'
                : `MIDI could not start: ${err instanceof Error ? err.message : String(err)}`,
          });
        } finally {
          opening = null;
        }
      })();
      return opening;
    }

    /** A controller moves a knob: one gesture from its first message until it has been still a while. */
    function turn(id: ParamId, value: number) {
      const timer = hands.get(id);
      if (timer === undefined) store.actions.beginGesture(id);
      else clearTimeout(timer);
      store.actions.setParam(id, value);
      hands.set(
        id,
        setTimeout(() => {
          hands.delete(id);
          store.actions.endGesture(id);
        }, MIDI_HAND_MS),
      );
    }

    function apply(map: MidiMap, ev: MidiEvent, pressed: boolean) {
      const t = parseTarget(map.target);
      if (!t) return;
      if (t.type === 'action') {
        if (!pressed) return;
        const { actions } = store;
        const transport = store.state.transport;
        if (t.action === 'play') actions.togglePlay();
        else if (t.action === 'pattern-mode') actions.setMode('pattern');
        else if (t.action === 'song-mode') actions.setMode('song');
        else if (t.action === 'record') actions.setRecording(!transport.recording);
        else actions.setLive(!transport.live);
        return;
      }
      if (t.type === 'pattern') {
        if (pressed) store.actions.selectPattern(t.track, t.index);
        return;
      }
      const spec = paramSpec(t.id);
      const max = paramMax(spec);
      const now = store.state.live[t.id] ?? spec.def;
      if (spec.kind === 'knob') {
        if (ev.kind !== 'note') turn(t.id, ev.value * max);
        else if (pressed) store.actions.setParam(t.id, now > 0 ? 0 : max);
        return;
      }
      if (max === 1) {
        if (ev.kind !== 'note' && map.follow) store.actions.setParam(t.id, ev.on ? 1 : 0);
        else if (pressed) store.actions.setParam(t.id, Math.round(now) === 1 ? 0 : 1);
        return;
      }
      if (ev.kind !== 'note') store.actions.setParam(t.id, Math.round(ev.value * max));
      else if (pressed) store.actions.setParam(t.id, (Math.round(now) + 1) % (max + 1));
    }

    function receive(data: ArrayLike<number>) {
      if (disposed) return;
      const ev = parseMidi(data);
      if (!ev) return;
      let pressed = ev.on;
      if (ev.kind !== 'note') {
        pressed = ev.on && (levels.get(ev.source) ?? 0) < 0.5;
        levels.set(ev.source, ev.value);
      }
      if (state.learning) {
        // A key let go says nothing new: the mapping was made when it went down.
        if (ev.kind === 'note' && !ev.on) return;
        batch(() => {
          setState('heard', { source: ev.source, n: ++heard });
          const target = state.selected;
          if (target && byTarget().get(target)?.source !== ev.source) {
            setMaps([...state.maps.filter((m) => m.target !== target), { source: ev.source, target }]);
          }
        });
        return;
      }
      for (const map of state.maps) if (map.source === ev.source) apply(map, ev, pressed);
    }

    function letGoAll() {
      for (const [id, timer] of hands) {
        clearTimeout(timer);
        store.actions.endGesture(id);
      }
      hands.clear();
    }

    // Mappings from an earlier visit work at once, if MIDI was allowed then.
    if (port && state.maps.length > 0) {
      void (async () => {
        if ((await port.granted?.().catch(() => false)) && !disposed) void connect();
      })();
    }

    return {
      state,
      connect,
      setLearning(on) {
        if (!port || on === state.learning) return;
        if (on) letGoAll();
        setState({ learning: on, selected: null, heard: null });
        if (on) void connect();
      },
      select: (target) => setState('selected', target && isMidiTarget(target) ? target : null),
      mapOf: (target) => byTarget().get(target),
      unmap: (target) => {
        if (byTarget().has(target)) setMaps(state.maps.filter((m) => m.target !== target));
      },
      clear: () => {
        if (state.maps.length > 0) setMaps([]);
      },
      setFollow: (target, follow) => {
        if (!byTarget().has(target)) return;
        setMaps(state.maps.map((m) => (m.target !== target ? m : follow ? { ...m, follow: true } : { source: m.source, target: m.target })));
      },
      exportText: () => `${JSON.stringify({ format: MIDI_FILE_FORMAT, version: 1, maps: state.maps }, null, 2)}\n`,
      importText(text) {
        let maps: MidiMap[] | null = null;
        try {
          const file: unknown = JSON.parse(text);
          if (file && typeof file === 'object' && (file as { format?: unknown }).format === MIDI_FILE_FORMAT) maps = mapsFrom(file);
        } catch {
          // not JSON: no file of ours
        }
        if (!maps) return null;
        letGoAll();
        batch(() => {
          setMaps(maps);
          if (state.selected && !byTarget().has(state.selected)) setState('selected', null);
        });
        if (maps.length > 0) void connect();
        return maps.length;
      },
      receive,
      dispose() {
        disposed = true;
        letGoAll();
        close?.();
        close = null;
        disposeRoot();
      },
    };
  });
}
