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

/** How long the rack must be still before a scroll to a tapped tab counts as over. */
const SETTLE_MS = 160;
/** How long a scroll to a tapped tab may take to set out, before it counts as not coming. */
const START_MS = 600;

export function MobileTabs(props: { rack: () => HTMLElement | undefined }) {
  const [current, setCurrent] = createSignal(PAGES[0].id);

  /**
   * The page a tapped tab is scrolling the rack to. Its tab is lit at once and stays lit until the
   * rack has come to rest: the pages passing by under the rack's edge on the way (the page itself
   * too, when the rack is still moving the other way) are not where the user is going.
   */
  let heading: string | null = null;
  /** Whether the scroll to `heading` has been asked for a second time. */
  let askedAgain = false;
  /** Counts the rack's scroll events and the taps on tabs: what a "has it stopped?" check goes by. */
  let moves = 0;
  let restTimer = 0;
  let restFrame = 0;

  const page = (id: string) => props.rack()?.querySelector<HTMLElement>(`[data-page="${id}"]`) ?? null;

  /** How far a page's left edge is from the rack's: 0 for the page in view. */
  const distanceTo = (id: string) => {
    const rack = props.rack();
    const el = page(id);
    return rack && el ? el.getBoundingClientRect().left - rack.getBoundingClientRect().left : null;
  };

  /** The page whose left edge is nearest the rack's: the one in view. */
  const pageInView = () => {
    let best = current();
    let bestD = Infinity;
    for (const p of PAGES) {
      const d = distanceTo(p.id);
      if (d === null) continue;
      if (Math.abs(d) < bestD) {
        bestD = Math.abs(d);
        best = p.id;
      }
    }
    return best;
  };

  /** The tabs follow the rack, except on the way to a tapped tab. */
  const measure = () => {
    if (heading === null && props.rack()) setCurrent(pageInView());
  };

  const scrollTo = (id: string) => {
    const rack = props.rack();
    const distance = distanceTo(id);
    if (!rack || distance === null) return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    rack.scrollTo?.({ left: rack.scrollLeft + distance, behavior: reduce ? 'auto' : 'smooth' });
  };

  const stopWatchingForRest = () => {
    clearTimeout(restTimer);
    if (restFrame) cancelAnimationFrame(restFrame);
    restFrame = 0;
  };

  /**
   * Once nothing has moved for `ms`, the scroll to a tapped tab is over. Nothing moving means no
   * scroll event and no new tap since this was asked, and still none a frame after the time is up:
   * after a busy moment a timer can fire ahead of the scroll events it was waiting for, and those
   * are handed out before a frame.
   */
  const watchForRest = (ms: number) => {
    stopWatchingForRest();
    const asked = moves;
    restTimer = window.setTimeout(() => {
      restFrame = requestAnimationFrame(() => {
        restFrame = 0;
        if (moves === asked) atRest();
      });
    }, ms);
  };

  /**
   * The rack has stopped. Usually on the tapped tab's page; if not quite (a scroll asked for in the
   * middle of another can stop on another page or a little off this one, or not set out at all),
   * it is asked for once more. Then the tabs show the page in view again, whichever it is.
   */
  const atRest = () => {
    const off = heading === null ? null : distanceTo(heading);
    if (heading !== null && !askedAgain && off !== null && Math.abs(off) > 1) {
      askedAgain = true;
      watchForRest(START_MS);
      scrollTo(heading);
      return;
    }
    heading = null;
    measure();
  };

  onMount(() => {
    const rack = props.rack();
    if (!rack) return;
    let frame = 0;
    const onScroll = () => {
      moves++;
      if (heading !== null) {
        watchForRest(SETTLE_MS);
        return;
      }
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    // A finger on the rack takes over from a scroll to a tab: the tabs follow the swipe again.
    const onTouch = () => {
      heading = null;
      stopWatchingForRest();
    };
    rack.addEventListener('scroll', onScroll, { passive: true });
    rack.addEventListener('pointerdown', onTouch, { passive: true });
    rack.addEventListener('touchstart', onTouch, { passive: true });
    onCleanup(() => {
      rack.removeEventListener('scroll', onScroll);
      rack.removeEventListener('pointerdown', onTouch);
      rack.removeEventListener('touchstart', onTouch);
      stopWatchingForRest();
      if (frame) cancelAnimationFrame(frame);
    });
  });

  const go = (id: string) => {
    const distance = distanceTo(id);
    if (distance === null) return;
    setCurrent(id);
    moves++;
    askedAgain = false;
    // Nothing to wait for when the page is already in place: no scroll will come to end the wait.
    heading = Math.abs(distance) > 1 ? id : null;
    if (heading !== null) watchForRest(START_MS);
    else stopWatchingForRest();
    scrollTo(id);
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
