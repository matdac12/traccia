import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import { clearClientState, createMcpServer } from "../src/mcp/server.js";
import { createServerPool } from "../src/mcp/server-pool.js";
import { createTestDb } from "./helpers/test-db.js";

// A pooled server must hold nothing from the request it served: the SDK
// keeps the last initialize's client info and capabilities after close(),
// and those are client-sized (up to the body cap) and another client's.

function build() {
  const config = loadConfig({ BASE_URL: "http://localhost:8787" });
  const { db } = createTestDb();
  const logger = createLogger(config.logLevel, () => {});
  return createMcpServer(
    { container: { config, db, logger }, actor: "agent" },
    { attachments: {} as never },
    "full",
  );
}

async function serveInitialize(server: McpServer) {
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "big-client", version: "x".repeat(10_000) },
    { capabilities: { experimental: { blob: { data: "y".repeat(10_000) } } } },
  );
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  await client.close();
  await server.close();
}

describe("pooled MCP server client state", () => {
  it("a served server keeps the client's info until cleared, then nothing", async () => {
    const server = build();
    await serveInitialize(server);
    expect(server.server.getClientVersion()?.name).toBe("big-client");
    clearClientState(server);
    expect(server.server.getClientVersion()).toBeUndefined();
    expect(server.server.getClientCapabilities()).toBeUndefined();
  });

  it("throws when the SDK keeps client state somewhere it cannot clear", () => {
    const stuck = {
      server: {
        getClientVersion: () => ({ name: "a", version: "1" }),
        getClientCapabilities: () => undefined,
      },
    } as unknown as McpServer;
    expect(() => clearClientState(stuck)).toThrow(/client state/);
  });

  it("the pool discards a server whose reset throws", () => {
    let built = 0;
    const p = createServerPool(
      () => {
        built += 1;
        return build();
      },
      { reset: clearClientState },
    );
    const healthy = p.acquire("k");
    const stuck = p.acquire("k");
    // As after an SDK upgrade: clearing leaves the getter answering.
    stuck.server.getClientVersion = () => ({ name: "a", version: "1" });
    // The key already has an idle list, so a pooled stuck server would show.
    p.release("k", healthy);
    expect(() => p.release("k", stuck)).toThrow(/client state/);
    expect(p.acquire("k")).toBe(healthy);
    expect(p.acquire("k")).not.toBe(stuck);
    expect(built).toBe(3);
  });

  it("the pool clears a server before keeping it idle", () => {
    const reset: string[] = [];
    const p = createServerPool((key) => ({ key }), {
      maxIdle: 1,
      reset: (s) => reset.push(s.key),
    });
    const a = p.acquire("k");
    const b = p.acquire("k");
    p.release("k", a);
    p.release("k", b);
    expect(reset).toEqual(["k"]);
  });
});
