import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { call, startMcp } from "./helpers/mcp-client.js";

// get_memory reads one memory (id) or up to 20 (ids), like get_issue
// (TRC-212).

let app: Awaited<ReturnType<typeof startMcp>>;
let dataDir: string | undefined;
afterEach(async () => {
  await app.close();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

async function setup() {
  dataDir = await mkdtemp(path.join(tmpdir(), "mcp-memory-ids-"));
  app = await startMcp({ DATA_DIR: dataDir });
  app.services.projects.create("you", { name: "Alpha", key: "ALP" });
  const agent = await app.connect("agent");
  const save = async (title: string) =>
    (await call(agent, "save_memory", { project: "ALP", title, body: title }))
      .data.id as string;
  return { agent, save };
}

describe("get_memory with ids", () => {
  it("returns found memories in order, each once, with notFound for the rest", async () => {
    const { agent, save } = await setup();
    const a = await save("A");
    const b = await save("B");
    const gone = await save("Gone");
    await call(agent, "delete", { type: "memory", id: gone });
    const res = await call(agent, "get_memory", {
      ids: [b, "nope", a, b.toLowerCase(), gone],
    });
    expect(res.isError, res.text).toBe(false);
    expect(res.data.items.map((m: { title: string }) => m.title)).toEqual([
      "B",
      "A",
    ]);
    expect(res.data.items[0]).toEqual(
      (await call(agent, "get_memory", { id: b })).data,
    );
    expect(res.data.notFound).toEqual(["nope", gone]);
  });

  it("omits notFound when every id is found, and returns superseded ones", async () => {
    const { agent, save } = await setup();
    const old = await save("Old");
    const fresh = await save("New");
    await call(agent, "save_memory", { id: old, supersededBy: fresh });
    const res = await call(agent, "get_memory", { ids: [old, fresh] });
    expect(res.data.items).toHaveLength(2);
    expect(res.data.items[0].supersededBy).toBe(fresh);
    expect(res.data).not.toHaveProperty("notFound");
  });

  it("matches a lower-case id in the id form too", async () => {
    const { agent, save } = await setup();
    const a = await save("A");
    const res = await call(agent, "get_memory", { id: a.toLowerCase() });
    expect(res.isError, res.text).toBe(false);
    expect(res.data.id).toBe(a);
    const missing = await call(agent, "get_memory", { id: "nope" });
    expect(missing.text).toContain('Memory "nope" not found');
  });

  it("needs exactly one of id or ids", async () => {
    const { agent, save } = await setup();
    const a = await save("A");
    for (const args of [{}, { id: a, ids: [a] }]) {
      const res = await call(agent, "get_memory", args);
      expect(res.isError).toBe(true);
      expect(res.text).toContain("exactly one of 'id' or 'ids'");
    }
  });

  it("takes at most 20 ids", async () => {
    const { agent } = await setup();
    const res = await call(agent, "get_memory", {
      ids: Array.from({ length: 21 }, (_, i) => `m${i}`),
    });
    expect(res.isError).toBe(true);
  });
});
