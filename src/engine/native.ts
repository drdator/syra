/**
 * The bridge to the iOS app (ios/), which shows this web UI in a web view and does natively what
 * a web view cannot or should not: the audio engine, saving files, the clipboard.
 *
 *   web -> app   window.webkit.messageHandlers.syraEngine.postMessage('<one ToWorklet as JSON>')
 *                window.webkit.messageHandlers.syraHost.postMessage(<HostMessage>)
 *   app -> web   window.__syraNative.events([...FromWorklet])     the engine's reports
 *                window.__syraNative.started(error?)              the answer to { op: 'start' }
 *                window.__syraNative.asleep()                     the app stopped the audio output
 */
import type { FromWorklet } from './protocol';

/** Messages for the app itself rather than the engine. */
export type HostMessage =
  /** Make the engine; answered with __syraNative.started(). The audio output stays off until
   *  the first `wake`. */
  | { op: 'start' }
  /** Nothing sounds: the audio output may stop. */
  | { op: 'rest' }
  /** A sound is coming: start the audio output again. */
  | { op: 'wake' }
  /** A file for the user, in pieces: begin, any number of base64 pieces, then show the share sheet. */
  | { op: 'file'; id: string; name: string; type: string }
  | { op: 'data'; id: string; data: string }
  | { op: 'share'; id: string }
  /** Put text on the clipboard. */
  | { op: 'copy'; text: string };

interface Handler<T> {
  postMessage(message: T): void;
}

export interface NativeHandlers {
  syraEngine: Handler<string>;
  syraHost: Handler<HostMessage>;
}

/** What the app calls. */
export interface NativeCallbacks {
  events(list: FromWorklet[]): void;
  started(error?: string): void;
  /** The app stopped the audio output on its own account (a phone call, the background): the
   *  next sound has to wake it. */
  asleep(): void;
}

declare global {
  interface Window {
    webkit?: { messageHandlers?: Partial<NativeHandlers> };
    __syraNative?: NativeCallbacks;
  }
}

/** The app's message handlers, when this page runs inside the iOS app; otherwise null. */
export function nativeHost(): NativeHandlers | null {
  const h = typeof window !== 'undefined' ? window.webkit?.messageHandlers : undefined;
  return h?.syraEngine && h.syraHost ? { syraEngine: h.syraEngine, syraHost: h.syraHost } : null;
}
