import { Show, createEffect, createMemo, createSignal, on, onCleanup, onMount, type JSX } from 'solid-js';
import { sampleBank, sampleColumns, sampleRegion, type SampleRef } from '../../model/samples';
import { useStore } from '../ctx';
import { isTyping } from '../format';
import { CopyIcon, Eraser, FolderIcon, Minus, Plus, PasteIcon } from '../icons';
import { audioFile } from '../sampleFile';
import { loadSampleFile } from './SampleSlot';

/** The fewest frames the view shows across, zoomed in all the way. */
const MIN_SPAN = 48;

const seconds = (frames: number, rate: number) => `${(frames / rate).toFixed(3)} s`;
const millis = (frames: number, rate: number) => `${Math.round((1000 * frames) / rate)} ms`;

/**
 * The sampler's window in its Sample view: the recording on the picked pad, drawn large, with the
 * marks of how the pad plays it.
 *
 *  - In and Out: the part of the recording the pad plays. Dragged, or moved with the arrow keys
 *    (a millisecond; ten with Shift; a frame with Alt).
 *  - Reversed, the recording is drawn backwards, as the pad plays it: what it plays still goes
 *    from left to right, from In to Out. The marks are those of what is drawn, so In is where the
 *    sound starts either way; in the song that is the Out mark of the recording, as it was made.
 *  - The part itself, between the marks: dragged, or moved with the arrow keys when it has the
 *    focus, it moves both marks at once and keeps its length (and its fades).
 *  - The fades, a handle each inside the part, at the end of each fade: dragged the same way.
 *
 * Ctrl or Cmd and the wheel (a pinch on a trackpad) zooms where the pointer is; the wheel sideways
 * moves along; so does the bar under the recording. A click on the recording plays the pad. A file
 * dropped on the view lands on the pad.
 */
/** How long the playhead glides between two reports of the engine (it reports 25 times a second). */
const PLAYHEAD_GLIDE_MS = 40;

export function SampleView(props: { pad: number; lead?: JSX.Element }) {
  const store = useStore();
  const { state, actions } = store;
  const ref = (): SampleRef | null => state.song.samples?.[props.pad] ?? null;
  const data = createMemo(() => {
    void state.sampleRev;
    const r = ref();
    return r ? sampleBank.get(r.id) : undefined;
  });
  const frames = () => ref()?.frames ?? 0;
  /** Played backwards: then drawn backwards too. */
  const rev = () => !!ref()?.reverse;

  // What is in view: from frame `left`, `span` frames across.
  const [left, setLeft] = createSignal(0);
  const [span, setSpan] = createSignal(1);
  const clampView = (l: number, s: number) => {
    const n = frames();
    const sp = Math.min(n, Math.max(Math.min(MIN_SPAN, n), s));
    setSpan(sp);
    setLeft(Math.min(Math.max(0, l), n - sp));
  };
  const showAll = () => clampView(0, frames());
  // Another recording (or another pad): all of it in view. (A memo, so that an edit of how the pad
  // plays it, which puts a new ref in the song, leaves the view where it is.)
  const shown = createMemo(() => ref()?.id + ':' + props.pad);
  createEffect(on(shown, showAll));
  // Turned round: the same frames stay in view, now drawn the other way.
  createEffect(on(rev, () => clampView(frames() - left() - span(), span()), { defer: true }));

  // The size of the drawing, in CSS pixels.
  // (Only there while the pad has a recording to draw.)
  let box!: HTMLDivElement;
  const [size, setSize] = createSignal({ w: 600, h: 200 });
  const watchBox = (el: HTMLDivElement) => {
    box = el;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) setSize({ w: Math.round(r.width), h: Math.round(r.height) });
    };
    onMount(measure);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    onCleanup(() => ro.disconnect());
  };

  const x = (f: number) => ((f - left()) / span()) * size().w;
  const frameAt = (clientX: number) => {
    const r = box.getBoundingClientRect();
    return Math.round(left() + ((clientX - r.left) / (r.width || 1)) * span());
  };

  const shape = createMemo(() => {
    const d = data();
    const { w, h } = size();
    if (!d) return '';
    // Reversed, the frames in view are those as far from the end of the recording, drawn the other way round.
    const n = d.pcm.length;
    const [a, b] = rev() ? [n - (left() + span()), n - left()] : [left(), left() + span()];
    const { lo, hi } = sampleColumns(d.pcm, Math.floor(a), Math.ceil(b), w);
    const mid = h / 2;
    let path = '';
    for (let c = 0; c < w; c++) {
      const k = rev() ? w - 1 - c : c;
      const top = mid - Math.max(0.5, hi[k] * mid * 0.95);
      const bottom = mid - Math.min(-0.5, lo[k] * mid * 0.95);
      path += `M${c + 0.5} ${top.toFixed(1)}V${bottom.toFixed(1)}`;
    }
    return path;
  });

  // The marks, in frames as drawn: those of the recording, or reversed, counted from its end. The
  // part played is from `from` (In) to `to` (Out) either way, left to right.
  const region = () => {
    const r = ref();
    if (!r) return { from: 0, to: 0 };
    const { from, to } = sampleRegion(r);
    return r.reverse ? { from: r.frames - to, to: r.frames - from } : { from, to };
  };
  const fadeIn = () => ref()?.fadeIn ?? 0;
  const fadeOut = () => ref()?.fadeOut ?? 0;
  /** Where the sound starts playing and where it stops, as drawn. */
  const playFrom = () => region().from;
  const playTo = () => region().to;
  /** Put the part from `from` to `to` (as drawn; either left as it is when not given) in the song. */
  const putPart = (part: { from?: number; to?: number }) => {
    const r = ref();
    if (!r) return;
    const n = r.frames;
    const change: { in?: number | null; out?: number | null } = {};
    // Reversed, the In mark drawn is the recording's Out mark, and the other way round.
    if (part.from !== undefined) {
      if (r.reverse) change.out = part.from === 0 ? null : n - part.from;
      else change.in = part.from === 0 ? null : part.from;
    }
    if (part.to !== undefined) {
      if (r.reverse) change.in = part.to === n ? null : n - part.to;
      else change.out = part.to === n ? null : part.to;
    }
    actions.editSample(props.pad, change);
  };

  type Mark = 'in' | 'out' | 'fadeIn' | 'fadeOut';
  /** Put a mark at a frame, kept where it makes sense. */
  const place = (mark: Mark, f: number) => {
    const r = ref();
    if (!r) return;
    const { from, to } = region();
    const len = to - from;
    if (mark === 'in') {
      putPart({ from: Math.min(Math.max(0, f), to - 2) });
    } else if (mark === 'out') {
      putPart({ to: Math.max(Math.min(r.frames, f), from + 2) });
    } else if (mark === 'fadeIn') {
      const v = Math.min(Math.max(0, f - playFrom()), len - fadeOut());
      actions.editSample(props.pad, { fadeIn: v || null });
    } else {
      const v = Math.min(Math.max(0, playTo() - f), len - fadeIn());
      actions.editSample(props.pad, { fadeOut: v || null });
    }
  };
  const markAt = (mark: Mark) =>
    mark === 'in' ? region().from : mark === 'out' ? region().to : mark === 'fadeIn' ? playFrom() + fadeIn() : playTo() - fadeOut();

  /** Take the focus from a press of the pointer: shown as focused only once a key is used on it. */
  const pointerFocus = (el: HTMLElement) => {
    el.dataset.mouse = '';
    el.addEventListener('blur', () => delete el.dataset.mouse, { once: true });
    el.focus();
  };
  const keyFocus = (e: KeyboardEvent) => delete (e.currentTarget as HTMLElement).dataset.mouse;
  const drag = (mark: Mark) => (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget as HTMLElement;
    pointerFocus(el);
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic events (tests) have no pointer to capture.
    }
    // Where on the handle it was taken, so the mark does not jump to the pointer.
    const grip = frameAt(e.clientX) - markAt(mark);
    const move = (m: PointerEvent) => place(mark, frameAt(m.clientX) - grip);
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };
  /** Move the whole part (both marks, so its length stays) to start at a frame, inside the recording. */
  const slide = (f: number) => {
    const r = ref();
    if (!r) return;
    const { from, to } = region();
    const v = Math.round(Math.min(Math.max(0, f), r.frames - (to - from)));
    if (v === from) return;
    putPart({ from: v, to: v + to - from });
  };
  /** How far the pointer goes before a press on the part is a drag and not a click (that plays the pad). */
  const DRAG_PX = 3;
  const dragPart = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget as HTMLElement;
    pointerFocus(el);
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      // As above.
    }
    const x0 = e.clientX;
    const grip = frameAt(x0) - region().from;
    let moved = false;
    const move = (m: PointerEvent) => {
      if (!moved && Math.abs(m.clientX - x0) < DRAG_PX) return;
      moved = true;
      el.classList.add('dragging');
      slide(frameAt(m.clientX) - grip);
    };
    const up = (u: PointerEvent) => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.classList.remove('dragging');
      if (!moved && u.type === 'pointerup') actions.auditionDrum('sampler', props.pad);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };
  const nudgePart = (e: KeyboardEvent) => {
    keyFocus(e);
    const r = ref();
    if (!r) return;
    const ms = Math.max(1, Math.round(r.rate / 1000));
    const by = e.altKey ? 1 : e.shiftKey ? 10 * ms : ms;
    const { from } = region();
    let f: number | null = null;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') f = from - by;
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') f = from + by;
    else if (e.key === 'Home') f = 0;
    else if (e.key === 'End') f = r.frames;
    else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      actions.auditionDrum('sampler', props.pad);
      return;
    }
    if (f === null) return;
    e.preventDefault();
    slide(f);
  };
  const nudge = (mark: Mark) => (e: KeyboardEvent) => {
    keyFocus(e);
    const r = ref();
    if (!r) return;
    const ms = Math.max(1, Math.round(r.rate / 1000));
    const by = e.altKey ? 1 : e.shiftKey ? 10 * ms : ms;
    // The fades grow inwards: towards the middle of what is played.
    const sign = mark === 'fadeOut' ? -1 : 1;
    let f: number | null = null;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') f = markAt(mark) - by;
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') f = markAt(mark) + by;
    else if (e.key === 'Home') f = mark === 'in' || mark === 'out' ? 0 : markAt(mark) - sign * r.frames;
    else if (e.key === 'End') f = mark === 'in' || mark === 'out' ? r.frames : markAt(mark) + sign * r.frames;
    if (f === null) return;
    e.preventDefault();
    place(mark, f);
  };

  const onWheel = (e: WheelEvent) => {
    if (!data()) return;
    const n = frames();
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const at = frameAt(e.clientX);
      const s = span() * Math.exp(e.deltaY * 0.01);
      const sp = Math.min(n, Math.max(Math.min(MIN_SPAN, n), s));
      clampView(at - ((at - left()) / span()) * sp, sp);
      return;
    }
    const dx = e.deltaX || (e.shiftKey ? e.deltaY : 0);
    if (!dx || span() >= n) return;
    e.preventDefault();
    clampView(left() + (dx / size().w) * span(), span());
  };
  const zoom = (by: number) => {
    const mid = left() + span() / 2;
    const sp = span() * by;
    clampView(mid - sp / 2, sp);
  };
  /** In view: the part the pad plays, with a little on each side. */
  const zoomToPart = () => {
    const { from, to } = region();
    const pad = (to - from) * 0.05;
    clampView(from - pad, to - from + 2 * pad);
  };

  // The bar under the recording: where the view is in the whole, and a handle to move it.
  let track!: HTMLDivElement;
  const onBarDown = (e: PointerEvent) => {
    if (e.button !== 0 || !data()) return;
    e.preventDefault();
    const r = track.getBoundingClientRect();
    const n = frames();
    const at = (cx: number) => ((cx - r.left) / (r.width || 1)) * n;
    const inThumb = at(e.clientX) >= left() && at(e.clientX) <= left() + span();
    const grip = inThumb ? at(e.clientX) - left() : span() / 2;
    clampView(at(e.clientX) - grip, span());
    const el = e.currentTarget as HTMLElement;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      // As above.
    }
    const move = (m: PointerEvent) => clampView(at(m.clientX) - grip, span());
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  };

  const pick = (list: FileList | null | undefined) => {
    const file = audioFile(list);
    if (file) void loadSampleFile(store, props.pad, file);
    else if (list && list.length) actions.notify('error', 'That is not an audio file.');
  };

  /** A fade from silence at `edge` to the full sound at `full`, drawn around the middle line. */
  const fade = (edge: number, full: number) => {
    const { h } = size();
    const [e, f, m] = [x(edge), x(full), h / 2];
    return (
      <>
        <polygon class="sample-fade" points={`${e},0 ${f},0 ${e},${m}`} />
        <polygon class="sample-fade" points={`${e},${h} ${f},${h} ${e},${m}`} />
        <polyline class="sample-fade-line" points={`${f},0 ${e},${m} ${f},${h}`} />
      </>
    );
  };

  // Where the pad plays while it sounds, as the engine reports it. Glided from one report to the
  // next while it goes on the way it plays; put at once where a new hit starts it again.
  const playAt = () => state.padAt[props.pad] ?? -1;
  let lastAt = -1;
  // Silent: the next hit starts it again from wherever that is.
  createEffect(() => {
    if (playAt() < 0) lastAt = -1;
  });
  const playhead = () => {
    // As drawn: reversed, the frame the engine reports counts down in the recording, and up here.
    const f = rev() ? frames() - playAt() : playAt();
    const on = lastAt >= 0 && f >= lastAt;
    lastAt = f;
    return { transform: `translateX(${x(f)}px)`, transition: on ? `transform ${PLAYHEAD_GLIDE_MS}ms linear` : 'none' };
  };

  const pct = (f: number) => `${(x(f) / size().w) * 100}%`;
  const rate = () => ref()?.rate ?? 1;
  const visible = (f: number) => f >= left() - 1 && f <= left() + span() + 1;

  const mark = (m: Mark, name: string, value: () => number, text: () => string) => (
    <Show when={visible(markAt(m))}>
      <div
        class={`sample-mark mark-${m}`}
        style={{ left: pct(markAt(m)) }}
        role="slider"
        tabIndex={0}
        aria-label={name}
        aria-valuemin={0}
        aria-valuemax={frames()}
        aria-valuenow={value()}
        aria-valuetext={text()}
        title={`${name}: ${text()}. Drag it, or use the arrow keys (Shift: 10 ms, Alt: a frame).`}
        data-mark={m}
        onPointerDown={drag(m)}
        onKeyDown={nudge(m)}
      >
        <span class="mark-grip" aria-hidden="true">
          {m === 'in' ? 'In' : m === 'out' ? 'Out' : ''}
        </span>
      </div>
    </Show>
  );

  // Copy and paste of the pad, by the buttons or, over the view, Ctrl or Cmd + C and V.
  const copy = () => {
    if (!data()) return;
    actions.copyPad(props.pad);
    actions.notify('info', `Copied pad ${props.pad + 1}: ${ref()!.name || 'its sample'}.`);
  };
  const paste = () => {
    const name = state.padClip;
    if (!name) {
      actions.notify('info', 'Nothing to paste here: copy a pad first.');
      return;
    }
    actions.pastePad(props.pad);
    actions.notify('info', `Pasted ${name} on pad ${props.pad + 1}.`);
  };
  let viewEl!: HTMLDivElement;
  let over = false;
  onMount(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.repeat || e.defaultPrevented) return;
      const key = e.key.toLowerCase();
      if ((key !== 'c' && key !== 'v') || isTyping(e)) return;
      if (key === 'c' && window.getSelection()?.toString()) return;
      if (!over && !viewEl.contains(document.activeElement)) return;
      e.preventDefault();
      if (key === 'c') copy();
      else paste();
    };
    window.addEventListener('keydown', onKey);
    onCleanup(() => window.removeEventListener('keydown', onKey));
  });

  return (
    <div
      ref={viewEl}
      class="sample-view"
      data-sample-view={props.pad}
      onPointerEnter={() => (over = true)}
      onPointerLeave={() => (over = false)}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        pick(e.dataTransfer?.files);
      }}
    >
      <div class="pattern-tools sample-tools" role="group" aria-label="Sample tools">
        {props.lead}
        <span class="sample-title">
          Pad {props.pad + 1}
          <Show when={ref()}>
            : <b>{ref()!.name || 'Sample'}</b>
          </Show>
        </span>
        <span class="tool-spacer" />
        <Show when={data()}>
          <span class="tool-group">
            <button type="button" class="tool icon-tool" data-action="zoom-out" title="Zoom out" aria-label="Zoom out" disabled={span() >= frames()} onClick={() => zoom(2)}>
              <Minus />
            </button>
            <button type="button" class="tool icon-tool" data-action="zoom-in" title="Zoom in" aria-label="Zoom in" disabled={span() <= Math.min(MIN_SPAN, frames())} onClick={() => zoom(0.5)}>
              <Plus />
            </button>
            <button type="button" class="tool" data-action="zoom-part" title="Zoom to the part the pad plays, from In to Out" onClick={zoomToPart}>
              In–Out
            </button>
            <button type="button" class="tool" data-action="zoom-all" title="Show all of the recording" disabled={span() >= frames()} onClick={showAll}>
              All
            </button>
          </span>
          <button
            type="button"
            class="tgl"
            classList={{ on: rev() }}
            role="switch"
            aria-checked={rev()}
            data-action="reverse-sample"
            title="Play the sample backwards, from the Out mark to the In mark"
            onClick={() => actions.editSample(props.pad, { reverse: rev() ? null : true })}
          >
            <span class="lamp" aria-hidden="true" />
            <span class="tgl-name">Reverse</span>
          </button>
        </Show>
        <span class="tool-group">
          <button
            type="button"
            class="tool icon-tool"
            data-action="copy-pad"
            title={`Copy pad ${props.pad + 1}: its sample, how it plays it and its knobs (Ctrl or Cmd + C over the view)`}
            aria-label={`Copy pad ${props.pad + 1}`}
            disabled={!data()}
            onClick={copy}
          >
            <CopyIcon />
          </button>
          <button
            type="button"
            class="tool icon-tool"
            data-action="paste-pad"
            title={
              state.padClip
                ? `Paste ${state.padClip} on pad ${props.pad + 1}, with how it plays and its knobs (Ctrl or Cmd + V over the view)`
                : 'Copy a pad first, then paste it on another'
            }
            aria-label={`Paste on pad ${props.pad + 1}`}
            disabled={!state.padClip}
            onClick={paste}
          >
            <PasteIcon />
          </button>
        </span>
        <span class="tool-group">
          <SampleLoad pad={props.pad} icon />
          <Show when={ref()}>
            <button
              type="button"
              class="tool icon-tool"
              data-action="view-clear-sample"
              title={`Take the sample off pad ${props.pad + 1}`}
              aria-label={`Take the sample off pad ${props.pad + 1}`}
              onClick={() => actions.setSample(props.pad, null)}
            >
              <Eraser />
            </button>
          </Show>
        </span>
      </div>
      <Show
        when={ref() && data()}
        fallback={
          <div class="sample-view-empty">
            <p>
              {ref()
                ? `The audio of ${ref()!.name || 'this sample'} is not here: a share link does not carry it. Load it again to hear pad ${props.pad + 1}.`
                : `Pad ${props.pad + 1} has no sample. Load an audio file, or drop one here: its first five seconds are kept, in mono.`}
            </p>
            <SampleLoad pad={props.pad} />
          </div>
        }
      >
        <div
          ref={watchBox}
          class="sample-wave"
          classList={{ reversed: rev() }}
          on:wheel={{ handleEvent: onWheel, passive: false }}
          onPointerDown={(e) => {
            if (e.button === 0 && e.target === e.currentTarget) actions.auditionDrum('sampler', props.pad);
          }}
          title="Click to hear the pad. Ctrl or Cmd and the wheel (or a pinch) zooms; the wheel sideways moves along."
        >
          <svg class="sample-wave-svg" viewBox={`0 0 ${size().w} ${size().h}`} preserveAspectRatio="none" aria-hidden="true">
            <line class="sample-zero" x1="0" x2={size().w} y1={size().h / 2} y2={size().h / 2} />
            <path class="sample-wave-shape" d={shape()} />
            {/* Outside the part that is played, stepped back. */}
            <rect class="sample-outside" x="0" y="0" width={Math.max(0, x(region().from))} height={size().h} />
            <rect class="sample-outside" x={Math.max(0, x(region().to))} y="0" width={Math.max(0, size().w - x(region().to))} height={size().h} />
            {/* The fades: the envelope each makes, and what it takes off, above and below. */}
            <Show when={fadeIn() > 0}>{fade(playFrom(), markAt('fadeIn'))}</Show>
            <Show when={fadeOut() > 0}>{fade(playTo(), markAt('fadeOut'))}</Show>
          </svg>
          <Show when={playAt() >= 0}>
            <div class="sample-playhead" style={playhead()} data-playhead aria-hidden="true" />
          </Show>
          {/* The part, to be taken and moved as a whole (under the marks, which are taken first). */}
          <div
            class="sample-part"
            style={{ left: `${Math.max(0, x(region().from))}px`, width: `${Math.max(0, Math.min(size().w, x(region().to)) - Math.max(0, x(region().from)))}px` }}
            role="slider"
            tabIndex={0}
            aria-label="Part played"
            aria-valuemin={0}
            aria-valuemax={frames() - (region().to - region().from)}
            aria-valuenow={region().from}
            aria-valuetext={`${seconds(region().from, rate())} to ${seconds(region().to, rate())}`}
            title="Drag the part to move it along the recording, In and Out together; click to hear the pad. Arrow keys move it (Shift: 10 ms, Alt: a frame)."
            data-part
            onPointerDown={dragPart}
            onKeyDown={nudgePart}
          />
          {mark('in', 'In mark', () => region().from, () => seconds(region().from, rate()))}
          {mark('out', 'Out mark', () => region().to, () => seconds(region().to, rate()))}
          {mark('fadeIn', 'Fade in', fadeIn, () => millis(fadeIn(), rate()))}
          {mark('fadeOut', 'Fade out', fadeOut, () => millis(fadeOut(), rate()))}
        </div>
        <div ref={track} class="sample-bar" classList={{ none: span() >= frames() }} onPointerDown={onBarDown} aria-hidden="true">
          <div class="sample-bar-part" style={{ left: `${(region().from / frames()) * 100}%`, width: `${((region().to - region().from) / frames()) * 100}%` }} />
          <div class="sample-bar-thumb" style={{ left: `${(left() / frames()) * 100}%`, width: `${(span() / frames()) * 100}%` }} />
        </div>
        <div class="sample-readouts" aria-live="polite">
          <span>
            In <b>{seconds(region().from, rate())}</b>
          </span>
          <span>
            Out <b>{seconds(region().to, rate())}</b>
          </span>
          <span>
            Length <b>{seconds(region().to - region().from, rate())}</b>
          </span>
          <span>
            Fade in <b>{millis(fadeIn(), rate())}</b>
          </span>
          <span>
            Fade out <b>{millis(fadeOut(), rate())}</b>
          </span>
          <Show when={rev()}>
            <span class="sample-reversed">Reversed</span>
          </Show>
        </div>
      </Show>
    </div>
  );

}

/** A button that picks an audio file for a pad. */
export function SampleLoad(props: { pad: number; icon?: boolean }) {
  const store = useStore();
  let input!: HTMLInputElement;
  return (
    <>
      <button
        type="button"
        class="tool"
        classList={{ 'icon-tool': !!props.icon }}
        data-action="view-load-sample"
        title={`Load an audio file on pad ${props.pad + 1}`}
        aria-label={`Load an audio file on pad ${props.pad + 1}`}
        onClick={() => input.click()}
      >
        <Show when={props.icon} fallback="Load…">
          <FolderIcon />
        </Show>
      </button>
      <input
        ref={input}
        type="file"
        accept="audio/*,.wav,.aif,.aiff,.mp3,.m4a,.ogg,.flac"
        hidden
        onChange={(e) => {
          const file = audioFile(e.currentTarget.files);
          if (file) void loadSampleFile(store, props.pad, file);
          else if (e.currentTarget.files?.length) store.actions.notify('error', 'That is not an audio file.');
          e.currentTarget.value = '';
        }}
      />
    </>
  );
}

