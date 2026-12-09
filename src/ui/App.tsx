import '@fontsource-variable/archivo/wdth.css';
import './styles.css';
import { Show, onCleanup, onMount } from 'solid-js';
import type { AppStore } from '../app/types';
import { createMidi, type Midi } from '../midi';
import { ParamMenu } from './controls/paramMenu';
import { StoreProvider } from './ctx';
import { cameraSide, watchCameraSide } from './cameraSide';
import { closeEditorsFull, closeEditorsFullOutsidePhoneLayout, editorsFull } from './editorFull';
import { watchPhoneLayout } from './phoneLayout';
import { isTyping } from './format';
import { AudioAlert, Header } from './Header';
import { Arrangement } from './modules/Arrangement';
import { BassModule } from './modules/BassModule';
import { ChordModule } from './modules/ChordModule';
import { DrumModule } from './modules/DrumModule';
import { EffectsPanel, FilterModule } from './modules/FxRack';
import { MixerPanel } from './modules/Mixer';
import { MidiDock, MidiProvider, desktopMidiPort } from './midi';
import { MobileTabs } from './MobileTabs';
import { ZoomHint } from './ZoomHint';
import { watchSettingsKeys } from './settingsClip';
import { saveSong } from './songFile';

/**
 * Space pressed where it means play/stop: everywhere but in a text field. That includes a menu
 * (a native select) that has the focus, as one does after something was picked in it: Space
 * would open it again. The arrow keys still open or turn it.
 */
function isTransportSpace(e: KeyboardEvent): boolean {
  if (!(e.key === ' ' || e.code === 'Space') || e.metaKey || e.ctrlKey || e.altKey) return false;
  return !isTyping(e);
}

/** Shared paint for every knob cap (referenced from the stylesheet), defined once. */
function KnobDefs() {
  return (
    <svg class="visually-hidden" width="0" height="0" aria-hidden="true">
      <defs>
        <linearGradient id="knob-cap-paint" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#4b4f55" />
          <stop offset="1" stop-color="#2b2d31" />
        </linearGradient>
      </defs>
    </svg>
  );
}

export function App(props: { store: AppStore; midi?: Midi }) {
  const store = props.store;
  // MIDI is the app's own unless one is handed in (a test's, with a controller it plays itself).
  const ownMidi = props.midi ? null : createMidi(store, { port: desktopMidiPort() });
  const midi = props.midi ?? ownMidi!;
  onCleanup(() => ownMidi?.dispose());

  onMount(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.altKey && e.key.toLowerCase() === 'z') {
        if (isTyping(e)) return;
        e.preventDefault();
        if (e.shiftKey) store.actions.redo();
        else store.actions.undo();
        return;
      }
      if (mod && !e.altKey && e.key.toLowerCase() === 's') {
        // In a text field too: it is the song that is saved, and the browser would save the page.
        e.preventDefault();
        if (!e.repeat) void saveSong(store, e.shiftKey);
        return;
      }
      if (mod && !e.altKey && e.key.toLowerCase() === 'y') {
        if (isTyping(e)) return;
        e.preventDefault();
        store.actions.redo();
        return;
      }
      if (e.key === 'Escape' && editorsFull() && !e.defaultPrevented) {
        closeEditorsFull();
        return;
      }
      if (isTransportSpace(e)) {
        // A control that used Space itself (an arrangement cell) has already handled it.
        if (e.defaultPrevented) return;
        e.preventDefault();
        if (!e.repeat) store.actions.togglePlay();
      }
    };
    // Space is the transport key everywhere outside text fields. A focused button would also
    // "click" on Space, and a focused menu would open; browsers disagree on whether cancelling
    // keydown stops that (Firefox clicks on keyup regardless), so the keyup is cancelled too.
    // Otherwise Space on a focused Play button would toggle twice.
    const onKeyUp = (e: KeyboardEvent) => {
      if (isTransportSpace(e)) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    const stopWatchingLayout = closeEditorsFullOutsidePhoneLayout();
    const stopWatchingPhone = watchPhoneLayout();
    const stopWatchingCamera = watchCameraSide();
    const stopWatchingSettingsKeys = watchSettingsKeys(store);
    onCleanup(() => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
      stopWatchingLayout();
      stopWatchingPhone();
      stopWatchingCamera();
      stopWatchingSettingsKeys();
    });
  });

  return (
    <StoreProvider value={store}>
      <MidiProvider value={midi}>
        <div
          class="syra"
          classList={{
            'is-song': store.state.transport.mode === 'song',
            'is-playing': store.state.transport.playing,
            'midi-learning': midi.state.learning,
          }}
          data-camera={cameraSide() ?? undefined}
        >
          <KnobDefs />
          <Header />
          <AudioAlert />
          <ZoomHint />
          <p class="rotate-hint">Turn your phone sideways: one instrument per screen, a tab for each.</p>
          <MobileTabs />
          <main class="rack">
            <Arrangement />
            <MixerPanel />
            <div class="rack-grid">
              <BassModule device="bass1" />
              <BassModule device="bass2" />
              <DrumModule device="drumA" />
              <DrumModule device="drumB" />
              <ChordModule />
              <DrumModule device="sampler" />
              <div class="rack-stack">
                <FilterModule />
                <EffectsPanel />
              </div>
            </div>
          </main>
          <ParamMenu />
          <MidiDock />
          <Show when={store.state.notice}>
            {(n) => (
              <div class={`toast toast-${n().kind}`} role={n().kind === 'error' ? 'alert' : 'status'} aria-live="polite">
                {n().text}
              </div>
            )}
          </Show>
        </div>
      </MidiProvider>
    </StoreProvider>
  );
}
