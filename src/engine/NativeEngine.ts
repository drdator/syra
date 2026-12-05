/**
 * The engine in the iOS app. The app shows this same web UI in a web view, but the audio is not
 * the browser's: the Rust engine runs natively behind the app's audio output (ios/). This class
 * is the web side of that: it hands the protocol messages of MessageEngine to the app as JSON
 * text, and the app calls back with the engine's reports (native.ts).
 *
 * WAV export does not go through the app: it renders with the WebAssembly build of the same
 * engine, inside the web view.
 */
import type { Song } from '../model/types';
import { MessageEngine, plainSong } from './MessageEngine';
import type { NativeHandlers } from './native';
import type { ToWorklet } from './protocol';
import type { RenderOptions } from './types';
import { renderWavWasm } from './wasm/render';

export class NativeEngine extends MessageEngine {
  private isRunning = false;
  private disposed = false;
  private starting: Promise<void> | null = null;

  constructor(private readonly host: NativeHandlers) {
    super();
  }

  get running(): boolean {
    return this.isRunning;
  }

  start(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('engine disposed'));
    if (this.isRunning) return Promise.resolve();
    if (!this.starting) {
      const attempt = new Promise<void>((resolve, reject) => {
        window.__syraNative = {
          events: (list) => {
            if (Array.isArray(list)) for (const m of list) this.receive(m);
          },
          asleep: () => this.asleep(),
          started: (error) => {
            if (error) reject(new Error(error));
            else {
              this.isRunning = true;
              // The app is ready but silent: it takes the phone's audio output only when the
              // first sound comes, so that opening it does not stop music from another app.
              this.asleep();
              resolve();
            }
          },
        };
        this.host.syraHost.postMessage({ op: 'start' });
      });
      this.starting = attempt.catch((err) => {
        this.starting = null;
        throw err;
      });
    }
    return this.starting;
  }

  protected send(msg: ToWorklet): void {
    this.host.syraEngine.postMessage(JSON.stringify(msg));
  }

  protected suspend(): Promise<void> | null {
    this.host.syraHost.postMessage({ op: 'rest' });
    return Promise.resolve();
  }

  protected resume(): void {
    this.host.syraHost.postMessage({ op: 'wake' });
  }

  renderWav(song: Song, options: RenderOptions): Promise<Blob> {
    // Copy first: the render yields to the event loop and must not see later edits.
    return renderWavWasm(plainSong(song), options);
  }

  dispose(): void {
    this.disposed = true;
    this.isRunning = false;
    super.dispose();
  }
}
