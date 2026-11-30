import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { createServices } from "../src/service/index.js";
import { createToken } from "../src/service/tokens.js";
import { createTestApp } from "./helpers/test-app.js";

const servers: Array<{ close(): void }> = [];
const clients: Client[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  for (const s of servers.splice(0)) s.close();
});

async function start(query = "") {
  const t = createTestApp();
  const { server, port } = await new Promise<{
    server: ReturnType<typeof serve>;
    port: number;
  }>((resolve) => {
    const server = serve(
      { fetch: t.app.fetch, port: 0, hostname: "127.0.0.1" },
      (info: AddressInfo) => resolve({ server, port: info.port }),
    );
  });
  servers.push(server);
  const { token } = createToken(t.db, { name: "t-agent", actor: "agent" });
  const client = new Client({ name: "test", version: "0" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/mcp${query}`),
      { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
    ),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ text: string }>)[0]?.text ?? "";
    return {
      isError: !!res.isError,
      text,
      data: res.structuredContent as any,
    };
  };
  const services = createServices({
    db: t.db,
    defaultIssueKey: t.config.defaultIssueKey,
    allowAgentPurge: t.config.allowAgentPurge,
  });
  services.projects.create("you", { name: "Alpha", key: "ALP" });
  services.projects.create("you", { name: "Beta", key: "BET" });
  services.labels.create({ name: "bug" });
  services.labels.create({ name: "feature" });
  services.milestones.create("you", "ALP", { name: "M1" });
  return { ...t, call, client, services };
}

/** Every row a batch create can touch, including the identifier counter. */
function snapshot(sqlite: { prepare(sql: string): { all(): unknown[] } }) {
  const tables = [
    "issues",
    "issue_keys",
    "issue_labels",
    "issue_relations",
    "issue_related",
    "comments",
    "activity",
    "search_index",
  ];
  return Object.fromEntries(
    tables.map((t) => [
      t,
      sqlite
        .prepare(`SELECT * FROM ${t}`)
        .all()
        .map((r) => JSON.stringify(r))
        .sort(),
    ]),
  );
}

const ids = (rs: Array<{ identifier: string }>) => rs.map((r) => r.identifier);

/**
 * batch_create_issues answers with compact acks; read the created issues
 * back (in ack order) to check what the batch stored.
 */
async function readBack(
  call: Awaited<ReturnType<typeof start>>["call"],
  acks: Array<{ identifier: string }>,
) {
  const res = await call("get_issue", {
    ids: ids(acks),
    include: ["relations"],
  });
  return res.data.items;
}

describe("batch_create_issues", () => {
  it("creates a linked tree with forward and backward refs in one call", async () => {
    const { call, services } = await start();
    services.issues.create("you", { project: "ALP", title: "Existing" });

    const res = await call("batch_create_issues", {
      items: [
        // Forward refs: the child and its blocker come later in the list.
        {
          ref: "child",
          project: "ALP",
          title: "Child",
          parentId: "epic",
          blockedBy: ["api"],
          labels: ["bug"],
        },
        {
          ref: "epic",
          project: "Alpha",
          title: "Epic",
          description: "Epic **body**",
          status: "Todo",
          priority: "high",
          milestone: "m1",
          estimate: 5,
          assignee: "agent",
          comment: "Filed from the plan.",
        },
        {
          ref: "api",
          project: "ALP",
          title: "API",
          parentId: "epic",
          blocks: ["ALP-1"],
          related: ["epic"],
        },
        // No ref; a backward ref to an earlier item.
        { project: "ALP", title: "Docs", blockedBy: ["child"] },
      ],
    });
    expect(res.isError, res.text).toBe(false);
    expect(JSON.parse(res.text)).toEqual(res.data);
    const acks = res.data.items;
    expect(acks.map((i: { ref?: string }) => i.ref)).toEqual([
      "child",
      "epic",
      "api",
      undefined,
    ]);
    // Input order; sequential identifiers, parent first.
    expect(ids(acks)).toEqual(["ALP-3", "ALP-2", "ALP-4", "ALP-5"]);
    expect(acks[1].commentId).toEqual(expect.any(String));
    expect(acks[0].commentId).toBeUndefined();
    const items = await readBack(call, acks);
    expect(items.map((i: { title: string }) => i.title)).toEqual([
      "Child",
      "Epic",
      "API",
      "Docs",
    ]);
    expect(items[0]).toMatchObject({
      parent: "ALP-2",
      labels: ["bug"],
      relations: {
        blockedBy: [{ identifier: "ALP-4", title: "API", status: "backlog" }],
        blocks: [{ identifier: "ALP-5", title: "Docs", status: "backlog" }],
      },
    });
    expect(items[0].relations.related).toBeUndefined();
    expect(items[1]).toMatchObject({
      status: "todo",
      priority: 2,
      milestone: "M1",
      estimate: 5,
      assignee: "agent",
    });
    expect(items[2]).toMatchObject({
      parent: "ALP-2",
      relations: {
        blocks: [{ identifier: "ALP-1" }, { identifier: "ALP-3" }],
        related: [{ identifier: "ALP-2" }],
      },
    });

    const epic = services.issues.get("ALP-2", [
      "comments",
      "children",
      "relations",
    ]);
    expect(epic.createdBy).toBe("agent");
    expect(epic.description).toBe("Epic **body**");
    expect(epic.comments[0]).toMatchObject({
      id: acks[1].commentId,
      body: "Filed from the plan.",
      actor: "agent",
    });
    expect(ids(epic.children)).toEqual(["ALP-3", "ALP-4"]);
    expect(ids(epic.relations.related)).toEqual(["ALP-4"]);
    expect(
      ids(services.issues.get("ALP-1", ["relations"]).relations.blockedBy),
    ).toEqual(["ALP-4"]);
  });

  it("matches a ref with stray spaces and rejects save_issue-only fields", async () => {
    const { call, sqlite } = await start();
    const ok = await call("batch_create_issues", {
      items: [
        { ref: "epic", project: "ALP", title: "Epic" },
        {
          project: "ALP",
          title: "Child",
          parentId: " epic ",
          related: ["epic "],
        },
      ],
    });
    expect(ok.isError, ok.text).toBe(false);
    expect((await readBack(call, ok.data.items))[1]).toMatchObject({
      parent: "ALP-1",
      relations: { related: [{ identifier: "ALP-1" }] },
    });

    const before = snapshot(sqlite);
    const stray = await call("batch_create_issues", {
      items: [{ project: "ALP", title: "X", addLabels: ["bug"] }],
    });
    expect(stray.isError).toBe(true);
    expect(stray.text).toContain("addLabels");
    expect(snapshot(sqlite)).toEqual(before);
  });

  it("refuses descriptionEdits on an item, naming it, like save_issue create", async () => {
    const { call, sqlite } = await start();
    const before = snapshot(sqlite);
    const res = await call("batch_create_issues", {
      items: [
        { ref: "a", project: "ALP", title: "A" },
        {
          ref: "b",
          project: "ALP",
          title: "B",
          descriptionEdits: [{ oldText: "x", newText: "y" }],
        },
      ],
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("descriptionEdits only applies when updating");
    expect(res.text).toContain("at items[1]");
    expect(snapshot(sqlite)).toEqual(before);
  });

  it("supports three levels of nesting inside one batch", async () => {
    const { call } = await start();
    const res = await call("batch_create_issues", {
      items: [
        { ref: "c", project: "ALP", title: "C", parentId: "b" },
        { ref: "b", project: "ALP", title: "B", parentId: "a" },
        { ref: "a", project: "ALP", title: "A" },
      ],
    });
    expect(res.isError, res.text).toBe(false);
    const items = await readBack(call, res.data.items);
    expect(items.map((i: { parent?: string }) => i.parent)).toEqual([
      "ALP-2",
      "ALP-1",
      undefined,
    ]);
  });

  it("creates nothing when any item fails, and leaves no identifier gap", async () => {
    const { call, sqlite, services } = await start();
    const existing = services.issues.create("you", {
      project: "ALP",
      title: "Existing",
    });
    const level2 = services.issues.create("you", {
      project: "ALP",
      title: "L2",
      parentId: existing.id,
    });
    const level3 = services.issues.create("you", {
      project: "ALP",
      title: "L3",
      parentId: level2.id,
    });
    services.issues.create("you", {
      project: "BET",
      title: "Beta issue",
    });
    const before = snapshot(sqlite);

    const failures: Array<[string, Record<string, unknown>[], string]> = [
      [
        "bad label",
        [
          { ref: "a", project: "ALP", title: "A", comment: "note" },
          { project: "ALP", title: "B", labels: ["bugg"], blockedBy: ["a"] },
        ],
        "Unknown label 'bugg'",
      ],
      [
        "blocker cycle through batch refs",
        [
          { ref: "a", project: "ALP", title: "A", blockedBy: ["b"] },
          { ref: "b", project: "ALP", title: "B", blockedBy: ["a"] },
        ],
        "Blocker cycle",
      ],
      [
        "blocker cycle through an existing issue",
        [
          { ref: "a", project: "ALP", title: "A", blocks: ["ALP-1"] },
          { project: "ALP", title: "B", blockedBy: ["ALP-1"], blocks: ["a"] },
        ],
        "Blocker cycle",
      ],
      [
        "parent cycle",
        [
          { ref: "a", project: "ALP", title: "A", parentId: "b" },
          { ref: "b", project: "ALP", title: "B", parentId: "a" },
        ],
        "Parent cycle",
      ],
      [
        "self parent",
        [{ ref: "a", project: "ALP", title: "A", parentId: "a" }],
        "Parent cycle",
      ],
      [
        "nesting deeper than three levels",
        [
          { ref: "ok", project: "ALP", title: "fine" },
          { project: "ALP", title: "L4", parentId: level3.identifier },
        ],
        "items[1]",
      ],
      [
        "nesting deeper than three levels inside the batch",
        [
          { ref: "a", project: "ALP", title: "A" },
          { ref: "b", project: "ALP", title: "B", parentId: "a" },
          { ref: "c", project: "ALP", title: "C", parentId: "b" },
          { ref: "d", project: "ALP", title: "D", parentId: "c" },
        ],
        "ref 'd'",
      ],
      [
        "cross-project parent",
        [
          { ref: "a", project: "ALP", title: "A" },
          { project: "BET", title: "B", parentId: "a" },
        ],
        "same project",
      ],
      [
        "duplicate ref",
        [
          { ref: "a", project: "ALP", title: "A" },
          { ref: " a ", project: "ALP", title: "B" },
        ],
        "Duplicate ref 'a'",
      ],
      [
        "unknown ref",
        [
          { ref: "a", project: "ALP", title: "A" },
          { ref: "b", project: "ALP", title: "B", related: ["nope"] },
        ],
        "items[1] (ref 'b')",
      ],
      [
        "unknown milestone",
        [
          { ref: "a", project: "ALP", title: "A" },
          { project: "ALP", title: "B", milestone: "M9" },
        ],
        "Unknown milestone 'M9'",
      ],
      [
        "unknown project",
        [
          { ref: "a", project: "ALP", title: "A" },
          { project: "NOPE", title: "B" },
        ],
        "items[1]",
      ],
      [
        "blank comment",
        [{ project: "ALP", title: "A", comment: "  " }],
        "comment",
      ],
      [
        "more than 25 items",
        Array.from({ length: 26 }, (_, i) => ({
          project: "ALP",
          title: `T${i}`,
        })),
        "items",
      ],
      ["no items", [], "items"],
    ];
    for (const [name, items, message] of failures) {
      const res = await call("batch_create_issues", { items });
      expect(res.isError, name).toBe(true);
      expect(res.text, name).toContain(message);
      expect(snapshot(sqlite), name).toEqual(before);
    }

    const next = await call("batch_create_issues", {
      items: [
        { project: "ALP", title: "Next" },
        { project: "ALP", title: "Next too" },
      ],
    });
    expect(ids(next.data.items)).toEqual(["ALP-4", "ALP-5"]);
  });

  it("resolves non-ref references against the issues that existed before the batch", async () => {
    const { call, sqlite } = await start();
    const before = snapshot(sqlite);
    // ALP-1 does not exist yet; the batch's own first issue would get it.
    for (const pointer of [
      { parentId: "ALP-1" },
      { blockedBy: ["ALP-1"] },
      { blocks: ["alp-1"] },
      { related: ["ALP-1"] },
    ]) {
      const res = await call("batch_create_issues", {
        items: [
          { ref: "a", project: "ALP", title: "A" },
          { ref: "b", project: "ALP", title: "B", ...pointer },
        ],
      });
      expect(res.isError, JSON.stringify(pointer)).toBe(true);
      expect(res.text).toContain("items[1] (ref 'b')");
      expect(res.text).toContain("not found");
      expect(snapshot(sqlite)).toEqual(before);
    }
  });

  it("validates projects and labels of every item before inserting any", async () => {
    const { call, services } = await start();
    const l1 = services.issues.create("you", { project: "ALP", title: "L1" });
    const l2 = services.issues.create("you", {
      project: "ALP",
      title: "L2",
      parentId: l1.id,
    });
    const l3 = services.issues.create("you", {
      project: "ALP",
      title: "L3",
      parentId: l2.id,
    });
    // items[0] would only fail on insert (too deep); items[1] is invalid up front.
    const tooDeep = { project: "ALP", title: "L4", parentId: l3.identifier };
    const badLabel = await call("batch_create_issues", {
      items: [tooDeep, { project: "ALP", title: "X", labels: ["bugg"] }],
    });
    expect(badLabel.text).toContain("items[1]: Unknown label 'bugg'");
    const badProject = await call("batch_create_issues", {
      items: [tooDeep, { project: "NOPE", title: "X" }],
    });
    expect(badProject.text).toMatch(/^items\[1\]: .*NOPE/);
  });

  it("caps each item's relation and label lists at 50", async () => {
    const { call } = await start();
    const many = Array.from({ length: 51 }, (_, i) => `ALP-${i + 1}`);
    for (const field of ["labels", "blockedBy", "blocks", "related"]) {
      const res = await call("batch_create_issues", {
        items: [{ project: "ALP", title: "X", [field]: many }],
      });
      expect(res.isError, field).toBe(true);
      expect(res.text, field).toContain(field);
    }
  });

  it("is in the worker profile but not readonly", async () => {
    const worker = await start("?profile=worker");
    const names = (await worker.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("batch_create_issues");
    const readonly = await start("?profile=readonly");
    const ro = (await readonly.client.listTools()).tools.map((t) => t.name);
    expect(ro).not.toContain("batch_create_issues");
  });
});

describe("get_issue with ids (batch read)", () => {
  it("takes exactly one of id and ids", async () => {
    const { call, services } = await start();
    services.issues.create("you", { project: "ALP", title: "A" });
    const both = await call("get_issue", { id: "ALP-1", ids: ["ALP-1"] });
    expect(both.isError).toBe(true);
    expect(both.text).toContain("exactly one of 'id' or 'ids'");
    const neither = await call("get_issue", {});
    expect(neither.isError).toBe(true);
    expect(neither.text).toContain("exactly one of 'id' or 'ids'");
  });

  it("replaces get_issues", async () => {
    const { call } = await start();
    const res = await call("get_issues", { ids: ["ALP-1"] });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Tool get_issues not found");
  });

  it("pages each issue's comments like the single form", async () => {
    const { call, services } = await start();
    const a = services.issues.create("you", { project: "ALP", title: "A" });
    for (const body of ["1", "2", "3", "4", "5"]) {
      services.comments.create("you", a.id, { body });
    }
    const page1 = await call("get_issue", {
      ids: ["ALP-1"],
      include: ["comments"],
    });
    const item = page1.data.items[0];
    expect(item.comments.map((c: { body: string }) => c.body)).toEqual([
      "3",
      "4",
      "5",
    ]);
    expect(item.commentCount).toBe(5);
    const page2 = await call("get_issue", {
      ids: ["ALP-1"],
      include: ["comments"],
      commentsCursor: item.commentsNextCursor,
    });
    expect(
      page2.data.items[0].comments.map((c: { body: string }) => c.body),
    ).toEqual(["1", "2"]);
  });

  it("returns found issues in order, deduplicated, with notFound for the rest", async () => {
    const { call, services } = await start();
    const a = services.issues.create("you", {
      project: "ALP",
      title: "A",
      description: "Full **A**",
    });
    const b = services.issues.create("you", {
      project: "ALP",
      title: "B",
      parentId: a.id,
    });
    const gone = services.issues.create("you", { project: "ALP", title: "C" });
    services.relations.addBlocker("you", b.id, a.id);
    services.comments.create("you", a.id, { body: "hello" });
    await services.trash.delete("you", "issue", gone.id, { purge: false });

    const res = await call("get_issue", {
      ids: ["alp-2", "ALP-1", "ALP-2", "ALP-99", gone.identifier, a.id],
    });
    expect(res.isError, res.text).toBe(false);
    expect(ids(res.data.items)).toEqual(["ALP-2", "ALP-1"]);
    expect(res.data.notFound).toEqual(["ALP-99", "ALP-3"]);
    const [second, first] = res.data.items;
    expect(first).toMatchObject({
      identifier: "ALP-1",
      description: "Full **A**",
      createdBy: "you",
      children: [{ identifier: "ALP-2", title: "B", status: "backlog" }],
      relations: {
        blockedBy: [{ identifier: "ALP-2", title: "B", status: "backlog" }],
      },
    });
    expect(first.descriptionSnippet).toBeUndefined();
    // Lean default: no comments, attachments or activity.
    expect(first.comments).toBeUndefined();
    expect(first.activity).toBeUndefined();
    expect(second).toMatchObject({ parent: "ALP-1" });

    const explicit = await call("get_issue", {
      ids: ["ALP-1"],
      include: ["comments"],
    });
    expect(explicit.data.notFound).toBeUndefined();
    expect(explicit.data.items[0].comments).toMatchObject([
      { body: "hello", actor: "you" },
    ]);
    expect(explicit.data.items[0].relations).toBeUndefined();
    expect(explicit.data.items[0].children).toBeUndefined();

    // The same item shape as get_issue for the same includes.
    const single = await call("get_issue", {
      id: "ALP-1",
      include: ["relations", "children"],
    });
    const batch = await call("get_issue", { ids: ["ALP-1"] });
    expect(batch.data.items[0]).toEqual(single.data);
  });

  it("succeeds with only notFound and rejects more than 20 ids", async () => {
    const { call } = await start();
    const none = await call("get_issue", { ids: ["ALP-1"] });
    expect(none.isError).toBe(false);
    expect(none.data).toEqual({ items: [], notFound: ["ALP-1"] });

    const many = await call("get_issue", {
      ids: Array.from({ length: 21 }, (_, i) => `ALP-${i + 1}`),
    });
    expect(many.isError).toBe(true);
    expect((await call("get_issue", { ids: [] })).isError).toBe(true);
  });

  it("matches ids case-insensitively, first-seen order, no false notFound", async () => {
    const { call, services } = await start();
    const a = services.issues.create("you", { project: "ALP", title: "A" });
    services.issues.create("you", { project: "ALP", title: "B" });
    const res = await call("get_issue", {
      ids: [a.id.toLowerCase(), "alp-2", a.id, "ALP-2"],
    });
    expect(ids(res.data.items)).toEqual(["ALP-1", "ALP-2"]);
    expect(res.data.notFound).toBeUndefined();
  });
});
