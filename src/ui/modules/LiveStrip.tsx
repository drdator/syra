import { Show, createMemo, createSignal, onCleanup } from 'solid-js';
import { agentTools } from '../../app/agent';
import { connectAgent, type AgentLink, type LinkStatus } from '../../app/agentLink';
import { nativeHost } from '../../engine/native';
import { sectionAt } from '../../model/live';
import { useStore } from '../ctx';

const ADDRESS_KEY = 'syra.agent.address';
const DEFAULT_ADDRESS = 'http://127.0.0.1:7357';

const STATUS_TEXT: Record<LinkStatus | 'off', string> = {
  off: 'Not connected',
  connecting: 'Connecting…',
  connected: 'Connected',
  refused: 'Refused: check the address and code',
  lost: 'Connection lost, retrying…',
};

const remembered = () => {
  try {
    return localStorage.getItem(ADDRESS_KEY) || DEFAULT_ADDRESS;
  } catch {
    return DEFAULT_ADDRESS;
  }
};

/**
 * Live sections in the arrangement toolbar: what plays and what comes next, Hold, Next and Skip,
 * and the connection to an agent that writes the sections to come (tools/live-bridge).
 */
export function LiveStrip() {
  const store = useStore();
  const { state, actions } = store;
  const arr = () => state.song.arrangement;
  const bar = () => (state.transport.playing ? state.transport.bar : state.transport.startBar);
  const current = createMemo(() => sectionAt(arr(), bar()));
  const name = (i: number) => (i < 0 ? 'Start' : arr().sections[i]?.name || `Section ${state.transport.played + i + 1}`);
  const hasNext = () => current() + 1 < arr().sections.length;
  const queued = () => arr().sections.length - current() - 1;

  const [panel, setPanel] = createSignal(false);
  const [address, setAddress] = createSignal(remembered());
  const [code, setCode] = createSignal('');
  const [status, setStatus] = createSignal<LinkStatus | 'off'>('off');
  const [last, setLast] = createSignal<{ name: string; error: string | null } | null>(null);
  let link: AgentLink | null = null;

  const disconnect = () => {
    link?.close();
    link = null;
    setStatus('off');
  };
  const connect = () => {
    disconnect();
    try {
      localStorage.setItem(ADDRESS_KEY, address());
    } catch {
      /* private mode: not remembered */
    }
    link = connectAgent(address(), code().trim().toUpperCase(), agentTools(store), {
      status: setStatus,
      call: (n, error) => setLast({ name: n, error }),
    });
  };
  onCleanup(disconnect);

  return (
    <div class="live-strip" role="group" aria-label="Live sections">
      <span class="live-now" title="The section playing, and the one playback goes on into">
        <b data-live-current>{name(current())}</b>
        <Show when={hasNext()} fallback={<span class="live-next waiting">repeats</span>}>
          <span class="live-next">
            → {name(current() + 1)}
            <Show when={queued() > 1}> +{queued() - 1}</Show>
          </span>
        </Show>
      </span>
      <span class="live-tempo" role="group" aria-label="Tempo">
        <button
          type="button"
          class="tool"
          data-action="tempo-down"
          title="Slower: glides down 1 bpm over a bar (Shift: 5 bpm)"
          onClick={(e) => actions.setTempo(Math.round(state.transport.tempo) - (e.shiftKey ? 5 : 1))}
        >
          −
        </button>
        <span class="live-bpm" data-live-tempo>
          {Math.round(state.transport.tempo)}
        </span>
        <button
          type="button"
          class="tool"
          data-action="tempo-up"
          title="Faster: glides up 1 bpm over a bar (Shift: 5 bpm)"
          onClick={(e) => actions.setTempo(Math.round(state.transport.tempo) + (e.shiftKey ? 5 : 1))}
        >
          +
        </button>
      </span>
      <button
        type="button"
        class="tgl"
        classList={{ on: state.transport.hold }}
        aria-pressed={state.transport.hold}
        data-action="hold"
        title="Hold: keep repeating the section that plays, even when the next one is there (build-ups and other once sections still play through)"
        onClick={() => actions.setHold(!state.transport.hold)}
      >
        <span class="lamp" /> Hold
      </button>
      <Show when={state.transport.hold}>
        <button
          type="button"
          class="tool"
          classList={{ armed: state.transport.advance }}
          disabled={!hasNext()}
          data-action="next-section"
          title="Go on into the next section at the end of this pass"
          onClick={() => actions.nextSection()}
        >
          Next
        </button>
      </Show>
      <button
        type="button"
        class="tool"
        disabled={!hasNext()}
        data-action="skip-section"
        title="Go to the next section at the next bar"
        onClick={() => actions.skipSection()}
      >
        Skip
      </button>
      <Show when={queued() > 0}>
        <button
          type="button"
          class="tool"
          data-action="drop-queued"
          title="Take away the sections that have not played yet (undo brings them back)"
          onClick={() => actions.dropPendingSections()}
        >
          Drop queued
        </button>
      </Show>
      {/* The agent reaches the page through a bridge on the same computer: not something the iOS app has. */}
      <Show when={!nativeHost()}>
        <button
          type="button"
          class="tgl"
          classList={{ on: state.transport.rolling }}
          aria-pressed={state.transport.rolling}
          data-action="rolling"
          title="Rolling set: sections are cut from the song once they have played, so a set can go on for as long as you play. The agent can still bring them back; undo can't reach past a cut."
          onClick={() => actions.setRolling(!state.transport.rolling)}
        >
          <span class="lamp" /> Roll
        </button>
        <Show when={state.transport.played > 0}>
          <span class="live-played" data-live-played title="Sections that have played and been cut from the set">
            {state.transport.played} played
          </span>
        </Show>
        <div class="live-agent">
          <button
            type="button"
            class="tool"
            aria-expanded={panel()}
            data-action="agent"
            title="Connect an agent that writes the sections to come"
            onClick={() => setPanel(!panel())}
          >
            <span class="agent-dot" classList={{ [status()]: true }} /> Agent
          </button>
          <Show when={panel()}>
            <form
              class="agent-panel"
              onSubmit={(e) => {
                e.preventDefault();
                connect();
              }}
            >
              <label>
                Bridge
                <input value={address()} onInput={(e) => setAddress(e.currentTarget.value)} spellcheck={false} data-agent="address" />
              </label>
              <label>
                Code
                <input value={code()} onInput={(e) => setCode(e.currentTarget.value)} spellcheck={false} autocomplete="off" data-agent="code" />
              </label>
              <div class="agent-row">
                <span class="agent-status" data-agent-status={status()}>
                  {STATUS_TEXT[status()]}
                </span>
                <Show when={status() === 'off'} fallback={<button type="button" class="tool" onClick={disconnect}>Disconnect</button>}>
                  <button type="submit" class="tool" disabled={!code().trim()}>
                    Connect
                  </button>
                </Show>
              </div>
              <Show when={last()}>
                {(l) => (
                  <p class="agent-last" classList={{ error: l().error !== null }}>
                    {l().error ? `${l().name} failed: ${l().error}` : `Agent: ${l().name}`}
                  </p>
                )}
              </Show>
            </form>
          </Show>
        </div>
      </Show>
    </div>
  );
}
