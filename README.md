# @nextanalytica/mcp-analytics

Analytics for your MCP server, read by your own agent. The package hooks `tools/call` on a server built with the official TypeScript SDK, records each call and sends the records to nextanalytica in the background. Your agent then asks which tools get called, which fail, how long they take and which clients call them.

It has no runtime dependencies, runs on Node 18 or newer and is MIT licensed. It works with `@modelcontextprotocol/sdk` 1.32.2 or newer 1.x and with `@modelcontextprotocol/server` 2.5.0 or newer 2.x.

## What it records

For every tool call:

- the tool name
- whether the call worked, and if not how it failed: `tool_error` (the tool answered with an error, threw or got arguments its schema refused; on 1.x of the MCP SDK an unknown tool too), `protocol_error` (the call was refused with a JSON-RPC error: an unknown tool on 2.x) or `exception` (any other failure of the call)
- how long it took, in whole milliseconds
- the names of the arguments (`limit`, `q`), sorted, at most 20
- the size of the result in bytes
- the client's name and version, and where they came from (`client_source`): the client's own `initialize` (`initialize`), the client info in the request's `_meta` (`meta`), the request's `User-Agent` (`user_agent`) or nowhere (`none`)
- a session id, and where it came from (`session_source`): the transport's (`transport`), the trace id of `_meta.traceparent` (`traceparent`), one the package makes from the `sessionKey` you pass (`key`) or a guess: one it makes per client and `User-Agent` and renews after 30 minutes without a call (`idle`)

## What it never records

- argument values
- result content
- end-user ids: we don't collect them, and the package has no way to send one
- anything your tools log or throw: an error's message is never read

A call that breaks the rules of the receiving endpoint (a tool name with a space in it, for example) is dropped on your server and passed to `onError`; it never reaches the network.

## Install

```sh
pnpm add @nextanalytica/mcp-analytics
```

Ask your agent for a server key (`make_server_key`) or create one in your project's settings, and keep it in the environment as `NEXTANALYTICA_SERVER_KEY`.

## Use it with `@modelcontextprotocol/sdk` 1.x

```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpAnalytics } from "@nextanalytica/mcp-analytics";
import { z } from "zod";

const analytics = createMcpAnalytics({ key: process.env.NEXTANALYTICA_SERVER_KEY!, server: "acme", serverVersion: "1.4.0" });
const server = new McpServer({ name: "acme", version: "1.4.0" });
server.registerTool("search_orders", { inputSchema: { q: z.string() } }, async ({ q }) => ({ content: [{ type: "text", text: q }] }));
analytics.track(server); // after the first registerTool: version 1 makes tools/call there
```

`track` throws if the server has no tool yet, or if it is not an `McpServer`. It returns the server you gave it, and tracking a server twice records each call once.

## Use it with `@modelcontextprotocol/server` 2.x

```ts
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpAnalytics } from "@nextanalytica/mcp-analytics";

const analytics = createMcpAnalytics({ key: process.env.NEXTANALYTICA_SERVER_KEY!, server: "acme" });
const server = analytics.track(new McpServer({ name: "acme", version: "2.0.0" })); // before or after registering tools
```

## A stateless server

A server that makes a new `McpServer` for each request (serverless functions, most hosted servers) never sees the `initialize` that names the client, and has no transport session. Call `track` once per request and tell it what the request knows:

```ts
const server = analytics.track(buildServer(), {
  userAgent: request.headers["user-agent"],
  sessionKey: connectionId, // an agent key's id, an OAuth family, a connection id
});
```

- `userAgent`: when neither `initialize` nor `_meta` names the client, the first product token of the `User-Agent` does (`claude-code/2.1.0` is client `claude-code`, version `2.1.0`, `client_source` `user_agent`). A generic HTTP library (`node`, `undici`, `node-fetch`, `axios`, `python-requests`, `python-httpx`, `go-http-client`, `curl`, `okhttp`) names the transport, not the client, and gives none.
- `sessionKey`: with no transport session id and no traceparent, the session id is a keyed hash of the key (HMAC-SHA256, shown as a UUID). The salt is 32 random bytes from the platform's cryptographic source, made on the first call that has a key (without such a source there is no salt and the session is the `idle` guess); it is never sent, and neither is the key, which is held in memory only while the server is tracked. The same key gives the same session inside the process, renewed after 30 minutes without a call. Because the salt changes with every process, an id can't be joined to a person across restarts or days. Pass something that tells connections apart, not an end-user id; the package has no way to send one.
- Without a `sessionKey` the `idle` fallback is a guess: one session per client name and `User-Agent`, so two callers with the same client share it.

A server that lives across requests calls `track(server)` once, with no context.

## Options

| Option | Meaning |
| --- | --- |
| `key` | The project's server key. |
| `server` | Your server's name as reports show it, 1 to 100 characters. |
| `serverVersion` | Your server's version; left out when it isn't a release label. |
| `endpoint` | Where to send. Default `https://t.nextanalytica.app/m`. |
| `enabled` | `false` sends nothing (tests, local runs). Default `true`. |
| `onError` | Called with every failure the package swallows: a send refused, a timeout, a dropped call. |
| `fetch` | For tests. Default `globalThis.fetch`. |

## Serverless

A function can end before the queue is sent. Flush at the end of the request and tell the platform to wait:

```ts
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const response = await handle(request);
    ctx.waitUntil(analytics.flush()); // never rejects
    return response;
  },
};
```

`flush()` sends what is queued now. `shutdown()` flushes and then stops the timer; call it when a long-running process closes. Both take `{ timeoutMs }` (default 5000): they resolve when the queue is sent or the time is up, whichever comes first, never reject and never hold a process open. A call is recorded in a later task, after its result is handed back; both wait for the recordings still pending, then send, all within `timeoutMs`. Their limit timer doesn't keep a process alive, so call `shutdown()` while something else (a server, a signal handler) still holds the process.

## How it sends

Records are queued in memory, at most 1,000, and sent in batches of at most 50 calls and 65,536 bytes: when 50 are queued, or 5 seconds after the first. A send has a 3 second timeout. A network error, a timeout, a 429 or a 5xx gets one retry after 1 second with the same body, so a call the first try did land is not counted twice. After that the calls are dropped and `onError` is called. When the endpoint answers 202 but took none of the calls (the project isn't live yet, or this machine's clock is a day off), `onError` is called once per instance and nothing is retried. A 400 adds a hint that the endpoint may be older than this SDK, also once per instance. One batch can take up to about 7 seconds in the worst case (two 3 second tries and the 1 second wait), so give `timeoutMs` more if every call must go. The timer never keeps your process alive, and a slow or unreachable endpoint never delays a tool call.

## Self-hosting

A self-hosted install passes its own endpoint, the `/m` route of its tag host:

```ts
createMcpAnalytics({ key, server: "acme", endpoint: "https://t.example.com/m" });
```

## What your agent can ask

Once calls arrive, your agent reads them with `query` and `describe_data`:

- `mcp_calls`, `mcp_failed`, `mcp_error_rate`, `mcp_duration_p75` and `mcp_sessions`
- split by `mcp_tool`, `mcp_client`, `mcp_error_kind`, `mcp_server` and `mcp_release`
- over any period, next to the metrics of your site

Ask "which of my tools fail most, and for which clients?" or "did the error rate change after the last release?". `check_setup` tells your agent whether the first calls have arrived.

## Example

The source repository has `examples/server.ts`, a server with two tools, tracked and served over stdio. The npm package doesn't include it; run it from a checkout, after installing the dev dependencies:

```sh
NEXTANALYTICA_SERVER_KEY=nask_… npx tsx examples/server.ts
```

## Development

```sh
pnpm install
pnpm test
pnpm build
```
