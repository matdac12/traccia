import { describe, expect, it } from "vitest";
import { createServerPool } from "../src/mcp/server-pool.js";
import { call, startMcp } from "./helpers/mcp-client.js";

// Building an MCP server (every tool, strict schemas) costs about a
// millisecond, so the route reuses idle ones (TRC-213). One server serves one
// request at a time, and the idle list per key is capped (256 MB container).

function pool(maxIdle = 2) {
  const built: string[] = [];
  const p = createServerPool(
    (key: string) => {
      built.push(key);
      return { key, n: built.length };
    },
    { maxIdle },
  );
  return { p, built };
}

describe("MCP server pool", () => {
  it("reuses a released server for the next request with the same key", () => {
    const { p, built } = pool();
    const first = p.acquire("agent:full");
    p.release("agent:full", first);
    expect(p.acquire("agent:full")).toBe(first);
    expect(built).toEqual(["agent:full"]);
  });

  it("never hands one server to two requests at once", () => {
    const { p } = pool();
    const a = p.acquire("agent:full");
    const b = p.acquire("agent:full");
    expect(a).not.toBe(b);
  });

  it("keeps servers of different keys apart", () => {
    const { p } = pool();
    const agent = p.acquire("agent:full");
    p.release("agent:full", agent);
    const you = p.acquire("you:full");
    expect(you).not.toBe(agent);
    expect(you.key).toBe("you:full");
  });

  it("serves concurrent requests through the route, each its own answer", async () => {
    const app = await startMcp();
    try {
      app.services.projects.create("you", { name: "Alpha", key: "ALP" });
      const agent = await app.connect("agent");
      for (let i = 1; i <= 8; i++) {
        await call(agent, "save_issue", { project: "ALP", title: `T${i}` });
      }
      const reads = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          call(agent, "get_issue", { id: `ALP-${i + 1}` }),
        ),
      );
      expect(reads.map((r) => r.data.title)).toEqual(
        Array.from({ length: 8 }, (_, i) => `T${i + 1}`),
      );
    } finally {
      await app.close();
    }
  });

  it("keeps at most maxIdle idle servers per key", () => {
    const { p, built } = pool(2);
    const servers = [1, 2, 3].map(() => p.acquire("k"));
    for (const s of servers) p.release("k", s);
    const again = [1, 2, 3].map(() => p.acquire("k"));
    expect(built).toHaveLength(4);
    expect(again.filter((s) => servers.includes(s))).toHaveLength(2);
  });
});
