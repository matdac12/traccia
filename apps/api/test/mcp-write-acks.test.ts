import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { call, startMcp } from "./helpers/mcp-client.js";

// Write tools answer with a compact ack: ids, status where relevant and
// updatedAt, never the bodies or descriptions the agent just sent (TRC-209).

let app: Awaited<ReturnType<typeof startMcp>>;
let dataDir: string | undefined;
afterEach(async () => {
  await app.close();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

async function setup() {
  dataDir = await mkdtemp(path.join(tmpdir(), "mcp-acks-"));
  app = await startMcp({ DATA_DIR: dataDir });
  app.services.projects.create("you", { name: "Alpha", key: "ALP" });
  app.services.labels.create({ name: "bug" });
  return { agent: await app.connect("agent") };
}

const LONG = "long text ".repeat(200);
const ISO = expect.stringMatching(/^\d{4}-\d\d-\d\dT/);
const ID = expect.stringMatching(/^[0-9A-Z]{26}$/);

describe("compact write acks", () => {
  it("save_issue: identifier, status, updatedAt and commentId", async () => {
    const { agent } = await setup();
    const created = await call(agent, "save_issue", {
      project: "ALP",
      title: "T",
      description: LONG,
      labels: ["bug"],
      comment: LONG,
    });
    expect(created.data).toEqual({
      identifier: "ALP-1",
      status: "backlog",
      updatedAt: ISO,
      commentId: ID,
    });
    const updated = await call(agent, "save_issue", {
      id: "ALP-1",
      status: "In Progress",
      description: LONG,
    });
    expect(updated.data).toEqual({
      identifier: "ALP-1",
      status: "in_progress",
      updatedAt: ISO,
    });
    // The write itself happened in full.
    const read = await call(agent, "get_issue", { id: "ALP-1" });
    expect(read.data).toMatchObject({ description: LONG, labels: ["bug"] });
  });

  it("batch_create_issues: per item ref, identifier, status, updatedAt", async () => {
    const { agent } = await setup();
    const res = await call(agent, "batch_create_issues", {
      items: [
        { ref: "a", project: "ALP", title: "A", description: LONG },
        { project: "ALP", title: "B", blockedBy: ["a"], comment: LONG },
      ],
    });
    expect(res.data).toEqual({
      items: [
        { ref: "a", identifier: "ALP-1", status: "backlog", updatedAt: ISO },
        {
          identifier: "ALP-2",
          status: "backlog",
          updatedAt: ISO,
          commentId: ID,
        },
      ],
    });
  });

  it("save_comment: id and updatedAt, on create and on edit", async () => {
    const { agent } = await setup();
    await call(agent, "save_issue", { project: "ALP", title: "T" });
    const created = await call(agent, "save_comment", {
      issueId: "ALP-1",
      body: LONG,
    });
    expect(created.data).toEqual({ id: ID, updatedAt: ISO });
    const edited = await call(agent, "save_comment", {
      id: created.data.id,
      body: `${LONG}!`,
    });
    expect(edited.data).toEqual({ id: created.data.id, updatedAt: ISO });
  });

  it("save_memory: id and updatedAt", async () => {
    const { agent } = await setup();
    const res = await call(agent, "save_memory", {
      project: "ALP",
      title: "T",
      body: LONG,
      tags: ["a"],
    });
    expect(res.data).toEqual({ id: ID, updatedAt: ISO });
    const read = await call(agent, "get_memory", { id: res.data.id });
    expect(read.data.body).toBe(LONG);
  });

  it("create_document: id, filename, url, markdown and updatedAt, no description echo", async () => {
    const { agent } = await setup();
    const res = await call(agent, "create_document", {
      project: "ALP",
      filename: "notes.md",
      content: "v1",
      description: LONG.slice(0, 1000),
    });
    expect(res.data).toEqual({
      id: ID,
      filename: "notes.md",
      url: expect.stringContaining(`/files/doc/${res.data.id}`),
      markdown: expect.stringContaining("notes.md"),
      updatedAt: ISO,
    });
  });

  it("update_document: id and updatedAt", async () => {
    const { agent } = await setup();
    const doc = await call(agent, "create_document", {
      project: "ALP",
      filename: "notes.md",
      content: "v1",
    });
    const res = await call(agent, "update_document", {
      id: doc.data.id,
      content: LONG,
      description: LONG.slice(0, 1000),
    });
    expect(res.data).toEqual({ id: doc.data.id, updatedAt: ISO });
  });

  it("save_project: id, key and updatedAt", async () => {
    const { agent } = await setup();
    const res = await call(agent, "save_project", {
      name: "Beta",
      key: "BET",
      description: LONG,
    });
    expect(res.data).toEqual({ id: ID, key: "BET", updatedAt: ISO });
  });

  it("save_milestone: id and updatedAt", async () => {
    const { agent } = await setup();
    const res = await call(agent, "save_milestone", {
      project: "ALP",
      name: "M1",
      description: LONG,
    });
    expect(res.data).toEqual({ id: ID, updatedAt: ISO });
  });
});
