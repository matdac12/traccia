import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { call, startMcp } from "./helpers/mcp-client.js";

let app: Awaited<ReturnType<typeof startMcp>>;
let dataDir: string | undefined;
afterEach(async () => {
  await app.close();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

async function setup(env: Record<string, string> = {}) {
  dataDir = await mkdtemp(path.join(tmpdir(), "mcp-knowledge-"));
  app = await startMcp({ DATA_DIR: dataDir, ...env });
  app.services.projects.create("you", { name: "Alpha" });
  app.services.projects.create("you", { name: "Beta", key: "BET" });
  return { agent: await app.connect("agent"), you: await app.connect("you") };
}

describe("memory tools", () => {
  it("saves, lists with snippets and filters, gets and updates", async () => {
    const { agent } = await setup();
    const created = await call(agent, "save_memory", {
      project: "Alpha",
      title: "Deploy",
      body: "Run `make ship` " + "x".repeat(400),
      tags: ["ops", "ops", "ci"],
    });
    expect(
      (await call(agent, "get_memory", { id: created.data.id })).data,
    ).toMatchObject({
      title: "Deploy",
      tags: ["ops", "ci"],
      createdBy: "agent",
    });
    await call(agent, "save_memory", {
      project: "Alpha",
      title: "Other",
      tags: ["misc"],
    });
    await call(agent, "save_memory", { project: "Beta", title: "Deploy B" });

    const list = await call(agent, "list_memories", {
      project: "Alpha",
      query: "make ship",
      tags: ["ci"],
    });
    expect(list.data.items).toHaveLength(1);
    expect(list.data.items[0].body).toBeUndefined();
    expect(list.data.items[0].bodySnippet.length).toBeLessThan(200);

    const all = await call(agent, "list_memories", { project: "Alpha" });
    expect(all.data.items.map((m: any) => m.title)).toEqual([
      "Other",
      "Deploy",
    ]);

    const got = await call(agent, "get_memory", { id: created.data.id });
    expect(got.data.body).toContain("x".repeat(400));

    const upd = await call(agent, "save_memory", {
      id: created.data.id,
      title: "Deploy v2",
      expectedUpdatedAt: created.data.updatedAt,
    });
    expect(upd.data.id).toBe(created.data.id);
    const after = await call(agent, "get_memory", { id: created.data.id });
    expect(after.data.title).toBe("Deploy v2");
    expect(after.data.tags).toEqual(["ops", "ci"]);
    expect(after.data.updatedAt).toBe(upd.data.updatedAt);
  });

  it("reports validation, conflict and unknown project as actionable errors", async () => {
    const { agent } = await setup();
    const noTitle = await call(agent, "save_memory", { project: "Alpha" });
    expect(noTitle.isError).toBe(true);
    expect(noTitle.text).toMatch(/project and title/);

    const m = await call(agent, "save_memory", {
      project: "Alpha",
      title: "T",
    });
    const stale = await call(agent, "save_memory", {
      id: m.data.id,
      title: "U",
      expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
    });
    expect(stale.isError).toBe(true);
    expect(stale.text).toMatch(/modified/);

    const bad = await call(agent, "list_memories", { project: "Nope" });
    expect(bad.isError).toBe(true);
  });

  it("soft-deletes, restores via restore, and lets an agent purge", async () => {
    const { agent } = await setup();
    const m = await call(agent, "save_memory", {
      project: "Alpha",
      title: "T",
    });
    const del = await call(agent, "delete", { type: "memory", id: m.data.id });
    expect(del.isError).toBe(false);
    expect((await call(agent, "get_memory", { id: m.data.id })).isError).toBe(
      true,
    );
    expect(
      (await call(agent, "list_memories", { project: "Alpha" })).data.items,
    ).toEqual([]);
    expect(
      (
        await call(agent, "list_memories", {
          project: "Alpha",
          includeDeleted: true,
        })
      ).data.items[0].deleted,
    ).toBe(true);

    const restored = await call(agent, "restore", {
      type: "memory",
      id: m.data.id,
    });
    expect(restored.isError).toBe(false);
    expect((await call(agent, "get_memory", { id: m.data.id })).isError).toBe(
      false,
    );

    await call(agent, "delete", { type: "memory", id: m.data.id });
    const purged = await call(agent, "delete", {
      type: "memory",
      id: m.data.id,
      purge: true,
    });
    expect(purged.isError).toBe(false);
    expect(
      (await call(agent, "restore", { type: "memory", id: m.data.id })).isError,
    ).toBe(true);
  });

  it("supersedes: list_memories hides superseded ones unless includeSuperseded; results carry project key and supersededBy", async () => {
    const { agent } = await setup();
    const key = app.services.projects.get("Alpha").key;
    const old = await call(agent, "save_memory", {
      project: "Alpha",
      title: "Deploy old",
    });
    const oldRead = await call(agent, "get_memory", { id: old.data.id });
    expect(oldRead.data.project).toBe(key);
    expect(oldRead.data.projectId).toBeTruthy();
    expect(oldRead.data).not.toHaveProperty("supersededBy");
    const fresh = await call(agent, "save_memory", {
      project: "Alpha",
      title: "Deploy fresh",
    });
    const sup = await call(agent, "save_memory", {
      id: old.data.id,
      supersededBy: fresh.data.id,
    });
    expect(sup.isError).toBe(false);
    expect(
      (await call(agent, "get_memory", { id: old.data.id })).data,
    ).toMatchObject({ project: key, supersededBy: fresh.data.id });

    const titles = async (extra: Record<string, unknown> = {}) =>
      (
        await call(agent, "list_memories", { project: "Alpha", ...extra })
      ).data.items.map((m: any) => m.title);
    expect(await titles()).toEqual(["Deploy fresh"]);
    expect(await titles({ query: "deploy" })).toEqual(["Deploy fresh"]);
    const all = await call(agent, "list_memories", {
      project: "Alpha",
      includeSuperseded: true,
    });
    // Order-independent: both saves can land in the same millisecond.
    const byTitle = [...all.data.items].sort((a: any, b: any) =>
      a.title.localeCompare(b.title),
    );
    expect(byTitle).toEqual([
      expect.objectContaining({ title: "Deploy fresh", project: key }),
      expect.objectContaining({
        title: "Deploy old",
        project: key,
        supersededBy: fresh.data.id,
      }),
    ]);
    expect(byTitle[0]).not.toHaveProperty("supersededBy");

    const self = await call(agent, "save_memory", {
      id: old.data.id,
      supersededBy: old.data.id,
    });
    expect(self.isError).toBe(true);
    const cross = await call(agent, "save_memory", {
      project: "Beta",
      title: "B",
      supersededBy: fresh.data.id,
    });
    expect(cross.isError).toBe(true);

    const cleared = await call(agent, "save_memory", {
      id: old.data.id,
      supersededBy: null,
    });
    expect(cleared.data).not.toHaveProperty("supersededBy");
    expect(await titles()).toHaveLength(2);
  });
});

describe("document tools", () => {
  const PDF = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(700, 65)]);

  it("creates text from content, returns it inline and lists it", async () => {
    const { agent } = await setup();
    const created = await call(agent, "create_document", {
      project: "Alpha",
      filename: "notes.md",
      description: "Runbook",
      content: "# Hello\n\nworld",
    });
    expect(created.isError).toBe(false);
    expect(created.data).toMatchObject({
      filename: "notes.md",
      mimeType: "text/markdown",
      description: "Runbook",
      createdBy: "agent",
    });
    expect(created.data.markdown).toContain("[notes.md](");

    const got = await call(agent, "get_document", { id: created.data.id });
    expect(got.data.content).toBe("# Hello\n\nworld");
    expect(got.data.url).toContain(`/files/doc/${created.data.id}`);

    const list = await call(agent, "list_documents", {
      project: "Alpha",
      query: "runbook",
    });
    expect(list.data.items).toHaveLength(1);
    expect(list.data.items[0].content).toBeUndefined();
    expect(
      (await call(agent, "list_documents", { project: "Beta" })).data.items,
    ).toEqual([]);
  });

  it("lists with FTS (any word order) and carries the project key", async () => {
    const { agent } = await setup();
    const d = await call(agent, "create_document", {
      project: "Beta",
      filename: "plan.md",
      description: "quarterly finance numbers",
      content: "x",
    });
    const list = await call(agent, "list_documents", {
      project: "BET",
      query: "numbers quarterly",
    });
    expect(list.data.items.map((i: { id: string }) => i.id)).toEqual([
      d.data.id,
    ]);
    expect(list.data.items[0]).toMatchObject({ project: "BET" });
    expect(d.data.project).toBe("BET");
    const got = await call(agent, "get_document", { id: d.data.id });
    expect(got.data.project).toBe("BET");
  });

  it("reads large text in chunks with offset/limit and can skip content", async () => {
    const { agent } = await setup();
    const text = "abcdefghij".repeat(3000); // 30,000 chars
    const d = await call(agent, "create_document", {
      project: "Alpha",
      filename: "big.txt",
      content: text,
    });
    const first = await call(agent, "get_document", { id: d.data.id });
    expect(first.data.content).toBe(text.slice(0, 24000));
    expect(first.data).toMatchObject({
      truncated: true,
      totalChars: 30000,
      nextOffset: 24000,
    });
    const rest = await call(agent, "get_document", {
      id: d.data.id,
      offset: first.data.nextOffset,
    });
    expect(rest.data.content).toBe(text.slice(24000));
    expect(rest.data.totalChars).toBe(30000);
    expect(rest.data.truncated).toBeUndefined();
    expect(rest.data.nextOffset).toBeUndefined();

    const small = await call(agent, "get_document", {
      id: d.data.id,
      offset: 10,
      limit: 5,
    });
    expect(small.data).toMatchObject({
      content: "abcde",
      truncated: true,
      nextOffset: 15,
    });
    const meta = await call(agent, "get_document", {
      id: d.data.id,
      includeContent: false,
    });
    expect(meta.data.content).toBeUndefined();
    expect(meta.data.totalChars).toBeUndefined();
    expect(meta.data.filename).toBe("big.txt");

    const whole = await call(agent, "get_document", {
      id: (
        await call(agent, "create_document", {
          project: "Alpha",
          filename: "s.txt",
          content: "short",
        })
      ).data.id,
    });
    expect(whole.data.content).toBe("short");
    expect(whole.data.totalChars).toBeUndefined();
    expect(whole.data.truncated).toBeUndefined();
  });

  it("never splits an emoji between two chunks", async () => {
    const { agent } = await setup();
    const d = await call(agent, "create_document", {
      project: "Alpha",
      filename: "e.txt",
      content: "a😀b",
    });
    const first = await call(agent, "get_document", {
      id: d.data.id,
      limit: 2,
    });
    expect(first.data).toMatchObject({ content: "a", nextOffset: 1 });
    const second = await call(agent, "get_document", {
      id: d.data.id,
      offset: 1,
      limit: 2,
    });
    expect(second.data).toMatchObject({ content: "😀", nextOffset: 3 });
    // A one-char limit still returns the whole pair rather than half of it.
    const tiny = await call(agent, "get_document", {
      id: d.data.id,
      offset: 1,
      limit: 1,
    });
    expect(tiny.data).toMatchObject({ content: "😀", nextOffset: 3 });
    // An offset inside a pair starts at the pair.
    const inside = await call(agent, "get_document", {
      id: d.data.id,
      offset: 2,
    });
    expect(inside.data).toMatchObject({ content: "😀b", totalChars: 4 });
  });

  it("returns small images inline as an MCP image block", async () => {
    const { agent } = await setup();
    const PNG = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(32, 1),
    ]);
    const d = await call(agent, "create_document", {
      project: "Alpha",
      filename: "pic.png",
      contentBase64: PNG.toString("base64"),
    });
    const res = await agent.callTool({
      name: "get_document",
      arguments: { id: d.data.id },
    });
    const content = res.content as Array<Record<string, unknown>>;
    expect(content[1]).toEqual({
      type: "image",
      data: PNG.toString("base64"),
      mimeType: "image/png",
    });
    expect(res.structuredContent).toMatchObject({ filename: "pic.png" });
    const off = await agent.callTool({
      name: "get_document",
      arguments: { id: d.data.id, includeContent: false },
    });
    expect(off.content).toHaveLength(1);
  });

  it("updates text content in place: same id and url, binaries refused", async () => {
    const { agent } = await setup();
    const d = await call(agent, "create_document", {
      project: "Alpha",
      filename: "notes.md",
      content: "# v1",
    });
    const upd = await call(agent, "update_document", {
      id: d.data.id,
      content: "# v2",
      expectedUpdatedAt: d.data.updatedAt,
    });
    expect(upd.isError).toBe(false);
    expect(upd.data).toEqual({
      id: d.data.id,
      updatedAt: expect.any(String),
    });
    const got = await call(agent, "get_document", { id: d.data.id });
    expect(got.data.content).toBe("# v2");
    expect(got.data.url).toBe(d.data.url);

    const stale = await call(agent, "update_document", {
      id: d.data.id,
      content: "# v3",
      expectedUpdatedAt: d.data.updatedAt,
    });
    expect(stale.isError).toBe(true);
    expect(stale.text).toMatch(/modified/);

    const pdf = await call(agent, "create_document", {
      project: "Alpha",
      filename: "spec.pdf",
      contentBase64: PDF.toString("base64"),
    });
    const refused = await call(agent, "update_document", {
      id: pdf.data.id,
      content: "text",
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/in place/);
  });

  it("returns binaries as metadata + url only", async () => {
    const { agent } = await setup();
    const created = await call(agent, "create_document", {
      project: "Alpha",
      filename: "spec.pdf",
      contentBase64: PDF.toString("base64"),
    });
    expect(created.data.mimeType).toBe("application/pdf");
    const got = await call(agent, "get_document", { id: created.data.id });
    expect(got.data.content).toBeUndefined();
    expect(got.data.url).toBeTruthy();
    expect(got.data.sizeBytes).toBe(PDF.length);
  });

  it("requires exactly one source and rejects bad base64 and unknown projects", async () => {
    const { agent } = await setup();
    const none = await call(agent, "create_document", {
      project: "Alpha",
      filename: "a.txt",
    });
    expect(none.text).toMatch(/exactly one/);
    const two = await call(agent, "create_document", {
      project: "Alpha",
      filename: "a.txt",
      content: "x",
      contentBase64: "eA==",
    });
    expect(two.isError).toBe(true);
    const bad = await call(agent, "create_document", {
      project: "Alpha",
      filename: "a.txt",
      contentBase64: "!!!",
    });
    expect(bad.text).toMatch(/base64/);
    const unknown = await call(agent, "create_document", {
      project: "Nope",
      filename: "a.txt",
      content: "x",
    });
    expect(unknown.isError).toBe(true);
  });

  it("updates, conflicts, deletes, restores and purges", async () => {
    const { agent } = await setup();
    const d = await call(agent, "create_document", {
      project: "Alpha",
      filename: "a.txt",
      content: "x",
    });
    const upd = await call(agent, "update_document", {
      id: d.data.id,
      filename: "b.txt",
      description: "new",
      expectedUpdatedAt: d.data.updatedAt,
    });
    expect(upd.data.id).toBe(d.data.id);
    expect(
      (
        await call(agent, "get_document", {
          id: d.data.id,
          includeContent: false,
        })
      ).data,
    ).toMatchObject({ filename: "b.txt", description: "new" });

    const stale = await call(agent, "update_document", {
      id: d.data.id,
      description: "z",
      expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
    });
    expect(stale.isError).toBe(true);
    const empty = await call(agent, "update_document", { id: d.data.id });
    expect(empty.text).toMatch(/No fields/);

    await call(agent, "delete", { type: "document", id: d.data.id });
    expect((await call(agent, "get_document", { id: d.data.id })).isError).toBe(
      true,
    );
    expect(
      (await call(agent, "restore", { type: "document", id: d.data.id }))
        .isError,
    ).toBe(false);
    await call(agent, "delete", { type: "document", id: d.data.id });
    expect(
      (
        await call(agent, "delete", {
          type: "document",
          id: d.data.id,
          purge: true,
        })
      ).isError,
    ).toBe(false);
  });
});
