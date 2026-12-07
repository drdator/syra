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
 * Playing live, in the arrangement toolbar: the tempo, which glides where the player nudges it;
 * for a song with sections, what plays and what comes next, with Hold, Next and Skip; and the
 * agent that writes the sections to come (tools/live-bridge), with what only a set played with
 * one needs. Nothing is shown that does nothing: a song without sections has no section controls.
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

  const hasSections = () => arr().sections.length > 0;

  return (
    <div class="live-strip" role="group" aria-label="Live">
      <Show when={hasSections()}>
        <span class="live-now" title="The section playing, and the one playback goes on into">
          <b data-live-current>{name(current())}</b>
          <Show when={hasNext()} fallback={<span class="live-next waiting">repeats</span>}>
            <span class="live-next">
              → {name(current() + 1)}
              <Show when={queued() > 1}> +{queued() - 1}</Show>
            </span>
          </Show>
        </span>
      </Show>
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
        <span class="live-bpm" data-live-tempo title="The tempo playing: nudged here, it glides and the song keeps its own">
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
      <Show when={hasSections()}>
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
      </Show>
      {/* The agent reaches the page through a bridge on the same computer: not something the iOS app has. */}
      <Show when={!nativeHost()}>
        <div class="live-agent">
          <button
            type="button"
            class="tool"
            aria-expanded={panel()}
            data-action="agent"
            title="An agent that writes the sections to come: connect one, and what a set played with one needs"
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
              <div class="agent-set">
                <div class="agent-row">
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
                </div>
                <p class="agent-hint">Roll cuts each section from the song once it has played, so a set can go on for as long as you play.</p>
                <Show when={queued() > 0}>
                  <button
                    type="button"
                    class="tool"
                    data-action="drop-queued"
                    title="Take away the sections that have not played yet (undo brings them back)"
                    onClick={() => actions.dropPendingSections()}
                  >
                    Drop the {queued()} queued {queued() === 1 ? 'section' : 'sections'}
                  </button>
                </Show>
              </div>
            </form>
          </Show>
        </div>
      </Show>
    </div>
  );
}
