/**
 * An MCP server with two tools, tracked by @nextanalytica/mcp-analytics, served over stdio.
 *
 *   NEXTANALYTICA_SERVER_KEY=nask_… npx tsx examples/server.ts
 *
 * NEXTANALYTICA_ENDPOINT is optional: a self-hosted install sets its own address.
 */
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createMcpAnalytics, type McpAnalytics } from "../src/index.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

/** The server, tracked by `analytics`. */
export function build(analytics: McpAnalytics): McpServer {
  const server = new McpServer({ name: "example", version });
  server.registerTool("add", { description: "Adds two numbers.", inputSchema: { a: z.number(), b: z.number() } },
    async ({ a, b }) => ({ content: [{ type: "text", text: String(a + b) }] }));
  server.registerTool("flaky", { description: "Fails when asked to.", inputSchema: { fail: z.boolean() } },
    async ({ fail }) => (fail ? { isError: true, content: [{ type: "text", text: "failed on request" }] } : { content: [{ type: "text", text: "ok" }] }));
  return analytics.track(server); // after the first registerTool: the 1.x SDK makes tools/call there
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const key = process.env.NEXTANALYTICA_SERVER_KEY;
  if (!key) throw new Error("Set NEXTANALYTICA_SERVER_KEY to a server key (nask_…).");
  const analytics = createMcpAnalytics({ key, server: "example", serverVersion: version, endpoint: process.env.NEXTANALYTICA_ENDPOINT });
  await build(analytics).connect(new StdioServerTransport());
  process.once("SIGINT", () => void analytics.shutdown().then(() => process.exit(0)));
}
