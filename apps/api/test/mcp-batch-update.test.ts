import { afterEach, describe, expect, it } from "vitest";
import { call, startMcp } from "./helpers/mcp-client.js";

// batch_update_issues (TRC-220): save_issue updates for many issues, all or
// none, in one transaction.

let app: Awaited<ReturnType<typeof startMcp>>;
afterEach(() => app.close());

async function setup(count = 4) {
  app = await startMcp();
  const { projects, labels, milestones, issues } = app.services;
  projects.create("you", { name: "Alpha", key: "ALP" });
  projects.create("you", { name: "Beta", key: "BET" });
  labels.create({ name: "bug" });
  labels.create({ name: "feature" });
  milestones.create("you", "ALP", { name: "M1" });
  for (let i = 1; i <= count; i++) {
    issues.create("you", {
      project: "ALP",
      title: `T${i}`,
      description: `text ${i}`,
    });
  }
  const agent = await app.connect("agent");
  return {
    agent,
    batch: (items: unknown) => call(agent, "batch_update_issues", { items }),
    get: (id: string) =>
      app.services.issues.get(id, ["comments", "relations", "activity"]),
  };
}

/** Every row an update can touch. */
const rows = () =>
  Object.fromEntries(
    [
      "issues",
      "issue_labels",
      "issue_relations",
      "issue_related",
      "comments",
      "activity",
      "search_index",
    ].map((t) => [t, app.sqlite.prepare(`SELECT * FROM ${t}`).all()]),
  );

describe("batch_update_issues", () => {
  it("updates different fields per item and answers with save_issue's acks in input order", async () => {
    const { agent, batch, get } = await setup();
    const res = await batch([
      { id: "ALP-3", status: "done", comment: "shipped" },
      {
        id: "alp-1",
        title: "New",
        priority: "high",
        assignee: "agent",
        milestone: "m1",
        addLabels: ["bug"],
        addBlockedBy: ["ALP-2"],
        descriptionEdits: [{ oldText: "text", newText: "TEXT" }],
        expectedUpdatedAt: get("ALP-1").updatedAt,
      },
      { id: get("ALP-2").id, labels: ["feature"], related: ["ALP-4"] },
      { id: "ALP-4" },
    ]);
    expect(res.isError, res.text).toBe(false);
    expect(res.data).toEqual({
      items: [
        {
          identifier: "ALP-3",
          status: "done",
          updatedAt: get("ALP-3").updatedAt,
          commentId: get("ALP-3").comments[0]?.id,
        },
        ...["ALP-1", "ALP-2", "ALP-4"].map((identifier) => ({
          identifier,
          status: "backlog",
          updatedAt: get(identifier).updatedAt,
        })),
      ],
    });
    const read = await call(agent, "get_issue", {
      ids: ["ALP-1", "ALP-2", "ALP-3"],
    });
    expect(read.data.items[0]).toMatchObject({
      title: "New",
      description: "TEXT 1",
      priority: 2,
      assignee: "agent",
      milestone: "M1",
      labels: ["bug"],
      relations: { blockedBy: [{ identifier: "ALP-2" }] },
    });
    expect(read.data.items[1]).toMatchObject({
      labels: ["feature"],
      relations: { related: [{ identifier: "ALP-4" }] },
    });
    expect(get("ALP-3").comments[0]).toMatchObject({
      body: "shipped",
      actor: "agent",
    });
  });

  it.each([
    ["an unknown issue", { id: "ALP-99" }, "items[2] (ALP-99): ", "not found"],
    [
      "an unknown label",
      { id: "ALP-3", addLabels: ["nope"] },
      "items[2] (ALP-3): ",
      "nope",
    ],
    [
      "an edit that does not match",
      { id: "ALP-3", descriptionEdits: [{ oldText: "zzz", newText: "" }] },
      "items[2] (ALP-3): ",
      "descriptionEdits[0]: oldText has 0 matches",
    ],
    [
      "a replace mixed with a delta",
      { id: "ALP-3", labels: ["bug"], addLabels: ["feature"] },
      "items[2] (ALP-3): ",
      "Pass either 'labels'",
    ],
    [
      "a stale expectedUpdatedAt",
      {
        id: "ALP-3",
        title: "X",
        expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
      },
      "items[2] (ALP-3): ",
      "Re-read it with get_issue",
    ],
    [
      "a blocker cycle made by the batch itself",
      { id: "ALP-3", addBlocks: ["ALP-1"] },
      "items[2] (ALP-3): ",
      "cycle",
    ],
  ])(
    "%s leaves every issue untouched and names the item",
    async (_what, bad, where, why) => {
      const { batch } = await setup();
      const before = rows();
      const res = await batch([
        {
          id: "ALP-1",
          title: "Changed",
          addLabels: ["bug"],
          addBlocks: ["ALP-3"],
          comment: "hi",
        },
        { id: "ALP-2", status: "done", addRelated: ["ALP-4"] },
        bad,
      ]);
      expect(res.isError).toBe(true);
      expect(res.text.startsWith(where), res.text).toBe(true);
      expect(res.text).toContain(why);
      expect(rows()).toEqual(before);
    },
  );

  it("refuses the same issue twice, also as identifier and id", async () => {
    const { batch, get } = await setup();
    const before = rows();
    for (const again of ["ALP-1", "alp-1", get("ALP-1").id]) {
      const res = await batch([
        { id: "ALP-1", title: "A" },
        { id: "ALP-2", title: "B" },
        { id: again, status: "done" },
      ]);
      expect(res.isError).toBe(true);
      expect(res.text).toContain("items[0] and items[2]");
      expect(res.text).toContain("ALP-1");
    }
    expect(rows()).toEqual(before);
  });

  it("checks expectedUpdatedAt against the state before the call, and acks the final one", async () => {
    const { batch, get } = await setup();
    app.services.issues.update("you", "ALP-2", { parentId: "ALP-1" });
    // Moving the parent also moves and re-stamps ALP-2.
    const res = await batch([
      {
        id: "ALP-2",
        title: "Child",
        expectedUpdatedAt: get("ALP-2").updatedAt,
      },
      {
        id: "ALP-1",
        project: "BET",
        expectedUpdatedAt: get("ALP-1").updatedAt,
      },
    ]);
    expect(res.isError, res.text).toBe(false);
    expect(res.data.items.map((i: any) => i.updatedAt)).toEqual([
      get("ALP-2").updatedAt,
      get("ALP-1").updatedAt,
    ]);
    const { updatedAt } = get("ALP-2");
    const other = await batch([
      { id: "ALP-1", project: "ALP" },
      { id: "ALP-2", title: "Again", expectedUpdatedAt: updatedAt },
    ]);
    expect(other.isError, other.text).toBe(false);
    expect(get("ALP-2").title).toBe("Again");
  });

  it("takes an empty expectedUpdatedAt as no check, like save_issue", async () => {
    const { batch, get } = await setup();
    const res = await batch([
      { id: "ALP-1", title: "A", expectedUpdatedAt: "" },
    ]);
    expect(res.isError, res.text).toBe(false);
    expect(get("ALP-1").title).toBe("A");
  });

  it("takes 1 to 50 items, each with an id and only save_issue's fields", async () => {
    const { batch, get } = await setup(51);
    const all = Array.from({ length: 51 }, (_, i) => ({
      id: `ALP-${i + 1}`,
      status: "todo",
    }));
    expect((await batch([])).isError).toBe(true);
    expect((await batch(all)).isError).toBe(true);
    expect((await batch([{ title: "no id" }])).isError).toBe(true);
    const unknown = await batch([{ id: "ALP-1", state: "done" }]);
    expect(unknown.text).toContain("'state' (use 'status')");
    expect(get("ALP-1").status).toBe("backlog");
    const res = await batch(all.slice(0, 50));
    expect(res.data.items).toHaveLength(50);
    expect(get("ALP-50").status).toBe("todo");
  });

  it("is served by full and worker, not by readonly", async () => {
    await setup();
    const served = async (query: string) =>
      (await (await app.connect("agent", query)).listTools()).tools.some(
        (t) => t.name === "batch_update_issues",
      );
    expect(await served("")).toBe(true);
    expect(await served("?profile=worker")).toBe(true);
    expect(await served("?profile=readonly")).toBe(false);
  });
});
