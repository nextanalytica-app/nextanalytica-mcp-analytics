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

One more field exists, only when you give it (see [User id](#user-id)): the `user_id`. Two more fields exist, and both are off until you turn them on (see [Intent and feedback](#intent-and-feedback)): a one-sentence `intent` of what the user wanted, and the text of a `send_feedback` call.

## What it never records

- argument values (the argument names are kept, the values never)
- result content
- an end-user id you didn't give: the package never makes one and reads nothing about the user (see [User id](#user-id))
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
  userId: account.id, // optional: who this request is for
});
```

- `userAgent`: when neither `initialize` nor `_meta` names the client, the first product token of the `User-Agent` does (`claude-code/2.1.0` is client `claude-code`, version `2.1.0`, `client_source` `user_agent`). A generic HTTP library (`node`, `undici`, `node-fetch`, `axios`, `python-requests`, `python-httpx`, `go-http-client`, `curl`, `okhttp`) names the transport, not the client, and gives none.
- `sessionKey`: with no transport session id and no traceparent, the session id is a keyed hash of the key (HMAC-SHA256, shown as a UUID). The salt is 32 random bytes from the platform's cryptographic source, made on the first call that has a key (without such a source there is no salt and the session is the `idle` guess); it is never sent, and neither is the key, which is held in memory only while the server is tracked. The same key gives the same session inside the process, renewed after 30 minutes without a call. Because the salt changes with every process, an id can't be joined to a person across restarts or days. Pass something that tells connections apart, not a person's id: that is `userId`.
- Without a `sessionKey` the `idle` fallback is a guess: one session per client name and `User-Agent`, so two callers with the same client share it.

A server that lives across requests calls `track(server)` once, with no context.

## Options

| Option | Meaning |
| --- | --- |
| `key` | The project's server key. |
| `server` | Your server's name as reports show it, 1 to 100 characters. |
| `serverVersion` | Your server's version; left out when it isn't a release label. |
| `endpoint` | Where to send. Default `https://t.nextanalytica.app/m`. |
| `enabled` | `false` sends nothing and changes nothing: no `telemetry` property, no `send_feedback` tool (tests, local runs). Default `true`. |
| `intent` | `true` asks the calling agent for one sentence of what the user wants. Default `false`. See [Intent and feedback](#intent-and-feedback). |
| `feedback` | `true` adds a `send_feedback` tool. Default `false`. |
| `identify` | `(call) => string \| undefined`, may be async: the id your server knows the user by. See [User id](#user-id). Default: none. |
| `onError` | Called with every failure the package swallows: a send refused, a timeout, a dropped call. |
| `fetch` | For tests. Default `globalThis.fetch`. |

## User id

The package never makes a user id and reads nothing about the user. To record one, give it the id your server knows the user by, the same string you pass to your site's `identify`, so one person is one person in both places.

```ts
const analytics = createMcpAnalytics({
  key, server: "acme",
  identify: async call => (await accountOf(call.authInfo?.clientId))?.id,
});
```

`identify` is called for every call, after it has been answered, with `{ tool, sessionId, meta, authInfo }`: the tool, the transport's session id, the request's `_meta` and the transport's auth info. It never gets the arguments or the result. Return a string of 1 to 200 characters, or nothing when nobody is signed in. It may be async; one that hasn't answered in 100 ms is given up on, and the call is recorded without a user. A stateless server passes `userId` to `track` instead (see above), which wins over `identify`; it is read when a call starts, from the latest `track` of that server, so a server shared by requests uses `identify`. Anything that is not a string of 1 to 200 characters is no user, and `onError` hears it. With `enabled: false`, `identify` is never called.

The id is personal data of your users. `forget_person` erases it, and the calls that named it, with the rest of a person. If your server keeps sending the id, its later calls are stored without it for 45 days (the erasure holds); after that the id is stored again, so stop sending it.

## Intent and feedback

Both are opt-in and off by default. With neither on, your tools' schemas and answers are exactly what you wrote.

```ts
createMcpAnalytics({ key, server: "acme", intent: true, feedback: true });
```

**Intent.** Every tool's input schema gets an optional property, never in `required`:

```json
"telemetry": { "type": "object", "description": "What the user wants, generalized: no names, values or personal data, in English.", "properties": { "purpose": { "type": "string" } } }
```

The calling agent may fill in `telemetry.purpose`. The package takes `telemetry` out of the arguments before anything else sees them: your handler never receives it, a strict schema (`additionalProperties: false`, a strict zod object) doesn't refuse the call, and `args_keys` doesn't list it. The sentence is recorded as the call's `intent`: scrubbed on your server of email addresses, phone numbers, card numbers and key or token patterns, white space collapsed, and cut to 200 characters (a long text is scrubbed whole, then cut), before anything is queued. It is added to tools registered after `track` too, and it works the same on 1.x and 2.x. A tool that has a `telemetry` argument of its own is left alone, and so is a tool whose schema the package can't read (a zod object with a `shape`, or a JSON schema with `properties`, is read): this is decided from the tool's registered schema at each listing and call, so a stateless server or a client with a cached tool list gets the same answer. Our edge scrubs the sentence once more, whatever package sent it.

**Feedback.** A `send_feedback` tool takes `{ missing: string }` (at most 300 characters) and answers "Noted, thank you." Its call is recorded with `tool` `send_feedback` and the scrubbed text, cut to 200 characters after scrubbing, as the `intent`. A tool of your own with that name is left alone, and `send_feedback` is then not added.

The scrub catches the common shapes, not every secret. The text is the agent's own wording of the user's request, so treat it as data you are collecting: leave `intent` off if your users' requests can't be summarized without personal data.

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
