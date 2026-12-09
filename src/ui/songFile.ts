/**
 * The song as a file on disk.
 *
 * Where the browser can write to a file the user has picked (the File System Access API: Chrome
 * and Edge on a computer), Save asks once where the song goes and after that writes to the same
 * file, as it does to a file that was opened; Save as picks another. Elsewhere (Safari, Firefox,
 * the iOS app) a page cannot write to a file, and every Save hands over a new one: a download, or
 * the share sheet.
 *
 * A file belongs to a document (AppState.doc), not to whatever song is on screen: after New, a
 * demo or a share link there is no file again, and undoing that brings the file back with the
 * song. So Save never writes one song over the file of another. The files are remembered for as
 * long as the page is open; after a reload the first Save asks where again.
 */
import { createSignal } from 'solid-js';
import type { AppStore } from '../app/types';
import { nativeHost } from '../engine/native';
import { safeFileName, saveFile } from './format';

/** The part of a FileSystemFileHandle that is used here. */
export interface SongFileHandle {
  readonly name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<{ write(data: string): Promise<void>; close(): Promise<void> }>;
}

interface PickerOptions {
  suggestedName?: string;
  multiple?: boolean;
  types: { description: string; accept: Record<string, string[]> }[];
}

interface Pickers {
  showSaveFilePicker?: (options: PickerOptions) => Promise<SongFileHandle>;
  showOpenFilePicker?: (options: PickerOptions) => Promise<SongFileHandle[]>;
}

const TYPES: PickerOptions['types'] = [{ description: 'SYRA song', accept: { 'application/json': ['.json'] } }];

const pickers = (): Pickers => (typeof window === 'undefined' ? {} : (window as unknown as Pickers));

/** Whether Save can write to a file the user picks, rather than hand over a new one every time. */
export function canPickFiles(): boolean {
  const p = pickers();
  return !nativeHost() && typeof p.showSaveFilePicker === 'function' && typeof p.showOpenFilePicker === 'function';
}

const [files, setFiles] = createSignal<ReadonlyMap<number, SongFileHandle>>(new Map());

function remember(doc: number, handle: SongFileHandle | null) {
  const next = new Map(files());
  if (handle) next.set(doc, handle);
  else next.delete(doc);
  setFiles(next);
}

/** The name of the file Save writes this document to, or null while it has none. */
export const songFileName = (doc: number): string | null => files().get(doc)?.name ?? null;

/** Forget every file (a test's way back to the start). */
export const forgetSongFiles = () => setFiles(new Map());

const errorName = (err: unknown) => (err instanceof Error || (typeof err === 'object' && err !== null && 'name' in err) ? String((err as { name: unknown }).name) : '');
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
/** The user closed the picker, or said no when the browser asked: nothing to report. */
const cancelled = (err: unknown) => errorName(err) === 'AbortError';

const suggestedName = (store: AppStore) => `${safeFileName(store.state.song.name)}.syra.json`;

let saving = false;

/**
 * Save the song. To the document's file when it has one; otherwise, or with `as`, to a file the
 * user picks, which becomes the document's. Where files cannot be picked it is a download.
 */
export async function saveSong(store: AppStore, as = false): Promise<void> {
  const { state, actions } = store;
  const text = actions.exportSongText();
  if (!canPickFiles()) {
    await saveFile(new Blob([text], { type: 'application/json' }), suggestedName(store));
    return;
  }
  if (saving) return;
  saving = true;
  const doc = state.doc;
  let handle = as ? undefined : files().get(doc);
  try {
    if (!handle) {
      try {
        handle = await pickers().showSaveFilePicker!({ suggestedName: suggestedName(store), types: TYPES });
      } catch (err) {
        if (cancelled(err)) return;
        // No picker after all (a page inside another site's frame): the download still works.
        if (errorName(err) === 'SecurityError') {
          await saveFile(new Blob([text], { type: 'application/json' }), suggestedName(store));
          return;
        }
        throw err;
      }
    }
    const out = await handle.createWritable();
    await out.write(text);
    await out.close();
    remember(doc, handle);
    actions.notify('info', `Saved ${handle.name}.`);
  } catch (err) {
    if (cancelled(err)) return;
    const name = handle?.name ?? 'the file';
    if (errorName(err) === 'NotAllowedError') {
      actions.notify('error', `Not saved: the browser was not allowed to change ${name}.`);
    } else if (errorName(err) === 'NotFoundError') {
      // Moved or deleted since: the next Save asks where.
      remember(doc, null);
      actions.notify('error', `Not saved: ${name} is no longer there. Save again to choose a file.`);
    } else {
      actions.notify('error', `Could not save ${name}: ${errorText(err)}`);
    }
  } finally {
    saving = false;
  }
}

/**
 * Open a song from a file the user picks; it becomes the file Save writes to. Where files cannot
 * be picked, `fallback` shows the browser's own file dialog.
 */
export async function openSong(store: AppStore, fallback: () => void): Promise<void> {
  const { actions } = store;
  if (!canPickFiles()) {
    fallback();
    return;
  }
  let handle: SongFileHandle;
  try {
    [handle] = await pickers().showOpenFilePicker!({ types: TYPES, multiple: false });
  } catch (err) {
    if (cancelled(err)) return;
    if (errorName(err) === 'SecurityError') fallback();
    else actions.notify('error', `Could not open a file: ${errorText(err)}`);
    return;
  }
  if (!handle) return;
  try {
    const text = await (await handle.getFile()).text();
    if (!actions.importSongText(text)) return; // it has said why
    remember(store.state.doc, handle);
    actions.notify('info', `Loaded ${handle.name}.`);
  } catch (err) {
    actions.notify('error', `Could not read ${handle.name}: ${errorText(err)}`);
  }
}
