import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { descriptionSnippet } from "../src/mcp/tools/present.js";
import { call, startMcp } from "./helpers/mcp-client.js";

// Small payload and wording fixes from the TRC-212 audit: no field repeats
// what the caller already knows, no zero counts, no hint at a tool the
// profile lacks.

let app: Awaited<ReturnType<typeof startMcp>>;
let dataDir: string | undefined;
afterEach(async () => {
  await app.close();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

async function setup() {
  dataDir = await mkdtemp(path.join(tmpdir(), "mcp-papercuts-"));
  app = await startMcp({ DATA_DIR: dataDir });
  app.services.projects.create("you", { name: "Alpha", key: "ALP" });
  app.services.labels.create({ name: "bug" });
  return app.connect("agent");
}

describe("get_project milestones", () => {
  it("do not repeat the briefed project", async () => {
    const agent = await setup();
    await call(agent, "save_milestone", { project: "ALP", name: "M1" });
    const { data } = await call(agent, "get_project", { project: "ALP" });
    expect(data.milestones).toHaveLength(1);
    expect(data.milestones[0]).not.toHaveProperty("project");
    // list_milestones spans projects, so it keeps the name.
    const list = await call(agent, "list_milestones", {});
    expect(list.data.items[0].project).toBe("Alpha");
  });
});

describe("memories and documents", () => {
  it("carry the project key, not the legacy projectId", async () => {
    const agent = await setup();
    const m = await call(agent, "save_memory", {
      project: "ALP",
      title: "Note",
      body: "text",
    });
    const d = await call(agent, "create_document", {
      project: "ALP",
      filename: "a.md",
      content: "x",
    });
    const reads = [
      (await call(agent, "get_memory", { id: m.data.id })).data,
      (await call(agent, "list_memories", { project: "ALP" })).data.items[0],
      (await call(agent, "get_document", { id: d.data.id })).data,
      (await call(agent, "list_documents", { project: "ALP" })).data.items[0],
    ];
    for (const read of reads) {
      expect(read.project).toBe("ALP");
      expect(read).not.toHaveProperty("projectId");
    }
  });

  it("list_memories omits an empty bodySnippet", async () => {
    const agent = await setup();
    await call(agent, "save_memory", { project: "ALP", title: "Title only" });
    const { data } = await call(agent, "list_memories", { project: "ALP" });
    expect(data.items[0].title).toBe("Title only");
    expect(data.items[0]).not.toHaveProperty("bodySnippet");
  });
});

describe("unknown label hint", () => {
  it("names save_issue_label only where the profile serves it", async () => {
    const agent = await setup();
    const worker = await app.connect("agent", "?profile=worker");
    const full = await call(agent, "save_issue", {
      project: "ALP",
      title: "T",
      labels: ["bugg"],
    });
    expect(full.isError).toBe(true);
    expect(full.text).toContain("save_issue_label");
    for (const args of [
      { project: "ALP", title: "T", labels: ["bugg"] },
      { project: "ALP", title: "T", addLabels: ["bugg"] },
    ]) {
      const res = await call(worker, "save_issue", args);
      expect(res.isError).toBe(true);
      expect(res.text).toContain("Unknown label 'bugg'");
      expect(res.text).toContain("Existing labels: bug.");
      expect(res.text).not.toContain("save_issue_label");
    }
    const batch = await call(worker, "batch_create_issues", {
      items: [{ project: "ALP", title: "T", labels: ["bugg"] }],
    });
    expect(batch.isError).toBe(true);
    expect(batch.text).not.toContain("save_issue_label");
  });

  it("worker's tool descriptions do not point at save_issue_label", async () => {
    await setup();
    const worker = await app.connect("agent", "?profile=worker");
    const { tools } = await worker.listTools();
    expect(JSON.stringify(tools)).not.toContain("save_issue_label");
  });
});

describe("descriptionSnippet", () => {
  it("never splits an emoji at the 100-character cut", () => {
    // 99 chars then an emoji (2 UTF-16 units straddling the cut).
    const snippet = descriptionSnippet(`${"x".repeat(99)}😀 and more text`);
    expect(snippet).toBe(`${"x".repeat(99)}…`);
    expect(descriptionSnippet(`${"x".repeat(98)}😀 tail`)).toBe(
      `${"x".repeat(98)}😀…`,
    );
  });
});

describe("delete and restore counts", () => {
  it("omit zero keys", async () => {
    const agent = await setup();
    await call(agent, "save_issue", {
      project: "ALP",
      title: "T",
      comment: "c",
    });
    const del = await call(agent, "delete", { type: "issue", id: "ALP-1" });
    expect(del.data.counts).toEqual({ issues: 1, comments: 1 });
    const res = await call(agent, "restore", { type: "issue", id: "ALP-1" });
    expect(res.data.counts).toEqual({ issues: 1, comments: 1 });
  });
});
