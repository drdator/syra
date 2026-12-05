import { For, Index, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount } from 'solid-js';
import {
  BANK_NAMES,
  MAX_SONG_BARS,
  MAX_TRANSPOSE,
  PATTERN_COUNT,
  PATTERNS_PER_BANK,
  STEPS_PER_BAR,
  TRACK_IDS,
  patternName,
  type TrackId,
} from '../../model/ids';
import { Stepper } from '../controls/Stepper';
import { HScrollbar } from '../controls/HScrollbar';
import { CaretDown, RepeatIcon } from '../icons';
import { AutomationLane } from './AutomationLane';
import { laneReveal } from '../laneFocus';
import { TRACK_HUES, TRACK_LABELS, useStore } from '../ctx';
import { gridKeyNav } from './gridNav';
import { createPainter } from './paint';

const BANKS = [0, 1, 2, 3];
const SLOTS = [0, 1, 2, 3, 4, 5, 6, 7];

/** The rows of the grid: a row of patterns per track, then the row that transposes the bars. */
type Row = TrackId | 'transpose';
const ROWS: readonly Row[] = [...TRACK_IDS, 'transpose'];
const TRANSPOSE_ROW = TRACK_IDS.length;
/** Quick picks of the transpose row: an octave, a fifth and a fourth either way. */
const TRANSPOSE_PICKS = [-12, -7, -5, 0, 5, 7, 12];

interface Cell {
  track: Row;
  bar: number;
}

const isTranspose = (c: Cell) => c.track === 'transpose';

/** Semitones as printed: +5, −3, 0. */
export function semitones(v: number): string {
  return v > 0 ? `+${v}` : v < 0 ? `−${-v}` : '0';
}

export function Arrangement() {
  const { state, actions } = useStore();
  const arr = () => state.song.arrangement;
  const songMode = () => state.transport.mode === 'song';

  // Collapsed by default in pattern mode; follows mode switches, user may override.
  const [open, setOpen] = createSignal(songMode());
  createEffect(on(songMode, (m) => setOpen(m), { defer: true }));
  // Asked to show a control's automation (from a knob's menu): open, and bring the lane into view.
  let laneEl: HTMLDivElement | undefined;
  createEffect(
    on(
      laneReveal,
      () => {
        setOpen(true);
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
    return { track: track as Row, bar: Number(bar) };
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

  /** What a cell holds: a pattern (-1 = none), or on the transpose row the bar's semitones. */
  const at = (c: Cell) => (c.track === 'transpose' ? arr().transpose[c.bar] : arr().tracks[c.track][c.bar]);
  /** The selection is on the transpose row (it is never on both kinds of row at once). */
  const transposing = () => selCells().length > 0 && isTranspose(selCells()[0]);

  /** What every selected cell holds when they all hold the same; null when they differ. */
  const selValue = () => {
    const cells = selCells();
    if (cells.length === 0) return null;
    const v = at(cells[0]);
    return cells.every((c) => at(c) === v) ? v : null;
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
    if (isTranspose(c)) return;
    const v = selValue();
    if (v !== null) showBrush(v);
    else setBrush(-2); // differ: no pattern lit
  };
  const select = (c: Cell) => selectCells(c, [keyOf(c)]);

  /**
   * Every cell in the box from cell a to cell b (tracks by row), of the kind a is: a box drawn
   * from a pattern stops short of the transpose row, and one drawn on that row stays on it.
   */
  const box = (a: Cell, b: Cell) => {
    const r0 = ROWS.indexOf(a.track);
    const r1 = isTranspose(a) ? r0 : Math.min(ROWS.indexOf(b.track), TRANSPOSE_ROW - 1);
    const out: string[] = [];
    for (let r = Math.min(r0, r1); r <= Math.max(r0, r1); r++) {
      for (let bar = Math.min(a.bar, b.bar); bar <= Math.max(a.bar, b.bar); bar++) out.push(keyOf({ track: ROWS[r], bar }));
    }
    return out;
  };

  /** Shift-click: add the cell to the selection, or take it out. */
  const toggle = (c: Cell) => {
    // Patterns and transpositions are not selected together: the other kind starts over.
    if (selCells().length > 0 && transposing() !== isTranspose(c)) return select(c);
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

  /** Set every selected cell (or the one given) to a pattern, or a transposition, each: one undo step. */
  const setCells = (cells: Cell[], value: (c: Cell) => number) => {
    const bars = cells.filter(isTranspose);
    if (bars.length > 0) return actions.setBarTranspose(bars.map((c) => ({ bar: c.bar, semitones: value(c) })));
    const cs = cells as { track: TrackId; bar: number }[];
    if (cs.length === 1) actions.setArrangementCell(cs[0].track, cs[0].bar, value(cs[0]));
    else actions.setArrangementCells(cs.map((c) => ({ ...c, pattern: value(c) })));
  };

  /** The transposition the stepper shows: the selected bars', or the anchor's when they differ. */
  const shownSemis = () => {
    const v = selValue();
    if (v !== null) return v;
    const a = sel();
    return (a && at(a)) || 0;
  };
  const clampSemis = (v: number) => Math.max(-MAX_TRANSPOSE, Math.min(MAX_TRANSPOSE, v));
  /** Move every selected bar's transposition by as much (so bars that differ keep their distance). */
  const nudge = (delta: number) => setCells(selCells(), (c) => clampSemis(at(c) + delta));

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
    selectCells(boxFrom, box(boxFrom, { track: cell.dataset.arrTrack as Row, bar: Number(cell.dataset.arrBar) }));
  };

  const onCellDown = (e: PointerEvent, c: Cell, value: number) => {
    if (e.button !== 0) return;
    if (e.shiftKey) {
      e.preventDefault(); // no text selection
      toggle(c);
      return;
    }
    select(c);
    // Option-drag repeats this bar's pattern (or transposition) along the row; a plain drag selects a box.
    if (e.altKey) painter.start(e, { track: c.track, value }, gridEl);
    else {
      boxFrom = c;
      // Touch captures the pointer to the first cell; let go so the cells slid over hear it.
      const el = e.target as HTMLElement;
      if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
    }
  };

  const painter = createPainter<{ track: Row; value: number }>((cell, v) => {
    if (cell.dataset.arrTrack !== v.track) return;
    const c = { track: v.track, bar: Number(cell.dataset.arrBar) };
    if (at(c) !== v.value) setCells([c], () => v.value);
    select(c);
  });
  let gridEl!: HTMLDivElement;
  let scrollEl: HTMLDivElement | undefined;

  // Keys on a cell change every selected cell when it is one of them, else just that cell.
  const onCellKey = (e: KeyboardEvent, c: Cell) => {
    const cells = picked().has(keyOf(c)) ? selCells() : [c];
    const set = (value: (x: Cell) => number) => {
      e.preventDefault();
      setCells(cells, value);
      if (isTranspose(c)) return;
      const v = selValue();
      if (v !== null) showBrush(v);
    };
    if (isTranspose(c)) {
      // A transposition: + and − a semitone, Page Up and Down an octave, 0 or Delete back to as written.
      if (e.key === '+' || e.key === '=') set((x) => clampSemis(at(x) + 1));
      else if (e.key === '-' || e.key === '_') set((x) => clampSemis(at(x) - 1));
      else if (e.key === 'PageUp') set((x) => clampSemis(at(x) + 12));
      else if (e.key === 'PageDown') set((x) => clampSemis(at(x) - 12));
      else if (e.key === 'Delete' || e.key === 'Backspace' || e.key === '0') set(() => 0);
      return;
    }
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
    <section class="arrangement" classList={{ open: open(), 'song-mode': songMode() }} aria-label="Arrangement" data-page="song">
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
        <div class="arr-controls" classList={{ closed: !open() }}>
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

      <div class="arr-body">
        <div class="arr-picker" role="group" aria-label={transposing() ? 'Transposition of the selected bars' : 'Pattern for the selected bars'}>
          <Show when={transposing()}>
            <Stepper
              value={shownSemis()}
              min={-MAX_TRANSPOSE}
              max={MAX_TRANSPOSE}
              label="Transpose the selected bars, in semitones"
              caption="Semitones"
              title="Transpose the selected bars: the basses and the chords play this many semitones up or down"
              display={semitones}
              onChange={(v) => nudge(v - shownSemis())}
              attrs={{ 'data-arr-transpose': '' }}
            />
            <div class="seg slots">
              <For each={TRANSPOSE_PICKS}>
                {(v) => (
                  <button
                    type="button"
                    class="slot"
                    classList={{ selected: selValue() === v }}
                    aria-pressed={selValue() === v}
                    data-arr-semitones={v}
                    title={v === 0 ? 'Play the selected bars as written' : `Transpose the selected bars ${Math.abs(v)} semitones ${v > 0 ? 'up' : 'down'}`}
                    onClick={() => setCells(selCells(), () => v)}
                  >
                    {semitones(v)}
                  </button>
                )}
              </For>
            </div>
          </Show>
          <div class="seg banks" classList={{ away: transposing() }}>
            <For each={BANKS}>
              {(b) => (
                <button type="button" class="bank" classList={{ viewing: bank() === b }} aria-pressed={bank() === b} onClick={() => setBank(b)} title={`Show bank ${BANK_NAMES[b]}`}>
                  {BANK_NAMES[b]}
                </button>
              )}
            </For>
          </div>
          <div class="seg slots" classList={{ away: transposing() }}>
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
                  {isTranspose(selCells()[0]) ? 'Transpose' : TRACK_LABELS[selCells()[0].track as TrackId]}, bar {selCells()[0].bar + 1}:{' '}
                </>
              ) : (
                <>{selCells().length} bars: </>
              )}
              <strong>
                {selValue() === null
                  ? 'mixed'
                  : transposing()
                    ? selValue() === 0 ? 'as written' : `${semitones(selValue()!)} semitone${Math.abs(selValue()!) === 1 ? '' : 's'}`
                    : selValue() === -1 ? 'empty' : patternName(selValue()!)}
              </strong>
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
              <div class="arr-ruler" role="row">
                <span class="arr-corner">Bar</span>
                <div class="arr-ruler-bars">
                  <Index each={arr().tracks.bass1}>
                    {(_, bar) => (
                      <button
                        type="button"
                        class="ruler-bar"
                        classList={{
                          start: state.transport.startBar === bar,
                          inloop: arr().loop.enabled && bar >= arr().loop.start && bar < arr().loop.end,
                        }}
                        data-locate={bar}
                        title={`Start playback from bar ${bar + 1}`}
                        onClick={() => actions.locate(bar)}
                      >
                        {bar + 1}
                      </button>
                    )}
                  </Index>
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
                <For each={TRACK_IDS}>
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
                <div class="arr-row arr-row-transpose" role="row">
                  <span class="arr-track" title="Transpose: in song mode, the basses and the chords of a bar play this many semitones up or down">
                    Transpose
                  </span>
                  <div class="arr-cells">
                    <Index each={arr().transpose}>
                      {(value, bar) => (
                        <button
                          type="button"
                          class="arr-cell"
                          role="gridcell"
                          tabIndex={-1}
                          data-r={TRANSPOSE_ROW}
                          data-c={bar}
                          data-paint=""
                          data-arr-track="transpose"
                          data-arr-bar={bar}
                          classList={{
                            filled: value() !== 0,
                            sel: picked().has(`transpose:${bar}`),
                            repeat: bar > 0 && value() !== 0 && arr().transpose[bar - 1] === value(),
                          }}
                          aria-label={`Transpose bar ${bar + 1}: ${value() === 0 ? 'as written' : `${Math.abs(value())} semitone${Math.abs(value()) === 1 ? '' : 's'} ${value() > 0 ? 'up' : 'down'}`}`}
                          onPointerDown={(e) => onCellDown(e, { track: 'transpose', bar }, value())}
                          onFocus={() => {
                            if (!picked().has(`transpose:${bar}`)) select({ track: 'transpose', bar });
                          }}
                          onClick={(e) => {
                            if (e.detail === 0) select({ track: 'transpose', bar });
                          }}
                          onKeyDown={(e) => onCellKey(e, { track: 'transpose', bar })}
                        >
                          {value() !== 0 ? semitones(value()) : ''}
                        </button>
                      )}
                    </Index>
                  </div>
                </div>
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
