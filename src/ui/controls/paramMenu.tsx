import { Show, createSignal, onCleanup, onMount } from 'solid-js';
import type { ParamId } from '../../model/params';
import { useParamText, useStore } from '../ctx';
import { showInLane } from '../laneFocus';

interface MenuState {
  id: ParamId;
  x: number;
  y: number;
}

const [menu, setMenu] = createSignal<MenuState | null>(null);

/** Open the small per-control menu (reset, clear automation) at the pointer. */
export function openParamMenu(id: ParamId, e: MouseEvent) {
  e.preventDefault();
  setMenu({ id, x: e.clientX, y: e.clientY });
}

export function ParamMenu() {
  const { state, actions } = useStore();
  const names = useParamText();
  let el: HTMLDivElement | undefined;

  const close = () => setMenu(null);
  onMount(() => {
    const onDown = (e: PointerEvent) => {
      if (el && !el.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', close, true);
    onCleanup(() => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', close, true);
    });
  });

  return (
    <Show when={menu()}>
      {(m) => (
        <div
          ref={el}
          class="ctx-menu"
          role="menu"
          aria-label={names.name(m().id)}
          style={{
            left: `${Math.min(m().x, window.innerWidth - 200)}px`,
            top: `${Math.min(m().y, window.innerHeight - 140)}px`,
          }}
        >
          <div class="ctx-title">{names.name(m().id)}</div>
          <button
            role="menuitem"
            onClick={() => {
              actions.resetParam(m().id);
              close();
            }}
          >
            Reset to default
          </button>
          <button
            role="menuitem"
            disabled={!state.automated[m().id]}
            onClick={() => {
              actions.clearAutomation(m().id);
              close();
            }}
          >
            Clear automation
          </button>
          <button
            role="menuitem"
            data-menu="show-lane"
            onClick={() => {
              showInLane(m().id);
              close();
            }}
          >
            Show in automation lane
          </button>
        </div>
      )}
    </Show>
  );
}
