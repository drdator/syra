/**
 * The browser's end of the live bridge (tools/live-bridge): receives the agent's tool calls as
 * server-sent events, runs them (agent.ts) and posts the answers back.
 */
import type { AgentTool } from './agent';

export type LinkStatus = 'connecting' | 'connected' | 'refused' | 'lost';

export interface AgentLink {
  close(): void;
}

export interface LinkEvents {
  status(s: LinkStatus): void;
  /** A tool call was answered: its name, and the error if it failed. */
  call(name: string, error: string | null): void;
}

export function connectAgent(address: string, code: string, tools: Record<string, AgentTool>, on: LinkEvents): AgentLink {
  const base = address.replace(/\/+$/, '');
  const source = new EventSource(`${base}/events?code=${encodeURIComponent(code)}`);
  on.status('connecting');
  source.addEventListener('hello', () => on.status('connected'));
  source.onerror = () => {
    // EventSource retries on its own; when it gives up (a refused code) it is closed.
    on.status(source.readyState === EventSource.CLOSED ? 'refused' : 'lost');
  };
  source.addEventListener('call', async (e) => {
    let msg: { id: number; name: string; args: Record<string, unknown> };
    try {
      msg = JSON.parse((e as MessageEvent<string>).data);
    } catch {
      return;
    }
    let body: Record<string, unknown>;
    const tool = tools[msg.name];
    try {
      if (!tool) throw new Error(`unknown tool ${msg.name}`);
      body = { ok: true, result: await tool(msg.args ?? {}) };
      on.call(msg.name, null);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      body = { ok: false, error };
      on.call(msg.name, error);
    }
    void fetch(`${base}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, id: msg.id, ...body }),
    }).catch(() => on.status('lost'));
  });
  return { close: () => source.close() };
}
