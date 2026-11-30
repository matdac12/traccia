import { afterEach, describe, expect, it } from "vitest";
import { call, startMcp } from "./helpers/mcp-client.js";

// save_issue and batch_create_issues answer from the row the save returned
// instead of reading it again (TRC-213). The ack must still carry the stored
// status and updatedAt, whatever the save touched (fields, labels,
// relations, a comment, or nothing).

let app: Awaited<ReturnType<typeof startMcp>>;
afterEach(async () => {
  await app.close();
});

async function setup() {
  app = await startMcp();
  app.services.projects.create("you", { name: "Alpha", key: "ALP" });
  app.services.labels.create({ name: "bug" });
  const agent = await app.connect("agent");
  await call(agent, "save_issue", { project: "ALP", title: "Base" });
  return agent;
}

function stored(identifier: string) {
  const row = app.services.issues.get(identifier);
  return { identifier, status: row.status, updatedAt: row.updatedAt };
}

describe("save acks match the stored row", () => {
  it("save_issue create with labels, relations and a comment", async () => {
    const agent = await setup();
    const { data } = await call(agent, "save_issue", {
      project: "ALP",
      title: "New",
      status: "Todo",
      labels: ["bug"],
      blockedBy: ["ALP-1"],
      related: ["ALP-1"],
      comment: "note",
    });
    expect(data).toMatchObject(stored("ALP-2"));
  });

  it.each([
    ["fields", { status: "In Progress" }],
    ["labels only", { addLabels: ["bug"] }],
    ["relations only", { addRelated: ["ALP-2"] }],
    ["a comment only", { comment: "hi" }],
    ["fields and labels", { title: "Renamed", labels: ["bug"] }],
    ["nothing", { title: "Base" }],
  ])("save_issue update: %s", async (_name, change) => {
    const agent = await setup();
    await call(agent, "save_issue", { project: "ALP", title: "Other" });
    const { data } = await call(agent, "save_issue", {
      id: "ALP-1",
      ...change,
    });
    expect(data).toMatchObject(stored("ALP-1"));
  });

  it("batch_create_issues with labels, relations and comments", async () => {
    const agent = await setup();
    const { data } = await call(agent, "batch_create_issues", {
      items: [
        { ref: "a", title: "A", labels: ["bug"], comment: "x" },
        { ref: "b", title: "B", blockedBy: ["a", "ALP-1"], related: ["a"] },
        { ref: "c", title: "C", status: "Done" },
      ].map((item) => ({ project: "ALP", ...item })),
    });
    expect(data.items).toEqual([
      { ref: "a", commentId: expect.any(String), ...stored("ALP-2") },
      { ref: "b", ...stored("ALP-3") },
      { ref: "c", ...stored("ALP-4") },
    ]);
  });
});
