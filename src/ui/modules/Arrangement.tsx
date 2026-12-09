import { For, Index, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount } from 'solid-js';
import {
  BANK_NAMES,
  MAX_SONG_BARS,
  PATTERN_COUNT,
  PATTERNS_PER_BANK,
  DEVICE_IDS,
  STEPS_PER_BAR,
  patternName,
  type TrackId,
} from '../../model/ids';
import { Stepper } from '../controls/Stepper';
import { HScrollbar } from '../controls/HScrollbar';
import { CaretDown, RepeatIcon } from '../icons';
import { AutomationLane } from './AutomationLane';
import { LiveStrip } from './LiveStrip';
import { sectionAt, sectionEnd } from '../../model/live';
import { laneReveal } from '../laneFocus';
import { page, showPage } from '../page';
import { TRACK_HUES, TRACK_LABELS, useStore } from '../ctx';
import { isTyping } from '../format';
import { gridKeyNav } from './gridNav';
import { createPainter } from './paint';

const BANKS = [0, 1, 2, 3];
/** The rows, top to bottom: the instruments as everywhere else, then the filter's patterns. */
const ROWS: readonly TrackId[] = [...DEVICE_IDS, 'pcf'];
const SLOTS = [0, 1, 2, 3, 4, 5, 6, 7];

interface Cell {
  track: TrackId;
  bar: number;
}

/**
 * Bars that were copied: each cell by its row and by how many bars after the first copied bar it
 * is, with the pattern it held (-1 for a silent bar). It is kept for as long as the page is open.
 */
interface BarClip {
  cells: { row: number; bar: number; pattern: number }[];
  /** The topmost row among them, and how many bars they span. */
  top: number;
  width: number;
  /** All from one track: they go into whatever track they are pasted on. */
  oneTrack: boolean;
}
let barClip: BarClip | null = null;

export function Arrangement() {
  const { state, actions } = useStore();
  const arr = () => state.song.arrangement;
  const songMode = () => state.transport.mode === 'song';

  // Collapsed by default in pattern mode; follows mode switches, user may override.
  const [open, setOpen] = createSignal(songMode());
  createEffect(on(songMode, (m) => setOpen(m), { defer: true }));
  // Live puts its controls in the toolbar here: turning it on shows them.
  createEffect(on(() => songMode() && state.transport.live, (live) => live && setOpen(true), { defer: true }));
  // Asked to show a control's automation (from a knob's menu): open, and bring the lane into view
  // (on a phone, the page it is on).
  let laneEl: HTMLDivElement | undefined;
  createEffect(
    on(
      laneReveal,
      () => {
        setOpen(true);
        showPage('song');
        queueMicrotask(() => laneEl?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }));
      },
      { defer: true },
    ),
  );

  // The selection: the cell last clicked (the anchor), and every selected cell, as "track:bar".
  const [sel, setSel] = createSignal<Cell | null>(null);
  const [picked, setPicked] = createSignal<ReadonlySet<string>>(new Set());
  const keyOf = (c: Cell) => `${c.track}:${c.bar}`;
  const cellOf = (k: string): Cell => {
    const [track, bar] = k.split(':');
    return { track: track as TrackId, bar: Number(bar) };
  };
  const selCells = createMemo(() => [...picked()].map(cellOf));
  const [brush, setBrush] = createSignal(0);
  const [bank, setBank] = createSignal(0);

  // Keep the selection inside the song when it shrinks.
  createEffect(() => {
    const len = arr().length;
    const s = sel();
    if (s && s.bar >= len) setSel(null);
    if (selCells().some((c) => c.bar >= len)) setPicked(new Set([...picked()].filter((k) => cellOf(k).bar < len)));
  });

  /** The pattern in every selected cell when they all hold the same one; null when they differ. */
  const selValue = () => {
    const cells = selCells();
    if (cells.length === 0) return null;
    const v = arr().tracks[cells[0].track][cells[0].bar];
    return cells.every((c) => arr().tracks[c.track][c.bar] === v) ? v : null;
  };

  /** Show a pattern as the one to pick (and its bank). */
  const showBrush = (v: number) => {
    setBrush(v);
    if (v >= 0) setBank(Math.floor(v / PATTERNS_PER_BANK));
  };

  /** Select these cells, with c as the anchor. */
  const selectCells = (c: Cell, keys: Iterable<string>) => {
    setSel(c);
    setPicked(new Set(keys));
    const v = selValue();
    if (v !== null) showBrush(v);
    else setBrush(-2); // differ: no pattern lit
  };
  const select = (c: Cell) => selectCells(c, [keyOf(c)]);

  /** Every cell in the box from cell a to cell b (tracks by row). */
  const box = (a: Cell, b: Cell) => {
    const r0 = ROWS.indexOf(a.track);
    const r1 = ROWS.indexOf(b.track);
    const out: string[] = [];
    for (let r = Math.min(r0, r1); r <= Math.max(r0, r1); r++) {
      for (let bar = Math.min(a.bar, b.bar); bar <= Math.max(a.bar, b.bar); bar++) out.push(keyOf({ track: ROWS[r], bar }));
    }
    return out;
  };

  /** Shift-click: add the cell to the selection, or take it out. */
  const toggle = (c: Cell) => {
    const next = new Set(picked());
    if (next.has(keyOf(c))) {
      next.delete(keyOf(c));
      if (next.size === 0) return select(c);
      const anchor = sel() && keyOf(sel()!) !== keyOf(c) ? sel()! : cellOf([...next][0]);
      selectCells(anchor, next);
    } else {
      next.add(keyOf(c));
      selectCells(c, next);
    }
  };

  /** Set every selected cell (or the one given) to a pattern each: one undo step. */
  const setCells = (cells: Cell[], value: (c: Cell) => number) => {
    if (cells.length === 1) actions.setArrangementCell(cells[0].track, cells[0].bar, value(cells[0]));
    else actions.setArrangementCells(cells.map((c) => ({ ...c, pattern: value(c) })));
  };

  const choose = (p: number) => {
    showBrush(p);
    setCells(selCells(), () => p);
  };

  // Drag from a cell: select the box out to the cell under the pointer.
  let boxFrom: Cell | null = null;
  onMount(() => {
    const stop = () => (boxFrom = null);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    onCleanup(() => {
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
    });
  });
  const onGridOver = (e: PointerEvent) => {
    painter.over(e);
    if (!boxFrom) return;
    const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-arr-track]');
    if (!cell || !gridEl.contains(cell)) return;
    selectCells(boxFrom, box(boxFrom, { track: cell.dataset.arrTrack as TrackId, bar: Number(cell.dataset.arrBar) }));
  };

  const onCellDown = (e: PointerEvent, c: Cell, value: number) => {
    if (e.button !== 0) return;
    if (e.shiftKey) {
      e.preventDefault(); // no text selection
      toggle(c);
      return;
    }
    select(c);
    // Option-drag repeats this bar's pattern along the track; a plain drag selects a box.
    if (e.altKey) painter.start(e, { track: c.track, value }, gridEl);
    else {
      boxFrom = c;
      // Touch captures the pointer to the first cell; let go so the cells slid over hear it.
      const el = e.target as HTMLElement;
      if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
    }
  };

  const painter = createPainter<{ track: TrackId; value: number }>((cell, v) => {
    if (cell.dataset.arrTrack !== v.track) return;
    const bar = Number(cell.dataset.arrBar);
    if (arr().tracks[v.track][bar] !== v.value) actions.setArrangementCell(v.track, bar, v.value);
    select({ track: v.track, bar });
  });
  let gridEl!: HTMLDivElement;
  let scrollEl: HTMLDivElement | undefined;

  // Keys on a cell change every selected cell when it is one of them, else just that cell.
  const onCellKey = (e: KeyboardEvent, c: Cell) => {
    // With Ctrl, Cmd or Option a key is a command (copy, paste, undo, the browser's own), not a
    // pattern: Ctrl+C is not "bank C".
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const cells = picked().has(keyOf(c)) ? selCells() : [c];
    const at = (x: Cell) => arr().tracks[x.track][x.bar];
    const set = (value: (x: Cell) => number) => {
      e.preventDefault();
      setCells(cells, value);
      const v = selValue();
      if (v !== null) showBrush(v);
    };
    if (/^[1-8]$/.test(e.key)) set(() => bank() * PATTERNS_PER_BANK + Number(e.key) - 1);
    else if (/^[a-d]$/i.test(e.key)) {
      const b = e.key.toLowerCase().charCodeAt(0) - 97;
      setBank(b);
      set((x) => b * PATTERNS_PER_BANK + (at(x) >= 0 ? at(x) % PATTERNS_PER_BANK : 0));
    } else if (e.key === 'Delete' || e.key === 'Backspace' || e.key === '0' || e.key === '-') set(() => -1);
    else if ((e.key === 'Enter' || e.key === ' ') && brush() >= -1) set(() => brush());
    else if (e.key === '+' || e.key === '=') set((x) => Math.min(PATTERN_COUNT - 1, at(x) + 1));
    else if (e.key === '_') set((x) => Math.max(-1, at(x) - 1));
  };

  // --- copy and paste of bars -----------------------------------------------------------------
  // Ctrl or Cmd + C copies the selected bars, and Ctrl or Cmd + V pastes them from the first
  // selected bar on. Bars of one track go into the track that is pasted on, so a line can be
  // given to another instrument; bars of several tracks keep their tracks and only move in time,
  // so a part of the song lands where it is pasted whichever row was clicked. What would go past
  // the end of the song is left out. The pasted bars are selected, and pasting again while they
  // still are puts the next copy right after them: paste three times for three repeats.
  const selKey = () => [...picked()].sort().join(' ');
  let pasted: { sel: string; next: number } | null = null;

  const copyBars = () => {
    const cells = selCells();
    if (cells.length === 0) return;
    const rows = cells.map((c) => ROWS.indexOf(c.track));
    const first = Math.min(...cells.map((c) => c.bar));
    barClip = {
      cells: cells.map((c, i) => ({ row: rows[i], bar: c.bar - first, pattern: arr().tracks[c.track][c.bar] })),
      top: Math.min(...rows),
      width: Math.max(...cells.map((c) => c.bar)) - first + 1,
      oneTrack: new Set(rows).size === 1,
    };
    actions.notify('info', `Copied ${cells.length} bar${cells.length === 1 ? '' : 's'}.`);
  };

  const pasteBars = () => {
    const clip = barClip;
    if (!clip) return actions.notify('info', 'Nothing to paste: select bars and copy them first.');
    const target = selCells();
    if (target.length === 0) return actions.notify('info', 'Select the bar to paste at first.');
    const again = pasted && pasted.sel === selKey();
    const at = again ? pasted!.next : Math.min(...target.map((c) => c.bar));
    const down = clip.oneTrack ? Math.min(...target.map((c) => ROWS.indexOf(c.track))) - clip.top : 0;
    const cells = clip.cells
      .map((c) => ({ track: ROWS[c.row + down], bar: at + c.bar, pattern: c.pattern }))
      .filter((c) => c.track !== undefined && c.bar < arr().length);
    if (cells.length === 0) return actions.notify('info', 'No room to paste: the song ends here.');
    actions.setArrangementCells(cells);
    const corner = cells.reduce((a, c) => (c.bar < a.bar || (c.bar === a.bar && ROWS.indexOf(c.track) < ROWS.indexOf(a.track)) ? c : a));
    selectCells({ track: corner.track, bar: corner.bar }, cells.map(keyOf));
    pasted = { sel: selKey(), next: at + clip.width };
  };

  let bodyEl!: HTMLDivElement;
  onMount(() => {
    // The keys are the arrangement's while the pointer is over it, or while one of its bars has
    // the keyboard focus and the pointer is over nothing that has settings of its own to copy
    // (there the same keys copy and paste those: see settingsClip.ts). This listens first, on the
    // way down, so the pointer decides also when the focus is still in a panel that has settings.
    let under: Element | null = null;
    const onOver = (e: PointerEvent) => {
      under = e.target instanceof Element ? e.target : null;
    };
    const here = () => {
      const over = under?.isConnected ? under : null;
      if (over && bodyEl.contains(over)) return true;
      return gridEl.contains(document.activeElement) && !over?.closest('[data-settings]');
    };
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.repeat) return;
      const key = e.key.toLowerCase();
      if (key !== 'c' && key !== 'v') return;
      if (isTyping(e) || !here()) return;
      // Text that is selected is what Copy means, and with no bars selected there is nothing to copy.
      if (key === 'c' && (window.getSelection()?.toString() || picked().size === 0)) return;
      e.preventDefault();
      if (key === 'c') copyBars();
      else pasteBars();
    };
    window.addEventListener('pointerover', onOver, true);
    window.addEventListener('keydown', onKey, true);
    onCleanup(() => {
      window.removeEventListener('pointerover', onOver, true);
      window.removeEventListener('keydown', onKey, true);
    });
  });

  // Play position: one element moved with a transform.
  const posBars = () => {
    const t = state.transport;
    return t.mode === 'song' ? t.step / STEPS_PER_BAR : t.startBar;
  };

  // How far the bars are scrolled sideways, in bars: a playhead left of that is under the track
  // names (which show it through the gaps between them), so it is hidden.
  const [scrolledBars, setScrolledBars] = createSignal(0);
  const onScroll = (e: Event) => {
    const el = e.currentTarget as HTMLElement;
    const barW = parseFloat(getComputedStyle(gridEl).getPropertyValue('--bar-w')) || 44;
    setScrolledBars(el.scrollLeft / barW);
  };

  return (
    <section
      class="arrangement"
      classList={{ open: open(), 'song-mode': songMode(), shown: page() === 'song' }}
      aria-label="Arrangement"
      data-page="song"
    >
      <div class="arr-toolbar">
        <button
          type="button"
          class="arr-toggle"
          aria-expanded={open()}
          onClick={() => setOpen(!open())}
          title={open() ? 'Hide the arrangement' : 'Show the arrangement'}
        >
          <CaretDown class="chev" />
          <span class="arr-title">Arrangement</span>
        </button>
        {/* Hidden by a class (not left out) while closed: on a phone the arrangement is a page of
            its own, always open, whatever this toggle says. */}
        <div class="arr-controls" classList={{ closed: !open(), live: songMode() && state.transport.live }}>
          <Show when={songMode() && state.transport.live}>
            <LiveStrip />
          </Show>
          <Stepper
            value={arr().length}
            min={1}
            max={MAX_SONG_BARS}
            label="Song length in bars"
            caption="Bars"
            title="Song length in bars. New bars repeat the last bar."
            onChange={(v) => actions.setSongLength(v)}
            attrs={{ 'data-song-length': arr().length }}
          />
          <div class="loop-group" classList={{ on: arr().loop.enabled }}>
            <button
              type="button"
              class="tgl loop-toggle"
              aria-pressed={arr().loop.enabled}
              title="Loop: in song mode, repeat the bars between start and end"
              data-loop="enabled"
              onClick={() => actions.setLoop({ enabled: !arr().loop.enabled })}
            >
              <RepeatIcon class="loop-icon" /> Loop
            </button>
            <Stepper
              value={arr().loop.start}
              min={0}
              max={arr().loop.end - 1}
              label="Loop start bar"
              caption="from"
              display={(v) => String(v + 1)}
              onChange={(v) => actions.setLoop({ start: v })}
              attrs={{ 'data-loop': 'start' }}
            />
            <Stepper
              value={arr().loop.end}
              min={arr().loop.start + 1}
              max={arr().length}
              label="Loop end bar (last bar played)"
              caption="to"
              onChange={(v) => actions.setLoop({ end: v })}
              attrs={{ 'data-loop': 'end' }}
            />
          </div>
          <Show when={Object.values(state.automated).some(Boolean)}>
            <button
              type="button"
              class="tool"
              title="Remove all recorded knob automation from the song"
              onClick={() => actions.clearAutomation()}
            >
              Clear all automation
            </button>
          </Show>
        </div>
      </div>

      <div ref={bodyEl} class="arr-body">
        <div class="arr-picker" role="group" aria-label="Pattern for the selected bars">
          <div class="seg banks">
            <For each={BANKS}>
              {(b) => (
                <button type="button" class="bank" classList={{ viewing: bank() === b }} aria-pressed={bank() === b} onClick={() => setBank(b)} title={`Show bank ${BANK_NAMES[b]}`}>
                  {BANK_NAMES[b]}
                </button>
              )}
            </For>
          </div>
          <div class="seg slots">
            <For each={SLOTS}>
              {(slot) => {
                const p = () => bank() * PATTERNS_PER_BANK + slot;
                return (
                  <button
                    type="button"
                    class="slot"
                    classList={{ selected: brush() === p() }}
                    aria-pressed={brush() === p()}
                    data-arr-pick={p()}
                    title={`Put ${patternName(p())} in the selected bars`}
                    onClick={() => choose(p())}
                  >
                    {patternName(p())}
                  </button>
                );
              }}
            </For>
            <button
              type="button"
              class="slot slot-empty"
              classList={{ selected: brush() === -1 }}
              aria-pressed={brush() === -1}
              data-arr-pick={-1}
              title="Make the selected bars silent"
              onClick={() => choose(-1)}
            >
              Empty
            </button>
          </div>
          <span class="arr-picker-label">
            <Show when={selCells().length > 0}>
              {selCells().length === 1 ? (
                <>
                  {TRACK_LABELS[selCells()[0].track]}, bar {selCells()[0].bar + 1}:{' '}
                </>
              ) : (
                <>{selCells().length} bars: </>
              )}
              <strong>{selValue() === null ? 'mixed' : selValue() === -1 ? 'empty' : patternName(selValue()!)}</strong>
            </Show>
          </span>
        </div>

        <div class="arr-scroll-wrap" classList={{ scrolled: scrolledBars() > 0 }}>
          <div ref={scrollEl} class="arr-scroll" onScroll={onScroll}>
            <div
              ref={gridEl}
              class="arr-grid"
              style={{ '--bars': arr().length }}
              role="grid"
              aria-label="Song arrangement"
              onKeyDown={gridKeyNav}
              onPointerOver={onGridOver}
            >
              <div class="arr-ruler" classList={{ sectioned: arr().sections.length > 0 }} role="row">
                <span class="arr-corner">Bar</span>
                <div class="arr-ruler-bars">
                  <Index each={arr().tracks.bass1}>
                    {(_, bar) => (
                      <button
                        type="button"
                        class="ruler-bar"
                        classList={{
                          start: state.transport.startBar === bar,
                          queued: state.transport.jumpBar === bar,
                          inloop: arr().loop.enabled && bar >= arr().loop.start && bar < arr().loop.end,
                        }}
                        data-locate={bar}
                        title={
                          state.transport.jumpBar === bar
                            ? `Playback goes to bar ${bar + 1} when this bar ends\nShift-click to go there at once`
                            : state.transport.playing && state.transport.mode === 'song'
                              ? `Go to bar ${bar + 1} when this bar ends\nShift-click to go there at once`
                              : `Start playback from bar ${bar + 1}`
                        }
                        onClick={(e) => actions.locate(bar, e.shiftKey)}
                      >
                        {bar + 1}
                      </button>
                    )}
                  </Index>
                  <For each={arr().sections}>
                    {(sec, i) => {
                      const playing = () => sectionAt(arr(), state.transport.playing ? state.transport.bar : state.transport.startBar);
                      return (
                        <div
                          class="section-band"
                          classList={{ once: sec.mode === 'once', playing: playing() === i(), played: i() < playing() }}
                          title={`${sec.name || `Section ${i() + 1}`}: ${sec.mode === 'once' ? 'plays once' : 'loops'}`}
                          style={{
                            transform: `translateX(calc(${sec.start} * var(--bar-w)))`,
                            width: `calc(${sectionEnd(arr(), i()) - sec.start} * var(--bar-w))`,
                          }}
                        >
                          <span>
                            {sec.mode === 'once' ? '→ ' : '↻ '}
                            {sec.name}
                          </span>
                        </div>
                      );
                    }}
                  </For>
                  <Show when={arr().loop.enabled}>
                    <div
                      class="loop-band"
                      aria-hidden="true"
                      style={{
                        transform: `translateX(calc(${arr().loop.start} * var(--bar-w)))`,
                        width: `calc(${arr().loop.end - arr().loop.start} * var(--bar-w))`,
                      }}
                    />
                  </Show>
                </div>
              </div>
              <div class="arr-rows">
                <For each={ROWS}>
                  {(t, r) => (
                    <div class="arr-row" role="row" style={{ '--hue': TRACK_HUES[t] }}>
                      <span class="arr-track">{TRACK_LABELS[t]}</span>
                      <div class="arr-cells">
                        <Index each={arr().tracks[t]}>
                          {(value, bar) => (
                            <button
                              type="button"
                              class="arr-cell"
                              role="gridcell"
                              tabIndex={r() === 0 && bar === 0 ? 0 : -1}
                              data-r={r()}
                              data-c={bar}
                              data-paint=""
                              data-arr-track={t}
                              data-arr-bar={bar}
                              classList={{
                                filled: value() >= 0,
                                sel: picked().has(`${t}:${bar}`),
                                repeat: bar > 0 && value() >= 0 && arr().tracks[t][bar - 1] === value(),
                              }}
                              aria-label={`${TRACK_LABELS[t]} bar ${bar + 1}: ${value() >= 0 ? patternName(value()) : 'empty'}`}
                              onPointerDown={(e) => onCellDown(e, { track: t, bar }, value())}
                              onFocus={() => {
                                // Arrow keys move here: select just this cell (a click has already chosen).
                                if (!picked().has(`${t}:${bar}`)) select({ track: t, bar });
                              }}
                              onClick={(e) => {
                                if (e.detail === 0) select({ track: t, bar });
                              }}
                              onKeyDown={(e) => onCellKey(e, { track: t, bar })}
                            >
                              {value() >= 0 ? patternName(value()) : ''}
                            </button>
                          )}
                        </Index>
                      </div>
                    </div>
                  )}
                </For>
                <div ref={laneEl} class="lane" role="group" aria-label="Automation lane">
                  <AutomationLane />
                </div>
                <div
                  class="arr-playhead"
                  classList={{ live: songMode() && state.transport.playing, hidden: posBars() < scrolledBars() - 0.01 }}
                  aria-hidden="true"
                  style={{ transform: `translateX(calc(${posBars()} * var(--bar-w)))` }}
                />
              </div>
            </div>
          </div>
          <div class="arr-side-shadow" aria-hidden="true" />
          <HScrollbar target={() => scrollEl} />
        </div>
      </div>
    </section>
  );
}
