import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it, vi } from "vitest";
import { createToken } from "../src/service/tokens.js";
import { createTestApp } from "./helpers/test-app.js";

// The route clears every server it pools (TRC-213): after an initialize
// with a large client info, the pooled server holds none of it.

const cleared = vi.hoisted(() => [] as McpServer[]);
vi.mock("../src/mcp/server.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/mcp/server.js")>();
  return {
    ...real,
    clearClientState: (server: McpServer) => {
      real.clearClientState(server);
      cleared.push(server);
    },
  };
});

describe("MCP route pooling", () => {
  it("pools a server only after clearing what initialize left on it", async () => {
    const t = createTestApp();
    const { token } = createToken(t.db, { name: "agent", actor: "agent" });
    const res = await t.app.request("/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: { experimental: { blob: "y".repeat(100_000) } },
          clientInfo: { name: "big", version: "x".repeat(100_000) },
        },
      }),
    });
    expect(res.status).toBe(200);
    expect(cleared).toHaveLength(1);
    const server = cleared[0] as McpServer;
    expect(server.server.getClientVersion()).toBeUndefined();
    expect(server.server.getClientCapabilities()).toBeUndefined();
  });
});
