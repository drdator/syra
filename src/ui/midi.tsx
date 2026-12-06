/**
 * MIDI learn on screen (desktop only): the header's MIDI button, the mark every mappable control
 * wears while learning, and the dock along the bottom that says what to do and lists the mappings.
 *
 * While learning, a click on a control does not work it: it picks it, and the next message from
 * the controller is mapped to it. The controls carry their target in `data-param` (params) or
 * `data-midi` (transport buttons, patterns); the dock catches the clicks before they get there.
 */
import { For, Show, createContext, createSignal, onCleanup, onMount, useContext } from 'solid-js';
import { nativeHost } from '../engine/native';
import { isTwoState, parseTarget, sourceShort, sourceText, type Midi, type MidiAction, type MidiTarget } from '../midi';
import { webMidiPort } from '../midi/web';
import type { MidiPort } from '../midi';
import { patternName } from '../model/ids';
import { TRACK_LABELS, useParamText } from './ctx';
import { isTyping } from './format';
import { MidiIcon } from './icons';

const MidiContext = createContext<Midi>();

export const MidiProvider = MidiContext.Provider;

/** The app's MIDI, or nothing where a part of the UI is shown on its own. */
export function useMidi(): Midi | undefined {
  return useContext(MidiContext);
}

/** The layouts for a phone (the same queries as in styles.css): MIDI is not offered there. */
const PHONE_LAYOUTS = '(orientation: landscape) and (max-height: 500px), (orientation: portrait) and (max-width: 600px)';

/**
 * The browser's MIDI on a desktop: not in the iOS app, and not on a device without a mouse or
 * trackpad (a phone, a tablet), where a controller on the desk is not how the app is played.
 */
export function desktopMidiPort(): MidiPort | null {
  if (typeof window === 'undefined' || nativeHost()) return null;
  if (!window.matchMedia?.('(any-pointer: fine)').matches) return null;
  return webMidiPort();
}

const ACTION_NAMES: Record<MidiAction, string> = {
  play: 'Play / Stop',
  'pattern-mode': 'Pattern mode',
  'song-mode': 'Song mode',
  record: 'Rec',
  live: 'Live',
};

/** What controls are called in the dock. */
function useTargetName() {
  const names = useParamText();
  return (target: MidiTarget) => {
    const t = parseTarget(target);
    if (!t) return target;
    if (t.type === 'param') return names.name(t.id);
    if (t.type === 'action') return ACTION_NAMES[t.action];
    return `${TRACK_LABELS[t.track]} pattern ${patternName(t.index)}`;
  };
}

/**
 * The mark of a mappable control, shown while learning: a tint over the control, its mapping if
 * it has one, and a frame when it is the one picked. It is put inside the control's element
 * (which must be positioned) and takes no clicks itself.
 */
export function MidiTag(props: { target: MidiTarget }) {
  const midi = useMidi();
  if (!midi) return null;
  const map = () => midi.mapOf(props.target);
  return (
    <Show when={midi.state.learning}>
      <span class="midi-tag" classList={{ mapped: !!map(), sel: midi.state.selected === props.target }} aria-hidden="true">
        <Show when={map()}>{(m) => <b>{sourceShort(m().source)}</b>}</Show>
      </span>
    </Show>
  );
}

/** The header's button: MIDI learn on and off. Absent where there is no MIDI. */
export function MidiButton() {
  const midi = useMidi();
  return (
    <Show when={midi?.state.supported ? midi : undefined}>
      {(m) => (
        <button
          type="button"
          class="bar-button midi-button"
          classList={{ on: m().state.learning }}
          data-action="midi-learn"
          aria-pressed={m().state.learning}
          title={
            m().state.learning
              ? 'Leave MIDI learn (Esc)'
              : 'MIDI learn: map the knobs, switches and pattern buttons to a MIDI controller'
          }
          onClick={() => m().setLearning(!m().state.learning)}
        >
          <MidiIcon class="bar-icon" />
          <span class="bar-label">MIDI</span>
        </button>
      )}
    </Show>
  );
}

/** The element a click or key press is meant for, if it is a mappable control. */
function controlOf(e: Event): HTMLElement | null {
  const el = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-midi], [data-param]') : null;
  return el && !el.closest('.midi-dock') ? el : null;
}

const targetOf = (el: HTMLElement) => (el.dataset.midi ?? el.dataset.param) as MidiTarget;

/** The dock, with what it does to the page while it is there. Shown while learning. */
function Dock(props: { midi: Midi }) {
  const midi = props.midi;
  const state = midi.state;
  const name = useTargetName();
  const [listOpen, setListOpen] = createSignal(false);
  const selectedMap = () => (state.selected ? midi.mapOf(state.selected) : undefined);

  onMount(() => {
    // A click on a control picks it and goes no further: the control is not worked.
    const pick = (e: Event) => {
      const el = controlOf(e);
      if (!el) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.type === 'pointerdown' || e.type === 'click') midi.select(targetOf(el));
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        midi.setLearning(false);
        return;
      }
      if (isTyping(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected) {
        e.preventDefault();
        e.stopPropagation();
        midi.unmap(state.selected);
        return;
      }
      // On a focused control Enter and Space pick it, and its other keys rest (Tab moves on).
      const el = controlOf(e);
      if (!el || e.key === 'Tab') return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Enter' || e.key === ' ') midi.select(targetOf(el));
    };
    const stopKey = (e: KeyboardEvent) => {
      if (controlOf(e) && e.key !== 'Tab') {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const types = ['pointerdown', 'mousedown', 'click', 'dblclick', 'contextmenu', 'wheel'] as const;
    for (const type of types) window.addEventListener(type, pick, { capture: true, passive: false });
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', stopKey, true);
    // On a phone's layout there is no MIDI: learning ends when the window becomes one.
    const phone = window.matchMedia?.(PHONE_LAYOUTS);
    const onPhone = () => {
      if (phone?.matches) midi.setLearning(false);
    };
    phone?.addEventListener('change', onPhone);
    onCleanup(() => {
      for (const type of types) window.removeEventListener(type, pick, { capture: true });
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keyup', stopKey, true);
      phone?.removeEventListener('change', onPhone);
    });
  });

  const device = () => {
    if (state.status === 'asking') return 'Waiting for the browser to allow MIDI…';
    if (state.status === 'error') return state.error ?? 'MIDI could not start.';
    if (state.status !== 'on') return 'MIDI is off.';
    if (state.inputs.length === 0) return 'No MIDI controller found. Plug one in.';
    return state.inputs.join(', ');
  };

  return (
    <section class="midi-dock" role="region" aria-label="MIDI learn">
      <div class="midi-row">
        <b class="midi-title">MIDI learn</b>
        <span class="midi-device" classList={{ ok: state.status === 'on' && state.inputs.length > 0, bad: state.status === 'error' }} role="status">
          <i class="midi-lamp" aria-hidden="true" />
          {device()}
        </span>
        <Show when={state.status === 'error'}>
          <button type="button" class="tool" onClick={() => void midi.connect()}>
            Try again
          </button>
        </Show>
        <span class="midi-now" role="status" aria-live="polite">
          <Show
            when={state.selected}
            fallback={
              <>
                Click a knob, fader, switch or pattern button, then move a control on your controller.
                <Show when={state.heard}>{(h) => <em class="midi-heard"> Heard {sourceText(h().source)}.</em>}</Show>
              </>
            }
          >
            {(target) => (
              <>
                <b>{name(target())}</b>
                <Show when={selectedMap()} fallback={<> — move a knob or press a key or pad on your controller.</>}>
                  {(m) => <> is mapped to {sourceText(m().source)}.</>}
                </Show>
              </>
            )}
          </Show>
        </span>
        <Show when={selectedMap()}>
          {(m) => (
            <button type="button" class="tool" data-action="midi-unmap" title="Remove this mapping (Delete)" onClick={() => midi.unmap(m().target)}>
              Remove
            </button>
          )}
        </Show>
        <button
          type="button"
          class="tool"
          data-action="midi-list"
          aria-expanded={listOpen()}
          disabled={state.maps.length === 0}
          onClick={() => setListOpen(!listOpen())}
        >
          Mappings ({state.maps.length})
        </button>
        <button type="button" class="tool midi-done" data-action="midi-done" title="Leave MIDI learn (Esc)" onClick={() => midi.setLearning(false)}>
          Done
        </button>
      </div>
      <Show when={listOpen() && state.maps.length > 0}>
        <ul class="midi-list" aria-label="Mappings">
          <For each={state.maps}>
            {(m) => (
              <li classList={{ sel: state.selected === m.target }}>
                <button type="button" class="midi-pick" title="Pick this control" onClick={() => midi.select(m.target)}>
                  <span class="midi-source">{sourceText(m.source)}</span>
                  <span class="midi-target">{name(m.target)}</span>
                </button>
                <Show when={isTwoState(m.target) && !m.source.startsWith('note:')}>
                  <button
                    type="button"
                    class="tool"
                    aria-pressed={!!m.follow}
                    title={
                      m.follow
                        ? 'The switch is on while the controller is in its upper half. Click to have each press flip it instead.'
                        : 'Each press of the controller flips the switch. Click to have the switch follow the controller instead (for a button that latches, or a knob).'
                    }
                    onClick={() => midi.setFollow(m.target, !m.follow)}
                  >
                    {m.follow ? 'Follows' : 'Flips'}
                  </button>
                </Show>
                <button type="button" class="tool" aria-label={`Remove the mapping of ${name(m.target)}`} title="Remove this mapping" onClick={() => midi.unmap(m.target)}>
                  Remove
                </button>
              </li>
            )}
          </For>
          <li class="midi-all">
            <button type="button" class="tool" data-action="midi-clear" onClick={() => midi.clear()}>
              Remove all
            </button>
          </li>
        </ul>
      </Show>
    </section>
  );
}

export function MidiDock() {
  const midi = useMidi();
  return <Show when={midi?.state.learning ? midi : undefined}>{(m) => <Dock midi={m()} />}</Show>;
}
