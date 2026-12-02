/**
 * Arrow-key navigation inside a step grid. Focusable cells carry data-r / data-c; only one cell
 * per grid is in the tab order, arrows move focus between the rest.
 */
export function gridKeyNav(e: KeyboardEvent) {
  const deltas: Record<string, [number, number]> = {
    ArrowUp: [-1, 0],
    ArrowDown: [1, 0],
    ArrowLeft: [0, -1],
    ArrowRight: [0, 1],
  };
  const d = deltas[e.key];
  if (!d) return;
  const target = e.target as HTMLElement;
  const r = target.dataset.r;
  const c = target.dataset.c;
  if (r === undefined || c === undefined) return;
  const grid = e.currentTarget as HTMLElement;
  let nr = Number(r) + d[0];
  let nc = Number(c) + d[1];
  // Skip gaps (e.g. between note rows and flag rows) by trying a few positions further.
  for (let i = 0; i < 4; i++) {
    const next = grid.querySelector<HTMLElement>(`[data-r="${nr}"][data-c="${nc}"]`);
    if (next) {
      e.preventDefault();
      next.focus();
      return;
    }
    nr += d[0];
    nc += d[1];
  }
}
