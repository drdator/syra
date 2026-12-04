/**
 * On a phone held sideways the rack becomes a row of pages, one instrument (or the effects, or the
 * song) per screen: swipe between them, or tap a tab here. On larger screens this strip is hidden
 * and the rack is the usual grid; see "Phone, landscape" in styles.css.
 */
import { For, createSignal, onCleanup, onMount } from 'solid-js';
import { TRACK_HUES } from './ctx';

export const PAGES: { id: string; label: string; hue: string }[] = [
  { id: 'bass1', label: 'Bass 1', hue: TRACK_HUES.bass1 },
  { id: 'bass2', label: 'Bass 2', hue: TRACK_HUES.bass2 },
  { id: 'drumA', label: 'Drum A', hue: TRACK_HUES.drumA },
  { id: 'drumB', label: 'Drum B', hue: TRACK_HUES.drumB },
  { id: 'chord', label: 'Chords', hue: TRACK_HUES.chord },
  { id: 'pcf', label: 'Filter', hue: TRACK_HUES.pcf },
  { id: 'fx', label: 'Effects', hue: TRACK_HUES.fx },
  { id: 'song', label: 'Song', hue: 'var(--ink)' },
];

export function MobileTabs(props: { rack: () => HTMLElement | undefined }) {
  const [current, setCurrent] = createSignal(PAGES[0].id);

  const page = (id: string) => props.rack()?.querySelector<HTMLElement>(`[data-page="${id}"]`) ?? null;

  /** The page whose left edge is nearest the rack's: the one in view. */
  const measure = () => {
    const rack = props.rack();
    if (!rack) return;
    const left = rack.getBoundingClientRect().left;
    let best = current();
    let bestD = Infinity;
    for (const p of PAGES) {
      const el = page(p.id);
      if (!el) continue;
      const d = Math.abs(el.getBoundingClientRect().left - left);
      if (d < bestD) {
        bestD = d;
        best = p.id;
      }
    }
    setCurrent(best);
  };

  onMount(() => {
    const rack = props.rack();
    if (!rack) return;
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    rack.addEventListener('scroll', onScroll, { passive: true });
    onCleanup(() => {
      rack.removeEventListener('scroll', onScroll);
      if (frame) cancelAnimationFrame(frame);
    });
  });

  const go = (id: string) => {
    const rack = props.rack();
    const el = page(id);
    if (!rack || !el) return;
    setCurrent(id);
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    rack.scrollTo?.({
      left: rack.scrollLeft + el.getBoundingClientRect().left - rack.getBoundingClientRect().left,
      behavior: reduce ? 'auto' : 'smooth',
    });
  };

  return (
    <nav class="mob-tabs" aria-label="Instruments">
      <For each={PAGES}>
        {(p) => (
          <button
            type="button"
            class="mob-tab"
            classList={{ on: current() === p.id }}
            style={{ '--hue': p.hue }}
            aria-current={current() === p.id ? 'page' : undefined}
            data-tab={p.id}
            onClick={() => go(p.id)}
          >
            <span class="mob-tab-key" aria-hidden="true" />
            {p.label}
          </button>
        )}
      </For>
    </nav>
  );
}
