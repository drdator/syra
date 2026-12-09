/**
 * The automation lane: one control's automation over the bars of the song, under the arrangement
 * and scrolling with it. It shows the control last touched, or the one picked in its menu.
 *
 * A knob glides in a straight line from point to point (two points at the same time make a
 * jump); a switch or a menu holds each value until its next point. In the lane:
 *  - click on the line: a point there, on the line, that follows the pointer while the button is
 *    held (so click-and-drag bends the line);
 *  - drag from empty space: a box; the points in it are selected (Shift adds to the selection);
 *    a click on empty space clears the selection;
 *  - drag a point: it moves, with the other selected points (Shift-click a point to add it to the
 *    selection or take it out); points move up and down and along, but not past the points that
 *    stay; the first point (where the song starts) only up and down;
 *  - Option (Alt) drag: draw freehand; after the drawn stretch the curve goes on as it was;
 *  - a double-click or a right-click on a point deletes it; Delete or Backspace deletes the
 *    selected points; Escape clears the selection; arrow keys move the selection (Shift: more).
 * Times snap to whole steps; hold Shift while dragging to place freely. Each drag is one undo step.
 */
import { Index, Show, createEffect, createMemo, createSignal, on } from 'solid-js';
import { CaretDown } from '../icons';
import { STEPS_PER_BAR } from '../../model/ids';
import { collapseRuns, isRamped, paramPoints, simplifyPoints, valueAt } from '../../model/automation';
import { PARAMS, paramMax, paramSpec, type ParamId } from '../../model/params';
import { useParamText, useStore } from '../ctx';
import { paramName } from '../format';
import { laneParam, pickLaneParam } from '../laneFocus';

export type Point = { t: number; v: number };

/** Keep the pointer while dragging (ignored where the pointer cannot be captured). */
function capture(el: Element, e: PointerEvent) {
  try {
    el.setPointerCapture(e.pointerId);
  } catch {
    // not a live pointer
  }
}

/** Follow a drag until the button comes up. */
function drag(el: Element, onMove: (m: PointerEvent) => void, onUp: (m: PointerEvent | null) => void) {
  const move = (m: Event) => onMove(m as PointerEvent);
  const up = (m: Event) => {
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', up);
    el.removeEventListener('pointercancel', up);
    onUp(m.type === 'pointerup' ? (m as PointerEvent) : null);
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
}

const GROUPS: { head: string; label: string }[] = [
  { head: 'bass1', label: 'Bass 1' },
  { head: 'bass2', label: 'Bass 2' },
  { head: 'drumA', label: 'Drum A' },
  { head: 'drumB', label: 'Drum B' },
  { head: 'chord', label: 'Chords' },
  { head: 'sampler', label: 'Sampler' },
  { head: 'pcf', label: 'Filter' },
  { head: 'delay', label: 'Delay' },
  { head: 'reverb', label: 'Reverb' },
  { head: 'dist', label: 'Distortion' },
  { head: 'comp', label: 'Compressor' },
  { head: 'duck', label: 'Ducker' },
  { head: 'master', label: 'Master' },
];

/** The instrument or unit a control belongs to, as the menu groups them. */
export function groupLabel(id: ParamId): string {
  const head = id.split('.')[0];
  return GROUPS.find((g) => g.head === head)?.label ?? head;
}

/**
 * The control's name without its instrument ("Closed Hat Decay" for Drum B Closed Hat Decay).
 * `full` is its whole name, when that is not the plain one (the chord synth's follow its mode).
 */
export function shortName(id: ParamId, full = paramName(id)): string {
  const group = groupLabel(id);
  return full.startsWith(`${group} `) ? full.slice(group.length + 1) : full;
}

/** How close (px) to the line a click must be to land on it. */
const NEAR_PX = 6;

/** Bar and step of a time in steps, as people count them (from 1). */
export function whereText(t: number): string {
  const s = Math.floor(t + 1e-9);
  const bar = Math.floor(s / STEPS_PER_BAR) + 1;
  const step = (s % STEPS_PER_BAR) + 1;
  return `bar ${bar}, step ${step}`;
}

/** The value of a curve at t: ramped (a knob) or held (a switch or a menu). */
export function curveAt(points: readonly Point[], t: number, ramped: boolean): number {
  if (points.length === 0) return 0;
  let i = 0;
  while (i + 1 < points.length && points[i + 1].t <= t) i++;
  const a = points[i];
  const b = points[i + 1];
  if (!ramped || !b || t < a.t || b.t <= a.t) return a.v;
  return a.v + ((b.v - a.v) * (t - a.t)) / (b.t - a.t);
}

/** Drop points that change nothing: a value repeated where it is held, or an exact duplicate. */
export function compactPoints(points: readonly Point[], ramped = false): Point[] {
  const out: Point[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && last.t === p.t && last.v === p.v) continue;
    if (!ramped && last && last.v === p.v) continue;
    out.push(p);
  }
  return ramped ? simplifyPoints(out, 0) : out;
}

/**
 * The curve after drawing `drawn` (step -> value) over `base`. Outside the drawn stretch the
 * curve is as it was. A held curve: each drawn step holds its value, and after the stretch the
 * value it had comes back. A ramped curve: it jumps onto the drawn line where the stretch starts
 * and back onto the old curve where it ends; the drawn line keeps the points it needs.
 */
export function drawOver(base: readonly Point[], drawn: ReadonlyMap<number, number>, total: number, ramped = false, tolerance = 0.01): Point[] {
  const steps = [...drawn.keys()].sort((a, b) => a - b);
  const lo = steps[0];
  const hi = steps[steps.length - 1];
  const at = (t: number) => curveAt(base, t, ramped);
  if (!ramped) {
    const out: Point[] = base.filter((p) => p.t < lo || p.t >= hi + 1);
    for (const s of steps) out.push({ t: s, v: drawn.get(s)! });
    const after = hi + 1;
    if (after < total && !base.some((p) => p.t === after)) out.push({ t: after, v: at(after) });
    if (!out.some((p) => p.t === 0)) out.push({ t: 0, v: at(0) });
    return compactPoints(out.sort((a, b) => a.t - b.t));
  }
  const line = simplifyPoints(
    steps.map((s) => ({ t: s, v: drawn.get(s)! })),
    tolerance,
  );
  const before = base.filter((p) => p.t < lo);
  const after = base.filter((p) => p.t > hi);
  const out: Point[] = [...before];
  if (lo > 0) out.push({ t: lo, v: at(lo) });
  out.push(...line);
  if (hi < total && hi > lo) out.push({ t: hi, v: at(hi) });
  out.push(...after);
  if (out[0].t !== 0) out.unshift({ t: 0, v: at(0) });
  return collapseRuns(compactPoints(out, true));
}

/**
 * Move the points at `sel` (indices into `base`) by dt steps and dv in value, as one: the first
 * point only up and down, and none past a point that stays. Values are clamped to 0..max and
 * rounded (to whole numbers when `whole`).
 */
export function movePoints(base: readonly Point[], sel: ReadonlySet<number>, dt: number, dv: number, total: number, max: number, whole: boolean): Point[] {
  let lo = -Infinity;
  let hi = Infinity;
  if (sel.has(0)) lo = hi = 0;
  for (const k of sel) {
    let prev = k - 1;
    while (prev >= 0 && sel.has(prev)) prev--;
    let next = k + 1;
    while (next < base.length && sel.has(next)) next++;
    const floor = prev < 0 ? 0 : base[prev].t === 0 ? 0.001 : base[prev].t;
    const ceil = next < base.length ? base[next].t : total - 0.001;
    lo = Math.max(lo, floor - base[k].t);
    hi = Math.min(hi, ceil - base[k].t);
  }
  const d = Math.min(hi, Math.max(lo, dt));
  return base.map((p, k) => {
    if (!sel.has(k)) return p;
    const v = Math.min(max, Math.max(0, p.v + dv));
    return { t: Math.round((p.t + d) * 1000) / 1000, v: whole ? Math.round(v) : Math.round(v * 1000) / 1000 };
  });
}

export function AutomationLane() {
  const { state, actions } = useStore();
  const names = useParamText();

  /** The control shown: the one touched or asked for, else the first automated one, else Bass 1 Cutoff. */
  const param = createMemo<ParamId>(() => {
    const asked = laneParam();
    if (asked) return asked;
    const first = PARAMS.find((p) => state.automated[p.id]);
    return first ? first.id : 'bass1.cutoff';
  });
  const spec = () => paramSpec(param());
  const ramped = () => isRamped(param());
  const whole = () => spec().kind !== 'knob';
  const max = () => paramMax(spec());
  const total = () => state.song.arrangement.length * STEPS_PER_BAR;
  const start = () => state.song.params[param()];
  const recorded = createMemo(() => paramPoints(state.song.automation, param()));
  /** What the lane draws: the recorded points, or the start value held through the song. */
  const points = (): Point[] => (recorded().length > 0 ? recorded() : [{ t: 0, v: start() }]);
  const frac = (v: number) => (max() > 0 ? v / max() : 0);

  const [sel, setSel] = createSignal<ReadonlySet<number>>(new Set());
  const [box, setBox] = createSignal<{ x: number; y: number; w: number; h: number } | null>(null);
  createEffect(on(param, () => setSel(new Set<number>()), { defer: true }));

  /** The line, in a box total() wide and 100 high: straight for a knob, steps for the others. */
  const path = () => {
    const pts = points();
    const y = (v: number) => (100 * (1 - frac(v))).toFixed(2);
    let d = `M 0 ${y(pts[0].v)}`;
    for (let i = 1; i < pts.length; i++) d += ramped() ? ` L ${pts[i].t} ${y(pts[i].v)}` : ` H ${pts[i].t} V ${y(pts[i].v)}`;
    return `${d} H ${total()}`;
  };

  let area!: HTMLDivElement;
  const rect = () => area.getBoundingClientRect();
  const stepAtX = (x: number) => ((x - rect().left) / rect().width) * total();
  const valueAtY = (y: number) => {
    const r = rect();
    const f = Math.min(1, Math.max(0, 1 - (y - r.top) / r.height));
    return whole() ? Math.round(f * max()) : Math.round(f * max() * 1000) / 1000;
  };
  const xOf = (t: number) => rect().left + (t / total()) * rect().width;
  const yOf = (v: number) => rect().top + (1 - frac(v)) * rect().height;
  const snap = (t: number, free: boolean) => (free ? Math.round(t * 1000) / 1000 : Math.round(t));

  const commit = (pts: Point[]) => {
    // Only the start value of a control that has no automation: that is just the control.
    if (recorded().length === 0 && pts.length === 1 && pts[0].t === 0) actions.setParam(param(), pts[0].v);
    else actions.setAutomationCurve(param(), pts);
  };

  /** Is the pointer on the line (within NEAR_PX), counting the upright parts of jumps and steps? */
  const onLine = (x: number, y: number) => {
    const pts = points();
    const t = stepAtX(x);
    if (Math.abs(y - yOf(curveAt(pts, t, ramped()))) <= NEAR_PX) return true;
    for (let i = 1; i < pts.length; i++) {
      const upright = ramped() ? pts[i].t === pts[i - 1].t : true;
      if (!upright || Math.abs(x - xOf(pts[i].t)) > NEAR_PX / 2) continue;
      const a = yOf(pts[i - 1].v);
      const b = yOf(pts[i].v);
      if (y >= Math.min(a, b) - NEAR_PX && y <= Math.max(a, b) + NEAR_PX) return true;
    }
    return false;
  };

  /** Drag the selected points (`base` is the curve when the drag began). */
  const dragSelection = (el: Element, e: PointerEvent, base: Point[], chosen: ReadonlySet<number>, begun = false) => {
    const id = param();
    const x0 = e.clientX;
    const y0 = e.clientY;
    const v0 = valueAtY(y0);
    if (!begun) actions.beginGesture(id);
    drag(
      el,
      (m) => {
        const dt = snap(stepAtX(m.clientX) - stepAtX(x0), m.shiftKey);
        const dv = valueAtY(m.clientY) - v0;
        commit(movePoints(base, chosen, dt, dv, total(), max(), whole()));
      },
      () => actions.endGesture(id),
    );
  };

  const onPointDown = (e: PointerEvent, i: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget as HTMLElement;
    el.focus();
    if (e.shiftKey) {
      const next = new Set(sel());
      if (next.has(i)) next.delete(i);
      else next.add(i);
      setSel(next);
      return;
    }
    const chosen = sel().has(i) ? sel() : new Set([i]);
    setSel(chosen);
    capture(el, e);
    dragSelection(el, e, points().map((p) => ({ ...p })), chosen);
  };

  const deleteIndices = (gone: ReadonlySet<number>) => {
    const out = points().filter((_, k) => k === 0 || !gone.has(k));
    setSel(new Set<number>());
    if (out.length === points().length) return;
    commit(out.length > 1 ? out : []);
  };

  /** Arrow keys: move the selection (or the focused point) a step or a notch; Shift: a bar or ten. */
  const nudge = (e: KeyboardEvent, chosen: ReadonlySet<number>) => {
    const big = e.shiftKey;
    const notch = whole() ? 1 : big ? 0.1 : 0.01;
    const steps = big ? STEPS_PER_BAR : 1;
    let dt = 0;
    let dv = 0;
    if (e.key === 'ArrowUp') dv = notch;
    else if (e.key === 'ArrowDown') dv = -notch;
    else if (e.key === 'ArrowRight') dt = steps;
    else if (e.key === 'ArrowLeft') dt = -steps;
    else return false;
    e.preventDefault();
    commit(movePoints(points(), chosen, dt, dv, total(), max(), whole()));
    return true;
  };

  const onPointKey = (e: KeyboardEvent, i: number) => {
    const chosen = sel().has(i) ? sel() : new Set([i]);
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      e.stopPropagation();
      deleteIndices(chosen);
      return;
    }
    if (nudge(e, chosen)) {
      setSel(chosen);
      e.stopPropagation();
    }
  };

  const onAreaKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') setSel(new Set<number>());
    else if ((e.key === 'Delete' || e.key === 'Backspace') && sel().size > 0) {
      e.preventDefault();
      deleteIndices(sel());
    } else if (sel().size > 0) nudge(e, sel());
  };

  // --- pressing on the lane, away from the points --------------------------------------------------
  const onAreaDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    area.focus({ preventScroll: true });
    capture(area, e);
    if (e.altKey) return drawFreehand(e);
    if (onLine(e.clientX, e.clientY)) return addOnLine(e);
    return boxSelect(e);
  };

  /** A point on the line where it was clicked, then dragged with the pointer. */
  const addOnLine = (e: PointerEvent) => {
    const pts = points().map((p) => ({ ...p }));
    const t = Math.min(total() - 0.001, Math.max(0, snap(stepAtX(e.clientX), e.shiftKey)));
    const same = pts.findIndex((p) => p.t === t);
    let k: number;
    let base: Point[];
    if (same >= 0) {
      k = same;
      base = pts;
    } else {
      const v = curveAt(pts, t, ramped());
      k = pts.findIndex((p) => p.t > t);
      if (k < 0) k = pts.length;
      base = [...pts.slice(0, k), { t, v: whole() ? Math.round(v) : Math.round(v * 1000) / 1000 }, ...pts.slice(k)];
    }
    const chosen = new Set([k]);
    setSel(chosen);
    // Adding the point and dragging it are one undo step.
    actions.beginGesture(param());
    commit(base);
    dragSelection(area, e, base, chosen, true);
  };

  /** A box from where it was pressed; the points inside are selected when it is let go. */
  const boxSelect = (e: PointerEvent) => {
    const r = rect();
    const x0 = e.clientX - r.left;
    const y0 = e.clientY - r.top;
    const adding = e.shiftKey;
    let moved = false;
    drag(
      area,
      (m) => {
        const x1 = m.clientX - r.left;
        const y1 = m.clientY - r.top;
        if (!moved && Math.abs(x1 - x0) + Math.abs(y1 - y0) < 4) return;
        moved = true;
        setBox({ x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) });
      },
      () => {
        const b = box();
        setBox(null);
        if (!moved || !b) {
          if (!adding) setSel(new Set<number>());
          return;
        }
        const next = new Set(adding ? sel() : []);
        points().forEach((p, k) => {
          const px = xOf(p.t) - r.left;
          const py = yOf(p.v) - r.top;
          if (px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) next.add(k);
        });
        setSel(next);
      },
    );
  };

  /** Option-drag: every step crossed gets the value under the pointer. */
  const drawFreehand = (e: PointerEvent) => {
    const id = param();
    const base = points().map((p) => ({ ...p }));
    const last = total() - 1;
    const stepOf = (m: PointerEvent) => Math.min(last, Math.max(0, Math.round(stepAtX(m.clientX))));
    let prevStep = stepOf(e);
    let prevV = valueAtY(e.clientY);
    const drawn = new Map<number, number>([[prevStep, prevV]]);
    setSel(new Set<number>());
    actions.beginGesture(id);
    const apply = () =>
      commit(
        drawn.size === 1
          ? [...base.filter((p) => p.t !== prevStep), { t: prevStep, v: prevV }].sort((a, b) => a.t - b.t)
          : drawOver(base, drawn, total(), ramped(), 0.01 * max()),
      );
    apply();
    drag(
      area,
      (m) => {
        const s = stepOf(m);
        const v = valueAtY(m.clientY);
        const dir = s >= prevStep ? 1 : -1;
        const n = Math.abs(s - prevStep);
        for (let k = 1; k <= n; k++) {
          const raw = prevV + ((v - prevV) * k) / n;
          drawn.set(prevStep + dir * k, whole() ? Math.round(raw) : Math.round(raw * 1000) / 1000);
        }
        drawn.set(s, v);
        prevStep = s;
        prevV = v;
        apply();
      },
      () => actions.endGesture(id),
    );
  };

  const groups = createMemo(() =>
    GROUPS.map((g) => ({ ...g, params: PARAMS.filter((p) => p.id.split('.')[0] === g.head) })).filter((g) => g.params.length > 0),
  );
  const automatedList = createMemo(() => PARAMS.filter((p) => state.automated[p.id]));
  // The menu shows the control in the lane (set once its options are there).
  let picker!: HTMLSelectElement;
  createEffect(() => {
    automatedList();
    groups();
    const id = param();
    if (picker && picker.value !== id) picker.value = id;
  });

  const nowValue = () => {
    const t = state.transport.mode === 'song' && state.transport.playing ? state.transport.step : state.transport.startBar * STEPS_PER_BAR;
    return valueAt(state.song.automation, param(), t, start());
  };

  return (
    <>
      <div class="lane-row" style={{ '--hue': 'var(--cool)' }}>
        {/* The sidebar cell: which control (instrument above, control below; the menu lies over
            both, invisible), its value at the play position, and Clear at the bottom. */}
        <div class="arr-track lane-side">
          <label class="lane-pick" title={`${names.name(param())}: pick the control shown in the lane`}>
            <span class="lane-pick-group" aria-hidden="true">
              {groupLabel(param())}
              <CaretDown class="lane-pick-arrow" />
            </span>
            <span class="lane-pick-name" aria-hidden="true">
              {shortName(param(), names.name(param()))}
            </span>
            <select ref={picker} data-lane-param aria-label="Control shown in the automation lane" onChange={(e) => pickLaneParam(e.currentTarget.value.replace(/^auto:/, '') as ParamId)}>
              <Show when={automatedList().length > 0}>
                <optgroup label="Automated">
                  {automatedList().map((p) => (
                    // A value of its own, so the browser never takes this copy for the one below.
                    <option value={`auto:${p.id}`}>{names.name(p.id)}</option>
                  ))}
                </optgroup>
              </Show>
              {groups().map((g) => (
                <optgroup label={g.label}>
                  {g.params.map((p) => (
                    <option value={p.id}>
                      {names.name(p.id)}
                      {state.automated[p.id] ? ' •' : ''}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
          <span class="lane-now" title="The value at the play position">
            {names.text(param(), nowValue())}
            <Show when={sel().size > 1}>
              <span class="lane-sel">{sel().size} selected</span>
            </Show>
          </span>
          <Show when={state.automated[param()]}>
            <button type="button" class="tool lane-clear" data-lane-clear onClick={() => actions.clearAutomation(param())}>
              Clear
            </button>
          </Show>
        </div>
        <div
          ref={area}
          class="lane-area"
          classList={{ empty: recorded().length === 0, dense: points().length > state.song.arrangement.length * 3 }}
          role="group"
          tabIndex={0}
          aria-label={`Automation of ${names.name(param())}`}
          data-lane-area
          onPointerDown={onAreaDown}
          onKeyDown={onAreaKey}
          onContextMenu={(e) => e.preventDefault()}
        >
          <span class="lane-scale lane-scale-top" aria-hidden="true">
            {names.text(param(), max())}
          </span>
          <span class="lane-scale lane-scale-bottom" aria-hidden="true">
            {names.text(param(), 0)}
          </span>
          <svg class="lane-svg" viewBox={`0 0 ${total()} 100`} preserveAspectRatio="none" aria-hidden="true">
            <path class="lane-fill" d={`${path()} V 100 H 0 Z`} />
            <path class="lane-line" d={path()} />
          </svg>
          <Index each={points()}>
            {(p, i) => (
              <button
                type="button"
                class="lane-pt"
                classList={{ anchor: i === 0, ghost: recorded().length === 0, selected: sel().has(i) }}
                data-lane-point={i}
                aria-pressed={sel().has(i)}
                style={{ left: `calc(${p().t / STEPS_PER_BAR} * var(--bar-w))`, top: `${(1 - frac(p().v)) * 100}%` }}
                aria-label={`${i === 0 ? 'Start value' : whereText(p().t)}: ${names.text(param(), p().v)}`}
                title={`${i === 0 ? 'Where the song starts' : whereText(p().t)}: ${names.text(param(), p().v)}${i === 0 ? '' : '\nDouble-click or right-click to delete'}`}
                onPointerDown={(e) => onPointDown(e, i)}
                onDblClick={(e) => {
                  e.stopPropagation();
                  deleteIndices(new Set([i]));
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  deleteIndices(new Set([i]));
                }}
                onKeyDown={(e) => onPointKey(e, i)}
              />
            )}
          </Index>
          <Show when={box()}>
            {(b) => <div class="lane-box" style={{ left: `${b().x}px`, top: `${b().y}px`, width: `${b().w}px`, height: `${b().h}px` }} />}
          </Show>
        </div>
      </div>
    </>
  );
}
