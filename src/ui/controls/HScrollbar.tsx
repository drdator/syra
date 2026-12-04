/**
 * A thin sideways scrollbar for a scroll box whose own bar is hidden, so it looks the same on every
 * system (macOS widens its own bar under the pointer). Drag the thumb, or click the track to jump
 * there; wheel and trackpad scrolling stay the browser's.
 */
import { createSignal, onCleanup, onMount } from 'solid-js';

export function HScrollbar(props: { target: () => HTMLElement | undefined }) {
  // Where the visible part starts, and how much of the whole it is (fractions of the width).
  const [view, setView] = createSignal({ start: 0, size: 1 });
  let track!: HTMLDivElement;

  const measure = () => {
    const el = props.target();
    if (!el || el.scrollWidth <= 0) return;
    setView({
      start: el.scrollLeft / el.scrollWidth,
      size: Math.min(1, el.clientWidth / el.scrollWidth),
    });
  };

  onMount(() => {
    const el = props.target();
    if (!el) return;
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure);
      ro.observe(el);
      if (el.firstElementChild) ro.observe(el.firstElementChild);
    }
    onCleanup(() => {
      el.removeEventListener('scroll', measure);
      ro?.disconnect();
    });
  });

  /** Scroll so the thumb's left edge is at this fraction of the track. */
  const scrollToFrac = (frac: number) => {
    const el = props.target();
    if (el) el.scrollLeft = frac * el.scrollWidth;
  };

  const onThumbDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const thumb = e.currentTarget as HTMLElement;
    try {
      thumb.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic events (tests) have no pointer to capture.
    }
    const x0 = e.clientX;
    const start0 = view().start;
    const width = track.getBoundingClientRect().width || 1;
    const move = (m: PointerEvent) => scrollToFrac(start0 + (m.clientX - x0) / width);
    const up = () => {
      thumb.removeEventListener('pointermove', move);
      thumb.removeEventListener('pointerup', up);
      thumb.removeEventListener('pointercancel', up);
    };
    thumb.addEventListener('pointermove', move);
    thumb.addEventListener('pointerup', up);
    thumb.addEventListener('pointercancel', up);
  };

  // A click on the track centres the thumb there.
  const onTrackDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const r = track.getBoundingClientRect();
    if (r.width <= 0) return;
    scrollToFrac((e.clientX - r.left) / r.width - view().size / 2);
  };

  return (
    <div
      ref={track}
      class="hscroll"
      classList={{ none: view().size >= 0.999 }}
      aria-hidden="true"
      onPointerDown={onTrackDown}
    >
      <div
        class="hscroll-thumb"
        style={{
          left: `${view().start * 100}%`,
          width: `${view().size * 100}%`,
        }}
        onPointerDown={onThumbDown}
      />
    </div>
  );
}
