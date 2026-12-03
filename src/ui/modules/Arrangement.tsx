import { For, Index, Show, createEffect, createSelector, createSignal, on } from 'solid-js';
import {
  BANK_NAMES,
  MAX_SONG_BARS,
  PATTERN_COUNT,
  PATTERNS_PER_BANK,
  STEPS_PER_BAR,
  TRACK_IDS,
  patternName,
  type TrackId,
} from '../../model/ids';
import { Stepper } from '../controls/Stepper';
import { AutomationLane } from './AutomationLane';
import { laneReveal } from '../laneFocus';
import { TRACK_HUES, TRACK_LABELS, useStore } from '../ctx';
import { gridKeyNav } from './gridNav';
import { createPainter } from './paint';

const BANKS = [0, 1, 2, 3];
const SLOTS = [0, 1, 2, 3, 4, 5, 6, 7];

interface Cell {
  track: TrackId;
  bar: number;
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

  const [sel, setSel] = createSignal<Cell | null>(null);
  const isSel = createSelector<string | null, string>(() => {
    const s = sel();
    return s ? `${s.track}:${s.bar}` : null;
  });
  const [brush, setBrush] = createSignal(0);
  const [bank, setBank] = createSignal(0);

  // Keep the selection inside the song when it shrinks.
  createEffect(() => {
    const s = sel();
    if (s && s.bar >= arr().length) setSel(null);
  });

  const selValue = () => {
    const s = sel();
    return s ? arr().tracks[s.track][s.bar] : null;
  };

  const select = (c: Cell) => {
    setSel(c);
    const v = arr().tracks[c.track][c.bar];
    if (v >= 0) {
      setBrush(v);
      setBank(Math.floor(v / PATTERNS_PER_BANK));
    } else setBrush(-1);
  };

  const choose = (p: number) => {
    setBrush(p);
    const s = sel();
    if (s) actions.setArrangementCell(s.track, s.bar, p);
  };

  const painter = createPainter<{ track: TrackId; value: number }>((cell, v) => {
    if (cell.dataset.arrTrack !== v.track) return;
    const bar = Number(cell.dataset.arrBar);
    if (arr().tracks[v.track][bar] !== v.value) actions.setArrangementCell(v.track, bar, v.value);
    setSel({ track: v.track, bar });
  });
  let gridEl!: HTMLDivElement;

  const onCellKey = (e: KeyboardEvent, c: Cell) => {
    const cur = arr().tracks[c.track][c.bar];
    const set = (v: number) => {
      e.preventDefault();
      actions.setArrangementCell(c.track, c.bar, v);
      setBrush(v);
      if (v >= 0) setBank(Math.floor(v / PATTERNS_PER_BANK));
    };
    if (/^[1-8]$/.test(e.key)) set(bank() * PATTERNS_PER_BANK + Number(e.key) - 1);
    else if (/^[a-d]$/i.test(e.key)) {
      const b = e.key.toLowerCase().charCodeAt(0) - 97;
      setBank(b);
      set(b * PATTERNS_PER_BANK + (cur >= 0 ? cur % PATTERNS_PER_BANK : 0));
    } else if (e.key === 'Delete' || e.key === 'Backspace' || e.key === '0' || e.key === '-') set(-1);
    else if (e.key === 'Enter' || e.key === ' ') set(brush());
    else if (e.key === '+' || e.key === '=') set(Math.min(PATTERN_COUNT - 1, cur + 1));
    else if (e.key === '_') set(Math.max(-1, cur - 1));
  };

  // Play position: one element moved with a transform.
  const posBars = () => {
    const t = state.transport;
    return t.mode === 'song' ? t.step / STEPS_PER_BAR : t.startBar;
  };

  return (
    <section class="arrangement" classList={{ open: open(), 'song-mode': songMode() }} aria-label="Arrangement">
      <div class="arr-toolbar">
        <button
          type="button"
          class="arr-toggle"
          aria-expanded={open()}
          onClick={() => setOpen(!open())}
          title={open() ? 'Hide the arrangement' : 'Show the arrangement'}
        >
          <span class="chev" aria-hidden="true">{open() ? '▾' : '▸'}</span>
          <span class="arr-title">Arrangement</span>
        </button>
        <span class="arr-mode-note">
          {songMode()
            ? 'Playback follows these bars.'
            : 'Not playing in pattern mode. Switch to Song to play it.'}
        </span>
        <Show when={open()}>
          <div class="arr-controls">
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
                <span class="lamp" aria-hidden="true" /> Loop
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
        </Show>
      </div>

      <div class="arr-body">
        <div class="arr-picker" role="group" aria-label="Pattern for the selected bar">
          <span class="arr-picker-label">
            <Show when={sel()} fallback={<>Pick a bar, then a pattern. Drag from a bar to repeat it.</>}>
              {(s) => (
                <>
                  {TRACK_LABELS[s().track]}, bar {s().bar + 1}:{' '}
                  <strong>{selValue() === -1 ? 'empty' : patternName(selValue() ?? 0)}</strong>
                </>
              )}
            </Show>
          </span>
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
                    title={`Put ${patternName(p())} in the selected bar`}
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
              title="Make the selected bar silent for this track"
              onClick={() => choose(-1)}
            >
              Empty
            </button>
          </div>
        </div>

        <div class="arr-scroll">
          <div
            ref={gridEl}
            class="arr-grid"
            style={{ '--bars': arr().length }}
            role="grid"
            aria-label="Song arrangement"
            onKeyDown={gridKeyNav}
            onPointerOver={(e) => painter.over(e)}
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
                              sel: isSel(`${t}:${bar}`),
                              repeat: bar > 0 && value() >= 0 && arr().tracks[t][bar - 1] === value(),
                            }}
                            aria-label={`${TRACK_LABELS[t]} bar ${bar + 1}: ${value() >= 0 ? patternName(value()) : 'empty'}`}
                            onPointerDown={(e) => {
                              if (e.button !== 0) return;
                              select({ track: t, bar });
                              painter.start(e, { track: t, value: value() }, gridEl);
                            }}
                            onFocus={() => {
                              const s = sel();
                              if (!s || s.track !== t || s.bar !== bar) select({ track: t, bar });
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
                classList={{ live: songMode() && state.transport.playing }}
                aria-hidden="true"
                style={{ transform: `translateX(calc(${posBars()} * var(--bar-w)))` }}
              />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
