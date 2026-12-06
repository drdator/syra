# SYRA live bridge

Lets an agent play along with someone playing SYRA in a browser: the agent writes the sections
that come next, and they stream into the song while it plays. No dependencies, Node 18 or later.

```
agent  <-- MCP (stdio, or HTTP POST /mcp) -->  bridge  <-- HTTP -->  SYRA in a browser
```

The bridge listens on `SYRA_LIVE_PORT` (default 7357) and lets in a browser and an agent that
give the session code `SYRA_LIVE_CODE` (default: a random one, printed when it starts). Only one
bridge can use a port; run a second one on another port.

## Connect an agent

Pick one. In each, the agent tool `connection_info` tells you the address and code.

**Claude Code in this repository.** `.mcp.json` registers the bridge. Start `claude` in the repo
and approve `syra-live` when asked; `/mcp` shows whether it is connected.

**Claude Desktop.** Add the bridge to `claude_desktop_config.json` (Settings > Developer > Edit
Config), with the absolute path to this file, and restart Claude Desktop:

```json
{
  "mcpServers": {
    "syra-live": {
      "command": "node",
      "args": ["/path/to/syra/tools/live-bridge/server.mjs"],
      "env": { "SYRA_LIVE_PORT": "7357", "SYRA_LIVE_CODE": "JAM42" }
    }
  }
}
```

**Any agent over HTTP.** Start the bridge yourself, without stdin, and point the agent at it:

```sh
SYRA_LIVE_CODE=JAM42 npm run live-bridge -- --http
claude mcp add --transport http syra-live http://127.0.0.1:7357/mcp --header "Authorization: Bearer JAM42"
```

The endpoint answers each request in its HTTP response. It refuses requests without the code,
and requests from web pages on other sites. Don't drive the stdio bridge through a generic
process tool: those wait for a prompt the bridge never prints, so every call waits out a timeout.

## Connect SYRA

In SYRA, switch to Song, turn on Live, open Agent in the live strip, enter the bridge address
(`http://127.0.0.1:7357`) and the code, and press Connect.

To let another machine in, start the bridge with `SYRA_LIVE_HOST=0.0.0.0` and connect to this
machine's network address.
