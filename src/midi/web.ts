/**
 * MIDI from the browser's Web MIDI API (Chrome, Edge, Firefox; not Safari, and so not the iOS
 * app's web view). Every input is listened to, also one plugged in later.
 */
import type { MidiPort } from './index';

export function webMidiPort(): MidiPort | null {
  if (typeof navigator === 'undefined' || typeof navigator.requestMIDIAccess !== 'function') return null;
  return {
    async granted() {
      try {
        const status = await navigator.permissions.query({ name: 'midi' as PermissionName });
        return status.state === 'granted';
      } catch {
        return false; // a browser that cannot say: ask when the user turns MIDI on
      }
    },
    async open(on) {
      const access = await navigator.requestMIDIAccess();
      const listen = () => {
        const names: string[] = [];
        access.inputs.forEach((input) => {
          input.onmidimessage = (e) => {
            if (e.data) on.message(e.data);
          };
          if (input.state === 'connected') names.push(input.name || 'MIDI input');
        });
        on.inputs(names);
      };
      listen();
      access.onstatechange = listen;
      return () => {
        access.onstatechange = null;
        access.inputs.forEach((input) => {
          input.onmidimessage = null;
        });
      };
    },
  };
}
