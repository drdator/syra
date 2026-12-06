#!/usr/bin/env node
/**
 * SYRA live bridge: lets an agent play along with someone playing SYRA in a browser.
 *
 *   agent  <-- MCP over stdio, or HTTP POST /mcp -->  this bridge  <-- HTTP (server-sent events + POST) -->  browser
 *
 * The agent calls tools (add_sections, get_session, ...). The bridge sends each call to the
 * browser that is connected with the session code, which runs it against the song that is
 * playing (src/app/agent.ts) and posts the answer back. No dependencies: plain Node 18+.
 *
 * An agent that does not start the bridge itself connects over HTTP instead: POST /mcp with
 * the session code as "Authorization: Bearer <code>" (or ?code=). Each JSON-RPC request is
 * answered in its HTTP response (MCP streamable HTTP, without streams). Run the bridge with
 * --http to serve only that, without reading stdin.
 *
 *   SYRA_LIVE_HOST  address to listen on (default 127.0.0.1; 0.0.0.0 to let another machine in)
 *   SYRA_LIVE_PORT  port (default 7357)
 *   SYRA_LIVE_CODE  session code (default: a random one, printed on stderr)
 */
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { createInterface } from 'node:readline';

const HOST = process.env.SYRA_LIVE_HOST || '127.0.0.1';
const PORT = Number(process.env.SYRA_LIVE_PORT) || 7357;
const CODE = process.env.SYRA_LIVE_CODE || randomBytes(3).toString('hex').toUpperCase();
const CALL_TIMEOUT_MS = 10_000;
/** These can render audio in the browser, which takes a while for long sections. */
const SLOW_TOOLS = new Set(['check_sections', 'add_sections']);
const STDIO = !process.argv.includes('--http');
const SLOW_TIMEOUT_MS = 90_000;

const log = (...a) => console.error('[syra-live]', ...a);

/** Where a browser can reach the bridge from. */
function addresses() {
  if (HOST !== '0.0.0.0') return [`http://${HOST}:${PORT}`];
  const out = [`http://127.0.0.1:${PORT}`];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push(`http://${a.address}:${PORT}`);
  }
  return out;
}

// --- browser side --------------------------------------------------------------------------------

/** The connected browser's event stream, or null. */
let browser = null;
let nextId = 1;
/** Calls waiting for the browser's answer: id -> { resolve, timer }. */
const waiting = new Map();

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version',
  // Chrome asks before a public page may talk to a local address.
  'Access-Control-Allow-Private-Network': 'true',
};

function send(res, status, body) {
  res.writeHead(status, { ...CORS, 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 2_000_000) reject(new Error('too large'));
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

const http = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://bridge');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    res.end();
    return;
  }
  if (req.method === 'GET' && url.pathname === '/events') {
    if (url.searchParams.get('code') !== CODE) return send(res, 403, { error: 'wrong session code' });
    res.writeHead(200, { ...CORS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('event: hello\ndata: {}\n\n');
    if (browser) browser.end();
    browser = res;
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    log('browser connected');
    req.on('close', () => {
      clearInterval(ping);
      if (browser === res) {
        browser = null;
        log('browser disconnected');
      }
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/reply') {
    let msg;
    try {
      msg = JSON.parse(await readBody(req));
    } catch {
      return send(res, 400, { error: 'bad json' });
    }
    if (msg?.code !== CODE) return send(res, 403, { error: 'wrong session code' });
    const w = waiting.get(msg.id);
    if (w) {
      waiting.delete(msg.id);
      clearTimeout(w.timer);
      w.resolve(msg);
    }
    return send(res, 200, { ok: true });
  }
  if (url.pathname === '/mcp') return mcpOverHttp(req, res, url);
  if (req.method === 'GET' && url.pathname === '/') return send(res, 200, { bridge: 'syra-live', connected: browser !== null });
  send(res, 404, { error: 'not found' });
});

http.on('error', (err) => log(`could not listen on ${HOST}:${PORT}: ${err.message}`));
http.listen(PORT, HOST, () => log(`listening on ${addresses().join(', ')}; session code ${CODE}`));

function notConnected() {
  return `No SYRA browser is connected. In SYRA, open Live > Agent and connect to ${addresses().join(' or ')} with code ${CODE}.`;
}

/** Run a tool in the browser: { ok, result } or { ok: false, error }. */
function callBrowser(name, args) {
  if (!browser) return Promise.resolve({ ok: false, error: notConnected() });
  const id = nextId++;
  const ms = SLOW_TOOLS.has(name) ? SLOW_TIMEOUT_MS : CALL_TIMEOUT_MS;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      resolve({ ok: false, error: `the browser did not answer within ${ms / 1000} s` });
    }, ms);
    waiting.set(id, { resolve, timer });
    browser.write(`event: call\ndata: ${JSON.stringify({ id, name, args })}\n\n`);
  });
}

// --- agent side (MCP) ----------------------------------------------------------------------------

const INSTRUCTIONS = `You play along with a person performing SYRA, a browser groovebox (two 303-style bass synths, an 808 and a 909 drum machine, an FM chord synth, a pattern-controlled filter, delay, reverb). They play and tweak live; you write the music that comes next as sections, which stream into the song while it plays.

How playback works: the song is a row of sections. Playback repeats the section that is playing until another section follows it, then moves on into it at the end of the pass, seamlessly. A section with mode "loop" may repeat (it is what plays while the next one is being written, or while the player holds it); a section with mode "once" (a build-up, a break, a fill) always plays through. The last section of every add_sections call must be a loop. The player can hold a loop, skip ahead, and turns knobs; you never change what is playing, you add after it.

Long sets: sections are numbered from the start of the set, and a number always means the same section. A set started with new_session is rolling: once playback has moved into the next section, the ones before it are cut from the song so the set can go on for as long as it is played (it is a performance, nothing is kept afterwards). What was cut stays available to bring back: list_played lists it, get_session with its number shows it in add_sections form, and a section given as {"repeat": n} (optionally with name and mode) plays it again; you can also copy its patterns into a new section and vary them. Callbacks to earlier material are what make a long set feel like one set.

Workflow: call get_session first (and describe_instrument once for the param list). It tells you how long the playing section has left (timing) and when each queued section starts (startsInSeconds), and how loud each instrument is right now (levelsNow). It is kept short; to see a section's patterns and its automation and tempo curves (in the same form add_sections takes, so you can continue a sweep), pass its number as section. Keep your own calls lean too. Give patterns short names (bass1 "acid", drumB "kick"): a name lasts the whole set, even after the sections that played it were cut, so later calls play it again by name without writing it out, and get_session shows patterns under your names. A name given again with a new pattern means the new one from then on. Slot names (A1..D8) also work, but only while a section playing that slot is still in the song. You cannot hear: before adding sections, especially loud or new-sounding ones, check them. add_sections with "check": true renders them offline first and adds them only if they do not overload the master limiter, returning the levels either way; check_sections only measures. Both report levels, how hard the limiter works, buried instruments and the jump in loudness from what plays now. Fix what they flag (levels are 0..1 knobs like bass1.level, chord.level). To change your mind about what is queued, replace it with add_sections and replaceFrom, or take it away with clear_queued; update_section renames a section or switches it between loop and once (making the playing loop "once" lets playback move on after its pass). Build on what plays: keep the tempo and key, reuse the groove (play its patterns by name), keep the knob settings the player has unless asked to change them. Turn durations into bars: a bar lasts 240 / tempo seconds (about 1.8 s at 132 bpm); round to musical lengths (4, 8, 16 bars). Write the seam into the music: a fill or a snare roll in the last bar of a build-up, a crash on the downbeat, filters opening over a build.

Notation (one token per 16th step; a pattern of n tokens is n steps long, at most 16; it repeats every bar):
- bass1, bass2: "A1^ - A1 C2~ D2 - - -": notes C1..C4 (A1 is MIDI 33), ^ accent, ~ slide into the next note, - rest, _ holds the note before (_~ holds it and slides on).
- chord: "A2:min7 - - - A2:min7 _ - -": root C2..C5, chord ids from describe_instrument, ~ ties into the next step, _ holds the chord before.
- In bass and chord lines tok*n is tok n times: a chord held for a bar is "D3:min9 _*15", eight rests are "-*8".
- drumA (808: bd sd lt mt ht rs cp cb cy oh ch), drumB (909: bd sd lt mt ht rs cp cr rd oh ch): {"bd": "x...x...x...x...", "oh": "..x...x...x...x."}, x hit, X accented hit, . none.
- pcf: "x...x...": each x opens the filter on the channel pcf.target names.

A section: {name, mode, bars, patterns: {track: {localName: pattern}}, arrangement: {track: "a a a b"}, params: {paramId: value}, automation: [{param, points: [[bar, value], ...]}]}. An arrangement line has one token per bar and repeats to fill the section: a pattern name of this section or of an earlier section in the same call, a slot name of a pattern already in the song (A1..D8), or - for silence. A track without a line is silent in that section. params are set at the section's start; automation points are at bars from the section's start (fractions allowed, e.g. 3.5); knobs glide between points, switches and menus jump. Knob values are 0..1; menus take an option name. Keep a loop's automation ending where it started, or it jumps when the loop repeats.

Tempo: a section may set "tempo": a bpm for the whole section, or [[bar, bpm], ...] to ramp (e.g. [[8, 132], [15.9, 138]] speeds up over the last half of a 16-bar build-up). Playback glides into a new tempo over a bar. Change tempo only when asked or when it serves the music (a build-up that speeds up, a breakdown that slows), and in small steps; the next sections keep the tempo the last one ended at unless they set their own. get_session reports the tempo playing now, which the player may have changed.`;

const section = {
  type: 'object',
  description: 'A new section {name, mode, bars, ...}, or {repeat: n} to play section n again.',
  properties: {
    repeat: { type: 'integer', description: 'Play section n of the set again (played or not): then only name and mode may be given, to override.' },
    name: { type: 'string', description: 'Shown to the player, e.g. "Acid drop".' },
    mode: { type: 'string', enum: ['loop', 'once'] },
    bars: { type: 'integer', minimum: 1, maximum: 64 },
    patterns: {
      type: 'object',
      description: 'Per track (bass1, bass2, drumA, drumB, chord, pcf): local pattern name -> pattern in notation.',
      additionalProperties: { type: 'object' },
    },
    arrangement: {
      type: 'object',
      description: 'Per track: one token per bar, repeating to fill the section: local name, slot name (A1..D8) or -.',
      additionalProperties: { type: 'string' },
    },
    params: { type: 'object', description: 'Param values at the section start: id -> number (0..1 for knobs) or option name.' },
    tempo: {
      description: 'bpm for the section, or [[bar, bpm], ...] from the section start to ramp between.',
      oneOf: [{ type: 'number' }, { type: 'array', items: { type: 'array', items: { type: 'number' } } }],
    },
    automation: {
      type: 'array',
      items: {
        type: 'object',
        required: ['param', 'points'],
        properties: {
          param: { type: 'string' },
          points: { type: 'array', items: { type: 'array', items: {} }, description: '[[bar, value], ...], bars from the section start.' },
        },
      },
    },
  },
};

const TOOLS = [
  {
    name: 'get_session',
    description:
      'What is playing: tempo, timing, levels, the sections still in the song (playing, next, queued) by number, every param that is off its default, and free pattern slots. With `section`, also that section\'s patterns and curves (a played one in add_sections form).',
    inputSchema: { type: 'object', properties: { section: { type: 'integer', description: 'A section number to show in full.' } } },
  },
  {
    name: 'list_played',
    description: 'The sections that played and were cut from a rolling set: number, name, mode, bars and the tracks they play. Bring one back with {"repeat": n}.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'describe_instrument',
    description: 'The tracks, drum voices, chord ids and every param (id, kind, default, options).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'add_sections',
    description:
      'Add sections after the end of the song, or with replaceFrom in place of that queued section and the ones after it. Playback streams into them from the playing section. The last one must loop. One undo step for the player.',
    inputSchema: {
      type: 'object',
      required: ['sections'],
      properties: {
        sections: { type: 'array', items: section, minItems: 1 },
        replaceFrom: { type: 'integer', description: 'Number of a queued section: it and every section after it are replaced.' },
        check: { type: 'boolean', description: 'Render and measure first (like check_sections), and add only if no section overloads the limiter. Returns the measurements.' },
      },
    },
  },
  {
    name: 'check_sections',
    description:
      'Listen before you add: render sections offline and measure them, without changing anything. Give the same sections (and replaceFrom) as for add_sections, or existing: [numbers] to measure sections still in the song (default: the next one). Reports peak and average level, how hard the master limiter works (overloaded: turn it down), each instrument\'s peak, and notes compared with what plays now. Takes a few seconds.',
    inputSchema: {
      type: 'object',
      properties: {
        sections: { type: 'array', items: section },
        replaceFrom: { type: 'integer' },
        existing: { type: 'array', items: { type: 'integer' } },
      },
    },
  },
  {
    name: 'clear_queued',
    description: 'Take away the sections after the playing one, or from section `from` on (for when the player wants something else instead).',
    inputSchema: { type: 'object', properties: { from: { type: 'integer' } } },
  },
  {
    name: 'update_section',
    description: 'Rename a section, or switch it between loop and once.',
    inputSchema: {
      type: 'object',
      required: ['section'],
      properties: { section: { type: 'integer' }, name: { type: 'string' }, mode: { type: 'string', enum: ['loop', 'once'] } },
    },
  },
  {
    name: 'new_session',
    description: 'Start a rolling set: a blank song at `tempo`, ready for the first sections. Only while the player is stopped.',
    inputSchema: { type: 'object', required: ['tempo'], properties: { tempo: { type: 'number' }, name: { type: 'string' } } },
  },
  {
    name: 'connection_info',
    description: 'Where the player connects SYRA to (address and session code), and whether a browser is connected.',
    inputSchema: { type: 'object', properties: {} },
  },
];

const reply = (id, result) => ({ jsonrpc: '2.0', id, result });
const replyError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

const text = (value, isError = false) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 1) }],
  ...(isError ? { isError: true } : {}),
});

/** The answer to one JSON-RPC message, or null for a notification. */
async function handle(msg) {
  const { id, method, params } = msg ?? {};
  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'syra-live', version: '0.1.0' },
        instructions: INSTRUCTIONS,
      });
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      return reply(id, { tools: TOOLS });
    case 'tools/call': {
      const name = params?.name;
      const args = params?.arguments ?? {};
      if (name === 'connection_info') {
        return reply(id, text({ addresses: addresses(), code: CODE, connected: browser !== null }));
      }
      if (!TOOLS.some((t) => t.name === name)) return reply(id, text(`unknown tool ${name}`, true));
      const r = await callBrowser(name, args);
      return reply(id, r.ok ? text(r.result) : text(r.error, true));
    }
    default:
      return id !== undefined && !method?.startsWith('notifications/') ? replyError(id, -32601, `unknown method ${method}`) : null;
  }
}

/** handle(), with a failure turned into a JSON-RPC error. */
const answer = (msg) => handle(msg).catch((err) => (msg?.id !== undefined ? replyError(msg.id, -32603, String(err?.message ?? err)) : null));

/** A page on another site must not drive the bridge through the player's browser. */
const localOrigin = (origin) => !origin || /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);

async function mcpOverHttp(req, res, url) {
  if (!localOrigin(req.headers.origin)) return send(res, 403, { error: 'origin not allowed' });
  const auth = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? url.searchParams.get('code');
  if (auth !== CODE) return send(res, 401, replyError(null, -32001, 'wrong or missing session code (Authorization: Bearer <code>)'));
  if (req.method !== 'POST') {
    res.writeHead(405, { ...CORS, Allow: 'POST' });
    return res.end();
  }
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return send(res, 400, replyError(null, -32700, 'parse error'));
  }
  const answers = (await Promise.all((Array.isArray(body) ? body : [body]).map(answer))).filter(Boolean);
  if (answers.length === 0) {
    res.writeHead(202, CORS);
    return res.end();
  }
  send(res, 200, Array.isArray(body) ? answers : answers[0]);
}

if (STDIO) {
  const rl = createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return process.stdout.write(JSON.stringify(replyError(null, -32700, 'parse error')) + '\n');
    }
    const out = await answer(msg);
    if (out) process.stdout.write(JSON.stringify(out) + '\n');
  });
  rl.on('close', () => process.exit(0));
}
