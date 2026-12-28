import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it, vi } from "vitest";
import { createServices } from "../src/service/index.js";
import { createToken } from "../src/service/tokens.js";
import { createTestApp } from "./helpers/test-app.js";

// A client that goes away mid-request must not cost the pool its server, or
// leave it uncleared (TRC-218).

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

/** A promise with its settlers, for waiting on events instead of sleeping. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("MCP route pooling, aborted request", () => {
  it("still clears and releases the server, which serves the next one", async () => {
    // The tool call stays in flight until the test lets the download fail.
    const started = deferred<void>();
    const download = deferred<never>();
    const t = createTestApp(
      {},
      {
        fetchSource: () => {
          started.resolve();
          return download.promise;
        },
      },
    );
    const services = createServices({ db: t.db, defaultIssueKey: "TRC" });
    services.projects.create("you", { name: "Alpha", key: "ALP" });
    services.issues.create("you", { project: "ALP", title: "T" });
    const { token } = createToken(t.db, { name: "agent", actor: "agent" });

    const aborted = deferred<void>();
    const handled: Array<Response | Promise<Response>> = [];
    const { server, port } = await new Promise<{
      server: ReturnType<typeof serve>;
      port: number;
    }>((resolve) => {
      const server = serve(
        {
          fetch: (req, env) => {
            req.signal.addEventListener("abort", () => aborted.resolve());
            const response = t.app.fetch(req, env);
            handled.push(response);
            return response;
          },
          port: 0,
          hostname: "127.0.0.1",
        },
        (info: AddressInfo) => resolve({ server, port: info.port }),
      );
    });
    const post = (method: string, params: object, signal?: AbortSignal) =>
      fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal,
      });

    try {
      const client = new AbortController();
      const request = post(
        "tools/call",
        {
          name: "create_attachment",
          arguments: {
            issueId: "ALP-1",
            filename: "a.txt",
            sourceUrl: "https://example.com/a.txt",
          },
        },
        client.signal,
      );
      const rejected = expect(request).rejects.toThrow(/abort/i);
      await started.promise;
      client.abort();
      await rejected;
      await aborted.promise;
      expect(cleared).toHaveLength(0);

      download.reject(new Error("download failed"));
      await handled[0];
      expect(cleared).toHaveLength(1);

      const next = await post("tools/list", {});
      expect(next.status).toBe(200);
      expect(cleared).toHaveLength(2);
      expect(cleared[1]).toBe(cleared[0]);
    } finally {
      server.close();
    }
  });
});
