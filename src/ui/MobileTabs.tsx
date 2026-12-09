/**
 * On a phone held sideways the rack shows one page at a time: an instrument (or the effects, the
 * mixer, or the song) per screen. A tap on a tab here shows its page, at once. On larger screens this strip
 * is hidden and the rack is the usual grid; see "Phone, landscape" in styles.css.
 */
import { For } from 'solid-js';
import { TRACK_HUES } from './ctx';
import { page, showPage, type PageId } from './page';

export const PAGES: { id: PageId; label: string; hue: string }[] = [
  { id: 'bass1', label: 'Bass 1', hue: TRACK_HUES.bass1 },
  { id: 'bass2', label: 'Bass 2', hue: TRACK_HUES.bass2 },
  { id: 'drumA', label: 'Drum A', hue: TRACK_HUES.drumA },
  { id: 'drumB', label: 'Drum B', hue: TRACK_HUES.drumB },
  { id: 'chord', label: 'Chords', hue: TRACK_HUES.chord },
  { id: 'sampler', label: 'Sampler', hue: TRACK_HUES.sampler },
  { id: 'pcf', label: 'Filter', hue: TRACK_HUES.pcf },
  { id: 'fx', label: 'Effects', hue: TRACK_HUES.fx },
  { id: 'mix', label: 'Mixer', hue: TRACK_HUES.master },
  { id: 'song', label: 'Song', hue: 'var(--ink)' },
];

export function MobileTabs() {
  return (
    <nav class="mob-tabs" aria-label="Instruments">
      <For each={PAGES}>
        {(p) => (
          <button
            type="button"
            class="mob-tab"
            classList={{ on: page() === p.id }}
            style={{ '--hue': p.hue }}
            aria-current={page() === p.id ? 'page' : undefined}
            data-tab={p.id}
            onClick={() => showPage(p.id)}
          >
            <span class="mob-tab-key" aria-hidden="true" />
            {p.label}
          </button>
        )}
      </For>
    </nav>
  );
}
