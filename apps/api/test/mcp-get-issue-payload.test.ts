import { afterEach, describe, expect, it } from "vitest";
import { call, startMcp } from "./helpers/mcp-client.js";

// get_issue carries no payload fat (TRC-212): empty relation lists, a
// comment's unchanged updatedAt, priority 0 and full child rows all go.

let app: Awaited<ReturnType<typeof startMcp>>;
afterEach(async () => {
  await app.close();
});

async function setup() {
  app = await startMcp();
  app.services.projects.create("you", { name: "Alpha", key: "ALP" });
  return app.connect("agent");
}

describe("get_issue payload", () => {
  it("omits relations entirely when the issue has none", async () => {
    const agent = await setup();
    await call(agent, "save_issue", { project: "ALP", title: "Alone" });
    const { data } = await call(agent, "get_issue", { id: "ALP-1" });
    expect(data).not.toHaveProperty("relations");
  });

  it("keeps only the non-empty relation lists", async () => {
    const agent = await setup();
    await call(agent, "save_issue", { project: "ALP", title: "Blocker" });
    await call(agent, "save_issue", {
      project: "ALP",
      title: "Blocked",
      blockedBy: ["ALP-1"],
    });
    const { data } = await call(agent, "get_issue", { id: "ALP-2" });
    expect(data.relations).toEqual({
      blockedBy: [{ identifier: "ALP-1", title: "Blocker", status: "backlog" }],
    });
  });

  it("omits priority 0 and keeps a set priority", async () => {
    const agent = await setup();
    await call(agent, "save_issue", { project: "ALP", title: "None" });
    await call(agent, "save_issue", {
      project: "ALP",
      title: "High",
      priority: "high",
    });
    const none = await call(agent, "get_issue", { id: "ALP-1" });
    expect(none.data).not.toHaveProperty("priority");
    const high = await call(agent, "get_issue", { id: "ALP-2" });
    expect(high.data.priority).toBe(2);
  });

  it("lists children as identifier, title, status and a non-zero priority", async () => {
    const agent = await setup();
    await call(agent, "save_issue", { project: "ALP", title: "Parent" });
    await call(agent, "save_issue", {
      project: "ALP",
      title: "Child A",
      description: "Some text",
      labels: [],
      parentId: "ALP-1",
      priority: 3,
    });
    await call(agent, "save_issue", {
      project: "ALP",
      title: "Child B",
      parentId: "ALP-1",
      status: "Done",
    });
    const { data } = await call(agent, "get_issue", { id: "ALP-1" });
    expect(data.children).toEqual([
      { identifier: "ALP-2", title: "Child A", status: "backlog", priority: 3 },
      { identifier: "ALP-3", title: "Child B", status: "done" },
    ]);
  });

  it("omits a comment's updatedAt while it equals createdAt", async () => {
    const agent = await setup();
    await call(agent, "save_issue", { project: "ALP", title: "T" });
    const first = await call(agent, "save_comment", {
      issueId: "ALP-1",
      body: "first",
    });
    await call(agent, "save_comment", { issueId: "ALP-1", body: "second" });
    // Edited a moment later, so updatedAt differs from createdAt.
    await new Promise((r) => setTimeout(r, 5));
    await call(agent, "save_comment", { id: first.data.id, body: "edited" });
    const { data } = await call(agent, "get_issue", { id: "ALP-1" });
    const [edited, plain] = data.comments;
    expect(edited.body).toBe("edited");
    expect(edited.updatedAt).toBeDefined();
    expect(edited.updatedAt).not.toBe(edited.createdAt);
    expect(plain).not.toHaveProperty("updatedAt");
    expect(plain.createdAt).toBeDefined();
  });

  it("applies the same shape to each item of the ids form", async () => {
    const agent = await setup();
    await call(agent, "save_issue", { project: "ALP", title: "One" });
    const { data } = await call(agent, "get_issue", { ids: ["ALP-1"] });
    expect(data.items[0]).not.toHaveProperty("relations");
    expect(data.items[0]).not.toHaveProperty("priority");
  });
});
