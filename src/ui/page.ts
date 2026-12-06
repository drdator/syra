/**
 * Which page of the rack a phone shows (the phone layout only: one instrument, the effects, the
 * mixer or the song per screen, picked with the tabs). A matter of the screen, not of the song, so it lives
 * here and not in the store.
 */
import { createSignal } from 'solid-js';
import type { TrackId } from '../model/ids';

export type PageId = TrackId | 'fx' | 'mix' | 'song';

const [page, setPage] = createSignal<PageId>('bass1');

/** The page that shows. */
export { page };

export function showPage(id: PageId): void {
  setPage(id);
}
