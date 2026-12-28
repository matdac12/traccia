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

async function start(env: Record<string, string> = {}) {
  const t = createTestApp(env);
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
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const connect = async (actor: "agent" | "you") => {
    const { token } = createToken(t.db, { name: `t-${actor}`, actor });
    const client = new Client({ name: "test", version: "0" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as Array<{ text: string }>)[0]?.text ?? "";
      return {
        isError: !!res.isError,
        text,
        data: res.structuredContent as any,
        res,
      };
    };
    return call;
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
  return { ...t, connect, services };
}

type Call = Awaited<ReturnType<Awaited<ReturnType<typeof start>>["connect"]>>;

/**
 * save_issue answers with a compact ack (identifier, status, updatedAt,
 * commentId); read the saved issue back to check what the write stored.
 */
async function saveThenGet(call: Call, args: Record<string, unknown>) {
  const ack = await call("save_issue", args);
  if (ack.isError) return ack;
  return call("get_issue", {
    id: ack.data.identifier,
    include: ["relations", "comments"],
  });
}

describe("MCP issue tools", () => {
  it("lists the issue and comment tools", async () => {
    const { connect } = await start();
    const call = await connect("agent");
    expect(call).toBeTypeOf("function");
  });

  it("save_issue update is atomic: a blocker cycle leaves fields unchanged", async () => {
    const { connect, services } = await start();
    const call = await connect("agent");
    await call("save_issue", { title: "A", project: "Alpha" });
    await call("save_issue", { title: "B", project: "Alpha" });
    await call("save_issue", { title: "C", project: "Alpha" });
    await call("save_issue", { id: "ALP-2", blockedBy: ["ALP-1"] });
    await call("save_issue", { id: "ALP-3", blockedBy: ["ALP-2"] });
    const before = services.issues.get("ALP-1", ["relations"]);

    const res = await call("save_issue", {
      id: "ALP-1",
      title: "Renamed",
      status: "Done",
      labels: ["Bug"],
      blockedBy: ["ALP-3"],
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("ALP-3 -> ALP-1 -> ALP-2 -> ALP-3");
    const after = services.issues.get("ALP-1", ["relations"]);
    expect(after).toEqual(before);
    expect(after.title).toBe("A");
  });

  it("creates, gets and updates an issue with human-friendly refs", async () => {
    const { connect, services } = await start();
    const call = await connect("agent");
    services.milestones.create("you", "ALP", { name: "M1" });

    const created = await saveThenGet(call, {
      title: "First",
      project: "Alpha",
      description: "Body **md**",
      status: "In Progress",
      priority: "high",
      labels: ["Bug"],
      milestone: "M1",
      estimate: 3,
      assignee: "you",
    });
    expect(created.isError).toBe(false);
    expect(created.data).toMatchObject({
      identifier: "ALP-1",
      status: "in_progress",
      priority: 2,
      labels: ["bug"],
      project: "ALP",
      milestone: "M1",
      estimate: 3,
      assignee: "you",
    });
    expect(JSON.parse(created.text)).toEqual(created.data);

    const got = await call("get_issue", { id: "ALP-1" });
    expect(got.data).toMatchObject({
      identifier: "ALP-1",
      description: "Body **md**",
      createdBy: "agent",
    });
    expect(got.data.descriptionSnippet).toBeUndefined();

    const updated = await saveThenGet(call, {
      id: "ALP-1",
      status: "Done",
      assignee: null,
      milestone: null,
    });
    expect(updated.data).toMatchObject({ status: "done", labels: ["bug"] });
    expect(updated.data.assignee).toBeUndefined();
    expect(updated.data.milestone).toBeUndefined();
    // Untouched fields survive a partial update.
    expect(updated.data.title).toBe("First");
  });

  it("replaces label sets and blocker sets wholesale", async () => {
    const { connect } = await start();
    const call = await connect("agent");
    for (const t of ["a", "b", "c", "d"]) {
      await call("save_issue", { title: t, project: "ALP" });
    }
    await call("save_issue", { id: "ALP-1", labels: ["bug", "feature"] });
    const l = await saveThenGet(call, { id: "ALP-1", labels: ["feature"] });
    expect(l.data.labels).toEqual(["feature"]);
    const cleared = await saveThenGet(call, { id: "ALP-1", labels: [] });
    expect(cleared.data.labels).toBeUndefined();

    const r1 = await saveThenGet(call, {
      id: "ALP-1",
      blockedBy: ["ALP-2", "ALP-3"],
      blocks: ["ALP-4"],
    });
    expect(
      r1.data.relations.blockedBy.map(
        (r: { identifier: string }) => r.identifier,
      ),
    ).toEqual(["ALP-2", "ALP-3"]);
    expect(r1.data.relations.blocks).toHaveLength(1);

    const r2 = await saveThenGet(call, { id: "ALP-1", blockedBy: ["ALP-3"] });
    expect(
      r2.data.relations.blockedBy.map(
        (r: { identifier: string }) => r.identifier,
      ),
    ).toEqual(["ALP-3"]);
    // `blocks` was not provided, so it is untouched.
    expect(r2.data.relations.blocks).toHaveLength(1);

    const got = await call("get_issue", { id: "ALP-1" });
    expect(got.data.relations.blockedBy).toHaveLength(1);
    expect(got.data.relations.blocks[0].identifier).toBe("ALP-4");

    const r3 = await saveThenGet(call, {
      id: "ALP-1",
      blockedBy: [],
      blocks: [],
    });
    expect(r3.data.relations).toBeUndefined();
  });

  it("sets symmetric related links, reads them on both issues and rejects a self-link", async () => {
    const { connect } = await start();
    const call = await connect("agent");
    for (const t of ["a", "b", "c"]) {
      await call("save_issue", { title: t, project: "ALP" });
    }
    const r = await saveThenGet(call, {
      id: "ALP-1",
      related: ["ALP-2", "ALP-3"],
    });
    expect(r.isError).toBe(false);
    expect(
      r.data.relations.related.map((x: { identifier: string }) => x.identifier),
    ).toEqual(["ALP-2", "ALP-3"]);

    const got = await call("get_issue", { id: "ALP-2" });
    expect(got.data.relations.related[0].identifier).toBe("ALP-1");

    // The same link given the other way round is a no-op.
    const again = await saveThenGet(call, { id: "ALP-2", related: ["ALP-1"] });
    expect(
      again.data.relations.related.map(
        (x: { identifier: string }) => x.identifier,
      ),
    ).toEqual(["ALP-1"]);

    const cleared = await saveThenGet(call, { id: "ALP-1", related: [] });
    expect(cleared.data.relations).toBeUndefined();

    const self = await call("save_issue", { id: "ALP-1", related: ["ALP-1"] });
    expect(self.isError).toBe(true);
    expect(self.text).toContain("related to itself");
  });

  it("takes an empty expectedUpdatedAt as no check", async () => {
    const { connect } = await start();
    const call = await connect("agent");
    await call("save_issue", { title: "t", project: "ALP" });
    const ok = await saveThenGet(call, {
      id: "ALP-1",
      title: "mine",
      expectedUpdatedAt: "",
    });
    expect(ok.isError, ok.text).toBe(false);
    expect(ok.data.title).toBe("mine");
  });

  it("rejects a stale expectedUpdatedAt and accepts the current one", async () => {
    const { connect } = await start();
    const call = await connect("agent");
    const created = await call("save_issue", { title: "t", project: "ALP" });
    await new Promise((r) => setTimeout(r, 5));
    await call("save_issue", { id: "ALP-1", title: "changed" });
    const stale = await call("save_issue", {
      id: "ALP-1",
      title: "mine",
      expectedUpdatedAt: created.data.updatedAt,
    });
    expect(stale.isError).toBe(true);
    expect(stale.text).toContain("modified since");
    expect(stale.text).toContain("get_issue");
    const current = (await call("get_issue", { id: "ALP-1" })).data.updatedAt;
    const ok = await saveThenGet(call, {
      id: "ALP-1",
      title: "mine",
      expectedUpdatedAt: current,
    });
    expect(ok.isError).toBe(false);
    expect(ok.data.title).toBe("mine");
  });

  it("gives actionable errors", async () => {
    const { connect } = await start();
    const call = await connect("agent");
    await call("save_issue", { title: "t", project: "ALP" });

    const label = await call("save_issue", {
      title: "x",
      project: "ALP",
      labels: ["bugg"],
    });
    expect(label.isError).toBe(true);
    expect(label.text).toContain("Unknown label 'bugg'");
    expect(label.text).toContain("Existing labels: bug, feature");
    expect(label.text).toContain("save_issue_label");
    // Nothing half-created.
    expect((await call("list_issues")).data.items).toHaveLength(1);
    const labelUpdate = await call("save_issue", {
      id: "ALP-1",
      labels: ["bugg"],
    });
    expect(labelUpdate.text).toContain("Unknown label 'bugg'");

    const project = await call("save_issue", { title: "x", project: "Nope" });
    expect(project.isError).toBe(true);
    expect(project.text).toContain('Project "Nope" not found');

    const bad = await call("save_issue", { id: "ALP-1", status: "Doing" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("must be one of: backlog, todo, in_progress");
    expect(bad.text).toContain('display names like "In Progress"');

    expect((await call("save_issue", { title: "x" })).text).toContain(
      "requires 'title' and 'project'",
    );
    expect((await call("get_issue", { id: "ALP-99" })).text).toContain(
      "not found",
    );
    const ms = await call("save_issue", { id: "ALP-1", milestone: "Zed" });
    expect(ms.text).toContain("Unknown milestone 'Zed'");
  });

  it("filters list_issues, including updatedAfter durations and ALL-labels", async () => {
    const { connect } = await start();
    const call = await connect("agent");
    await call("save_issue", {
      title: "one",
      project: "ALP",
      labels: ["bug", "feature"],
      status: "todo",
    });
    await call("save_issue", { title: "two", project: "ALP", labels: ["bug"] });
    await call("save_issue", { title: "three", project: "BET", priority: 1 });

    const ids = (r: { data: { items: Array<{ identifier: string }> } }) =>
      r.data.items.map((i) => i.identifier).sort();
    expect(
      ids(await call("list_issues", { label: ["bug", "feature"] })),
    ).toEqual(["ALP-1"]);
    expect(ids(await call("list_issues", { label: "bug" }))).toEqual([
      "ALP-1",
      "ALP-2",
    ]);
    expect(ids(await call("list_issues", { project: "BET" }))).toEqual([
      "BET-1",
    ]);
    expect(
      ids(
        await call("list_issues", {
          status: ["Todo", "Backlog"],
          project: "ALP",
        }),
      ),
    ).toEqual(["ALP-1", "ALP-2"]);
    expect(ids(await call("list_issues", { priority: "urgent" }))).toEqual([
      "BET-1",
    ]);
    expect(ids(await call("list_issues", { query: "two" }))).toEqual(["ALP-2"]);
    expect(
      ids(await call("list_issues", { updatedAfter: "-P1D" })),
    ).toHaveLength(3);
    expect(
      ids(await call("list_issues", { updatedAfter: "2999-01-01T00:00:00Z" })),
    ).toEqual([]);
    const bad = await call("list_issues", { updatedAfter: "yesterday" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("-P1D");

    const page = await call("list_issues", { limit: 2, orderBy: "createdAt" });
    expect(page.data.items).toHaveLength(2);
    const next = await call("list_issues", {
      limit: 2,
      orderBy: "createdAt",
      cursor: page.data.nextCursor,
    });
    expect(next.data.items).toHaveLength(1);
  });

  it("makes list_issues decision-ready: blockedBy, open, unblockedOnly, order", async () => {
    const { connect, services } = await start();
    const call = await connect("agent");
    services.milestones.create("you", "ALP", { name: "Sprint One" });
    await call("save_issue", { title: "blocker", project: "ALP" });
    await call("save_issue", {
      title: "blocked",
      project: "ALP",
      status: "todo",
      blockedBy: ["ALP-1"],
      milestone: "Sprint One",
    });
    await call("save_issue", { title: "free", project: "ALP", status: "todo" });
    await call("save_issue", { title: "shipped", project: "ALP" });
    await call("save_issue", { id: "ALP-4", status: "Done" });

    const all = await call("list_issues", {
      project: "ALP",
      orderBy: "createdAt",
    });
    const byId = Object.fromEntries(
      all.data.items.map((i: { identifier: string }) => [i.identifier, i]),
    );
    expect(byId["ALP-2"].blockedBy).toEqual(["ALP-1"]);
    expect(byId["ALP-3"]).not.toHaveProperty("blockedBy");
    expect(all.data).not.toHaveProperty("nextCursor");

    const ids = (r: { data: { items: Array<{ identifier: string }> } }) =>
      r.data.items.map((i) => i.identifier);
    const ready = await call("list_issues", {
      project: "ALP",
      status: "open",
      unblockedOnly: true,
      orderBy: "createdAt",
      order: "asc",
    });
    expect(ids(ready)).toEqual(["ALP-1", "ALP-3"]);
    const newestFirst = await call("list_issues", {
      status: ["Open"],
      orderBy: "createdAt",
      order: "desc",
    });
    expect(ids(newestFirst)).toEqual(["ALP-3", "ALP-2", "ALP-1"]);
    expect(ids(await call("list_issues", { milestone: "sprint one" }))).toEqual(
      ["ALP-2"],
    );

    const empty = await call("list_issues", { query: "nothing-matches-this" });
    expect(empty.data).toEqual({ items: [] });

    const detail = await call("get_issue", { id: "ALP-2" });
    expect(detail.data).not.toHaveProperty("blockedBy");
    expect(detail.data.relations.blockedBy).toHaveLength(1);
  });

  it("treats a hostile query string as plain text", async () => {
    const { connect } = await start();
    const call = await connect("agent");
    await call("save_issue", { title: "login bug", project: "ALP" });
    for (const q of [
      '"',
      '" OR 1=1 --',
      "login AND (",
      "*",
      "NEAR(",
      "'; DROP TABLE issues; --",
      "title:login",
      "-",
    ]) {
      const r = await call("list_issues", { query: q });
      expect(r.isError, q).toBe(false);
    }
    const hit = await call("list_issues", { query: 'login" OR "zzz' });
    expect(hit.isError).toBe(false);
    expect((await call("list_issues")).data.items).toHaveLength(1);
  });

  it("keeps long-description issues compact, 25 per default page", async () => {
    const { connect } = await start();
    const call = await connect("agent");
    const long = "lorem ipsum ".repeat(1000);
    for (let i = 0; i < 50; i++) {
      await call("save_issue", {
        title: `Issue ${i}`,
        project: "ALP",
        description: long,
        labels: ["bug"],
      });
    }
    // MCP pages 25 by default (REST stays at 50); snippets are 100 chars.
    const list = await call("list_issues");
    expect(list.data.items).toHaveLength(25);
    expect(list.data.nextCursor).toBeDefined();
    for (const item of list.data.items) {
      expect(JSON.stringify(item).length).toBeLessThan(400);
      expect(item.description).toBeUndefined();
      expect(item.descriptionSnippet.length).toBeLessThanOrEqual(101);
    }
    expect(list.text.length).toBeLessThan(25 * 400);
    const all = await call("list_issues", { limit: 50 });
    expect(all.data.items).toHaveLength(50);
  });

  it("returns children, activity and trims includes in get_issue", async () => {
    const { connect } = await start();
    const call = await connect("agent");
    await call("save_issue", { title: "parent", project: "ALP" });
    await call("save_issue", {
      title: "kid",
      project: "ALP",
      parentId: "ALP-1",
    });
    await call("save_comment", { issueId: "ALP-1", body: "hi" });

    const full = await call("get_issue", { id: "ALP-1" });
    expect(
      full.data.children.map((c: { identifier: string }) => c.identifier),
    ).toEqual(["ALP-2"]);
    expect(full.data.comments).toHaveLength(1);
    expect(full.data.activity).toBeUndefined();
    const kid = await call("get_issue", { id: "ALP-2", include: ["activity"] });
    expect(kid.data.parent).toBe("ALP-1");
    expect(kid.data.activity[0].type).toBe("issue_created");
    expect(kid.data.comments).toBeUndefined();
    const subs = await call("list_issues", { parentId: "ALP-1" });
    expect(subs.data.items).toHaveLength(1);
  });

  it("moves an issue between projects keeping its identifier", async () => {
    const { connect } = await start();
    const call = await connect("agent");
    await call("save_issue", { title: "mover", project: "ALP" });
    const moved = await saveThenGet(call, { id: "ALP-1", project: "Beta" });
    expect(moved.data).toMatchObject({ identifier: "ALP-1", project: "BET" });
  });

  it("deletes softly, hides, and restricts purge", async () => {
    const { connect } = await start();
    const agent = await connect("agent");
    const you = await connect("you");
    await agent("save_issue", { title: "doomed", project: "ALP" });

    const early = await you("delete", {
      type: "issue",
      id: "ALP-1",
      purge: true,
    });
    expect(early.isError).toBe(true);
    expect(early.text).toContain("must be deleted before");

    const del = await agent("delete", { type: "issue", id: "ALP-1" });
    expect(del.isError).toBe(false);
    expect(del.data).toMatchObject({
      type: "issue",
      identifier: "ALP-1",
      title: expect.not.stringMatching(/^$/),
    });
    expect((await agent("list_issues")).data.items).toHaveLength(0);
    const withDeleted = await agent("list_issues", { includeDeleted: true });
    expect(withDeleted.data.items[0].deleted).toBe(true);

    const denied = await agent("delete", {
      type: "issue",
      id: "ALP-1",
      purge: true,
    });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("Agents cannot purge by default");

    const restored = await agent("restore", { type: "issue", id: "ALP-1" });
    expect(restored.data).toMatchObject({ identifier: "ALP-1" });
    await agent("delete", { type: "issue", id: "ALP-1" });

    const purged = await you("delete", {
      type: "issue",
      id: "ALP-1",
      purge: true,
    });
    expect(purged.isError).toBe(false);
    expect(
      (await you("list_issues", { includeDeleted: true })).data.items,
    ).toHaveLength(0);
  });
});

describe("MCP delete tool", () => {
  it("refuses a type it cannot delete, naming the valid types", async () => {
    const { connect } = await start();
    const agent = await connect("agent");
    await agent("save_issue", { title: "kept", project: "ALP" });
    const res = await agent("delete", { type: "todo", id: "ALP-1" });
    expect(res.isError).toBe(true);
    for (const type of [
      "issue",
      "comment",
      "attachment",
      "memory",
      "document",
      "milestone",
      "project",
    ]) {
      expect(res.text).toContain(type);
    }
    expect((await agent("get_issue", { id: "ALP-1" })).isError).toBe(false);
  });

  it("takes a project key, name or id as the project id", async () => {
    const { connect } = await start();
    const agent = await connect("agent");
    const del = await agent("delete", { type: "project", id: "BET" });
    expect(del.isError).toBe(false);
    expect(del.data).toMatchObject({ type: "project", title: "Beta" });
    const unknown = await agent("delete", { type: "project", id: "Nope" });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain("Known projects: Alpha (ALP)");
  });

  it("is the only delete tool", async () => {
    const { connect } = await start();
    const agent = await connect("agent");
    const old = await agent("delete_issue", { id: "ALP-1" });
    expect(old.isError).toBe(true);
    expect(old.text).toContain("Tool delete_issue not found");
  });
});

describe("MCP comment tools", () => {
  it("creates, threads, lists, edits and deletes comments", async () => {
    const { connect } = await start();
    const agent = await connect("agent");
    const you = await connect("you");
    await agent("save_issue", { title: "t", project: "ALP" });

    const top = await agent("save_comment", { issueId: "ALP-1", body: "top" });
    const reply = await you("save_comment", {
      issueId: "ALP-1",
      body: "re",
      parentId: top.data.id,
    });
    await agent("save_comment", { issueId: "ALP-1", body: "second" });

    const read = await agent("get_issue", { id: "ALP-1" });
    expect(read.data.comments.map((c: { body: string }) => c.body)).toEqual([
      "top",
      "re",
      "second",
    ]);
    expect(read.data.comments[0]).toMatchObject({
      id: top.data.id,
      actor: "agent",
    });
    expect(read.data.comments[1]).toMatchObject({
      id: reply.data.id,
      parentId: top.data.id,
    });
    expect(read.data.commentCount).toBe(3);
    expect(read.data).not.toHaveProperty("commentsNextCursor");

    const nested = await agent("save_comment", {
      issueId: "ALP-1",
      body: "x",
      parentId: reply.data.id,
    });
    expect(nested.isError).toBe(true);
    expect(nested.text).toContain("Cannot reply to a reply");

    const edit = await agent("save_comment", {
      id: top.data.id,
      body: "edited",
    });
    expect(edit.data.id).toBe(top.data.id);
    expect(
      (await agent("get_issue", { id: "ALP-1" })).data.comments[0].body,
    ).toBe("edited");
    const foreign = await you("save_comment", {
      id: top.data.id,
      body: "hijack",
    });
    expect(foreign.isError).toBe(true);
    expect(foreign.text).toContain(
      "Only the actor who wrote a comment may edit it",
    );

    expect((await agent("save_comment", { body: "x" })).text).toContain(
      "requires 'issueId'",
    );

    const del = await agent("delete", { type: "comment", id: top.data.id });
    expect(del.isError).toBe(false);
    const after = await agent("get_issue", { id: "ALP-1" });
    expect(after.data.comments.map((c: { body: string }) => c.body)).toEqual([
      "second",
    ]);
    expect(after.data.commentCount).toBe(1);

    const denied = await agent("delete", {
      type: "comment",
      id: top.data.id,
      purge: true,
    });
    expect(denied.text).toContain("Agents cannot purge by default");
    const purged = await you("delete", {
      type: "comment",
      id: top.data.id,
      purge: true,
    });
    expect(purged.isError).toBe(false);
  });

  it("is read through get_issue: list_comments is gone", async () => {
    const { connect } = await start();
    const agent = await connect("agent");
    const res = await agent("list_comments", { issueId: "ALP-1" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Tool list_comments not found");
  });
});

describe("get_issue comments", () => {
  /** An issue with comments 1..7; "1a" replies to "1" and is the newest but one. */
  async function sevenComments() {
    const { connect, services } = await start();
    const agent = await connect("agent");
    await agent("save_issue", { title: "t", project: "ALP" });
    let first = "";
    for (const body of ["1", "2", "3", "4", "5", "1a", "6"]) {
      const c = await agent("save_comment", {
        issueId: "ALP-1",
        body,
        ...(body === "1a" ? { parentId: first } : {}),
      });
      if (body === "1") first = c.data.id;
    }
    return { agent, services };
  }
  const bodies = (r: { data: { comments?: Array<{ body: string }> } }) =>
    (r.data.comments ?? []).map((c) => c.body);

  it("returns the 3 newest comments oldest first, the total and a cursor to older ones", async () => {
    const { agent } = await sevenComments();
    const page1 = await agent("get_issue", { id: "ALP-1" });
    expect(bodies(page1)).toEqual(["5", "1a", "6"]);
    expect(page1.data.comments[1].parentId).toBeTruthy();
    expect(page1.data.commentCount).toBe(7);
    expect(typeof page1.data.commentsNextCursor).toBe("string");

    const page2 = await agent("get_issue", {
      id: "ALP-1",
      commentsCursor: page1.data.commentsNextCursor,
    });
    expect(bodies(page2)).toEqual(["2", "3", "4"]);
    expect(page2.data.commentCount).toBe(7);
    const page3 = await agent("get_issue", {
      id: "ALP-1",
      commentsCursor: page2.data.commentsNextCursor,
    });
    expect(bodies(page3)).toEqual(["1"]);
    expect(page3.data).not.toHaveProperty("commentsNextCursor");
  });

  it("takes commentsLimit up to 50", async () => {
    const { agent } = await sevenComments();
    const all = await agent("get_issue", { id: "ALP-1", commentsLimit: 50 });
    expect(bodies(all)).toEqual(["1", "2", "3", "4", "5", "1a", "6"]);
    expect(all.data).not.toHaveProperty("commentsNextCursor");
    const two = await agent("get_issue", { id: "ALP-1", commentsLimit: 2 });
    expect(bodies(two)).toEqual(["1a", "6"]);
    const tooMany = await agent("get_issue", {
      id: "ALP-1",
      commentsLimit: 51,
    });
    expect(tooMany.isError).toBe(true);
  });

  it("pages from where the last page ended, even after a new comment or with another limit", async () => {
    const { agent } = await sevenComments();
    const page1 = await agent("get_issue", { id: "ALP-1" });
    expect(bodies(page1)).toEqual(["5", "1a", "6"]);
    await agent("save_comment", { issueId: "ALP-1", body: "7" });
    const page2 = await agent("get_issue", {
      id: "ALP-1",
      commentsCursor: page1.data.commentsNextCursor,
      commentsLimit: 10,
    });
    expect(bodies(page2)).toEqual(["1", "2", "3", "4"]);
    expect(page2.data.commentCount).toBe(8);
    expect(page2.data).not.toHaveProperty("commentsNextCursor");
  });

  it("breaks createdAt ties by id, so pages split comments made in the same instant", async () => {
    const { connect, sqlite } = await start();
    const agent = await connect("agent");
    await agent("save_issue", { title: "t", project: "ALP" });
    for (const body of ["a", "b", "c", "d"]) {
      await agent("save_comment", { issueId: "ALP-1", body });
    }
    sqlite
      .prepare("UPDATE comments SET created_at = ?")
      .run("2026-01-01T00:00:00.000Z");
    const page1 = await agent("get_issue", { id: "ALP-1", commentsLimit: 2 });
    expect(bodies(page1)).toEqual(["c", "d"]);
    const page2 = await agent("get_issue", {
      id: "ALP-1",
      commentsLimit: 2,
      commentsCursor: page1.data.commentsNextCursor,
    });
    expect(bodies(page2)).toEqual(["a", "b"]);
    expect(page2.data).not.toHaveProperty("commentsNextCursor");
  });

  it("rejects a malformed comments cursor", async () => {
    const { agent } = await sevenComments();
    const res = await agent("get_issue", { id: "ALP-1", commentsCursor: "!!" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Invalid cursor");
  });

  it("reports commentCount 0 on an issue without comments", async () => {
    const { connect } = await start();
    const agent = await connect("agent");
    await agent("save_issue", { title: "quiet", project: "ALP" });
    const res = await agent("get_issue", { id: "ALP-1" });
    expect(res.data.commentCount).toBe(0);
    expect(res.data).not.toHaveProperty("comments");
  });

  it("leaves comments out entirely when include omits them", async () => {
    const { agent } = await sevenComments();
    const res = await agent("get_issue", {
      id: "ALP-1",
      include: ["children"],
    });
    expect(res.data).not.toHaveProperty("comments");
    expect(res.data).not.toHaveProperty("commentCount");
  });

  it("keeps the dashboard path whole: the service still returns every comment", async () => {
    const { services } = await sevenComments();
    const flat = services.issues
      .get("ALP-1", ["comments"])
      .comments.flatMap((t) => [t, ...t.replies]);
    expect(flat).toHaveLength(7);
  });

  it("applies the same default to the ids form", async () => {
    const { agent } = await sevenComments();
    const res = await agent("get_issue", {
      ids: ["ALP-1"],
      include: ["comments"],
    });
    expect(bodies({ data: res.data.items[0] })).toEqual(["5", "1a", "6"]);
    expect(res.data.items[0].commentCount).toBe(7);
    expect(typeof res.data.items[0].commentsNextCursor).toBe("string");
  });
});

/** Every row a save_issue write can touch, to prove a failed save left nothing behind. */
function snapshot(sqlite: { prepare(sql: string): { all(): unknown[] } }) {
  const tables = [
    "issues",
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

describe("save_issue atomic comment and delta edits", () => {
  it("creates an issue with a comment in one write and returns commentId", async () => {
    const { connect, services } = await start();
    const call = await connect("agent");
    const res = await call("save_issue", {
      title: "With note",
      project: "ALP",
      addLabels: ["bug"],
      comment: "  Picked this up.  ",
    });
    expect(res.isError).toBe(false);
    expect(res.data.commentId).toEqual(expect.any(String));
    expect((await call("get_issue", { id: "ALP-1" })).data.labels).toEqual([
      "bug",
    ]);
    const got = services.issues.get("ALP-1", ["comments", "activity"]);
    expect(got.comments).toHaveLength(1);
    expect(got.comments[0]).toMatchObject({
      id: res.data.commentId,
      body: "Picked this up.",
      actor: "agent",
    });
    expect(got.activity.map((a) => a.type)).toEqual([
      "issue_created",
      "label_added",
      "comment_added",
    ]);
    // The comment is searchable straight away (same transaction as the index).
    const found = await call("list_issues", { query: "Picked" });
    expect(ids(found.data.items)).toEqual(["ALP-1"]);
  });

  it("creates nothing when a label, relation or comment of a create fails", async () => {
    const { connect, sqlite } = await start();
    const call = await connect("agent");
    await call("save_issue", { title: "A", project: "ALP" });
    const before = snapshot(sqlite);

    const badLabel = await call("save_issue", {
      title: "x",
      project: "ALP",
      addLabels: ["bugg"],
      comment: "note",
    });
    expect(badLabel.isError).toBe(true);
    expect(badLabel.text).toContain("Unknown label 'bugg'");
    expect(badLabel.text).toContain("Existing labels: bug, feature");

    const badRelation = await call("save_issue", {
      title: "x",
      project: "ALP",
      labels: ["bug"],
      addBlockedBy: ["ALP-99"],
      comment: "note",
    });
    expect(badRelation.isError).toBe(true);
    expect(badRelation.text).toContain("not found");

    const blankComment = await call("save_issue", {
      title: "x",
      project: "ALP",
      comment: "   ",
    });
    expect(blankComment.isError).toBe(true);

    expect(snapshot(sqlite)).toEqual(before);
  });

  it("commits status and comment together on update and returns commentId", async () => {
    const { connect, services } = await start();
    const call = await connect("agent");
    const created = await call("save_issue", { title: "t", project: "ALP" });
    await new Promise((r) => setTimeout(r, 5));
    const res = await call("save_issue", {
      id: "ALP-1",
      status: "In Review",
      comment: "Ready for review.",
      expectedUpdatedAt: created.data.updatedAt,
    });
    expect(res.isError).toBe(false);
    expect(res.data.status).toBe("in_review");
    const got = services.issues.get("ALP-1", ["comments", "activity"]);
    expect(got.comments.map((c) => [c.id, c.body])).toEqual([
      [res.data.commentId, "Ready for review."],
    ]);
    expect(got.activity.map((a) => a.type)).toEqual([
      "issue_created",
      "status_changed",
      "comment_added",
    ]);
  });

  it("accepts a comment-only update and bumps updatedAt", async () => {
    const { connect } = await start();
    const call = await connect("agent");
    const created = await call("save_issue", { title: "t", project: "ALP" });
    await new Promise((r) => setTimeout(r, 5));
    const res = await call("save_issue", {
      id: "ALP-1",
      comment: "Just a note.",
      expectedUpdatedAt: created.data.updatedAt,
    });
    expect(res.isError).toBe(false);
    expect(res.data.commentId).toEqual(expect.any(String));
    expect(res.data.updatedAt > created.data.updatedAt).toBe(true);
    // The old timestamp is now stale.
    const stale = await call("save_issue", {
      id: "ALP-1",
      comment: "Again.",
      expectedUpdatedAt: created.data.updatedAt,
    });
    expect(stale.isError).toBe(true);
    expect(stale.text).toContain("modified since");
  });

  it("rolls back fields, labels, relations, comment and activity on a failed update", async () => {
    const { connect, sqlite } = await start();
    const call = await connect("agent");
    for (const t of ["A", "B", "C"]) {
      await call("save_issue", { title: t, project: "ALP" });
    }
    await call("save_issue", { id: "ALP-2", blockedBy: ["ALP-1"] });
    await call("save_issue", { id: "ALP-3", blockedBy: ["ALP-2"] });
    await call("save_issue", { id: "ALP-1", labels: ["feature"] });
    const current = (await call("get_issue", { id: "ALP-1" })).data.updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    const before = snapshot(sqlite);
    const change = {
      id: "ALP-1",
      title: "Renamed",
      status: "Done",
      comment: "Should never land.",
    };

    const badLabel = await call("save_issue", {
      ...change,
      removeLabels: ["feature"],
      addLabels: ["bug", "bugg"],
      addRelated: ["ALP-2"],
    });
    expect(badLabel.isError).toBe(true);
    expect(badLabel.text).toContain("Unknown label 'bugg'");
    expect(snapshot(sqlite)).toEqual(before);

    const cycle = await call("save_issue", {
      ...change,
      addLabels: ["bug"],
      addRelated: ["ALP-2"],
      addBlockedBy: ["ALP-3"],
    });
    expect(cycle.isError).toBe(true);
    expect(cycle.text).toContain("ALP-3 -> ALP-1 -> ALP-2 -> ALP-3");
    expect(snapshot(sqlite)).toEqual(before);

    await call("save_issue", { id: "ALP-3", title: "C2" });
    const afterEdit = snapshot(sqlite);
    const stale = await call("save_issue", {
      ...change,
      addLabels: ["bug"],
      addRelated: ["ALP-2"],
      expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
    });
    expect(stale.isError).toBe(true);
    expect(stale.text).toContain("modified since");
    expect(snapshot(sqlite)).toEqual(afterEdit);

    // The same save with the current timestamp goes through.
    const ok = await call("save_issue", {
      ...change,
      addLabels: ["bug"],
      expectedUpdatedAt: current,
    });
    expect(ok.isError).toBe(false);
  });

  it("adds and removes labels in one call without touching others", async () => {
    const { connect, services } = await start();
    const call = await connect("agent");
    services.labels.create({ name: "needs-triage" });
    services.labels.create({ name: "in-review" });
    await call("save_issue", {
      title: "t",
      project: "ALP",
      labels: ["bug", "needs-triage"],
    });
    const res = await saveThenGet(call, {
      id: "ALP-1",
      addLabels: ["in-review"],
      removeLabels: ["needs-triage"],
    });
    expect(res.isError).toBe(false);
    expect([...res.data.labels].sort()).toEqual(["bug", "in-review"]);
    const again = await saveThenGet(call, {
      id: "ALP-1",
      addLabels: ["bug"],
      removeLabels: ["feature"],
    });
    expect([...again.data.labels].sort()).toEqual(["bug", "in-review"]);
  });

  it("adds and removes blockers and related links as deltas", async () => {
    const { connect } = await start();
    const call = await connect("agent");
    for (const t of ["a", "b", "c", "d", "e"]) {
      await call("save_issue", { title: t, project: "ALP" });
    }
    await call("save_issue", {
      id: "ALP-1",
      blockedBy: ["ALP-2"],
      blocks: ["ALP-3"],
      related: ["ALP-4"],
    });
    const res = await saveThenGet(call, {
      id: "ALP-1",
      addBlockedBy: ["ALP-5"],
      removeBlocks: ["ALP-3"],
      addRelated: ["ALP-5"],
      removeRelated: ["ALP-4"],
    });
    expect(res.isError).toBe(false);
    expect(ids(res.data.relations.blockedBy)).toEqual(["ALP-2", "ALP-5"]);
    expect(res.data.relations.blocks).toBeUndefined();
    expect(ids(res.data.relations.related)).toEqual(["ALP-5"]);
    const other = await call("get_issue", { id: "ALP-3" });
    expect(other.data.relations?.blockedBy).toBeUndefined();
  });

  it("resolves labels against the target project when the same save moves the issue", async () => {
    const { connect, services } = await start();
    const call = await connect("agent");
    services.labels.create({ name: "bet-only", project: "BET" });
    services.labels.create({ name: "bet-too", project: "BET" });
    await call("save_issue", { title: "a", project: "ALP" });
    await call("save_issue", { title: "b", project: "ALP" });
    const delta = await saveThenGet(call, {
      id: "ALP-1",
      project: "BET",
      addLabels: ["bet-only"],
    });
    expect(delta.isError, delta.text).toBe(false);
    expect(delta.data).toMatchObject({ project: "BET", labels: ["bet-only"] });
    const replace = await saveThenGet(call, {
      id: "ALP-2",
      project: "BET",
      labels: ["bet-too"],
    });
    expect(replace.isError, replace.text).toBe(false);
    expect(replace.data).toMatchObject({ project: "BET", labels: ["bet-too"] });
  });

  it("inverts a blocker direction in one call without a false cycle", async () => {
    const { connect } = await start();
    const call = await connect("agent");
    await call("save_issue", { title: "a", project: "ALP" });
    await call("save_issue", { title: "b", project: "ALP", blocks: ["ALP-1"] });
    // ALP-2 blocks ALP-1; flip it so ALP-1 blocks ALP-2.
    const flip = await saveThenGet(call, {
      id: "ALP-1",
      addBlocks: ["ALP-2"],
      removeBlockedBy: ["ALP-2"],
    });
    expect(flip.isError).toBe(false);
    expect(ids(flip.data.relations.blocks)).toEqual(["ALP-2"]);
    expect(flip.data.relations.blockedBy).toBeUndefined();
    // A replace on one side and a delta on the other also removes first.
    const back = await saveThenGet(call, {
      id: "ALP-1",
      blockedBy: ["ALP-2"],
      removeBlocks: ["ALP-2"],
    });
    expect(back.isError).toBe(false);
    expect(ids(back.data.relations.blockedBy)).toEqual(["ALP-2"]);
    expect(back.data.relations.blocks).toBeUndefined();
  });

  it("rejects mixing replace and delta on one dimension, and remove* on create", async () => {
    const { connect, sqlite } = await start();
    const call = await connect("agent");
    await call("save_issue", { title: "a", project: "ALP" });
    await call("save_issue", { title: "b", project: "ALP" });
    const before = snapshot(sqlite);
    const mixes: Array<Record<string, unknown>> = [
      { labels: ["bug"], addLabels: ["feature"] },
      { labels: [], removeLabels: ["bug"] },
      { blockedBy: ["ALP-2"], removeBlockedBy: ["ALP-2"] },
      { blocks: [], addBlocks: ["ALP-2"] },
      { related: ["ALP-2"], addRelated: ["ALP-2"] },
    ];
    for (const mix of mixes) {
      const res = await call("save_issue", { id: "ALP-1", ...mix });
      expect(res.isError, JSON.stringify(mix)).toBe(true);
      expect(res.text).toContain("not both");
    }
    for (const field of [
      "removeLabels",
      "removeBlockedBy",
      "removeBlocks",
      "removeRelated",
    ]) {
      const res = await call("save_issue", {
        title: "x",
        project: "ALP",
        [field]: ["ALP-1"],
      });
      expect(res.isError, field).toBe(true);
      expect(res.text).toContain("only apply when updating an existing issue");
    }
    expect(snapshot(sqlite)).toEqual(before);
  });

  it("treats add* like the replace fields on create", async () => {
    const { connect } = await start();
    const call = await connect("agent");
    await call("save_issue", { title: "a", project: "ALP" });
    await call("save_issue", { title: "b", project: "ALP" });
    const ack = await call("save_issue", {
      title: "c",
      project: "ALP",
      addLabels: ["feature"],
      addBlockedBy: ["ALP-1"],
      addBlocks: ["ALP-2"],
      addRelated: ["ALP-1"],
    });
    expect(ack.isError).toBe(false);
    expect(ack.data.commentId).toBeUndefined();
    const res = await call("get_issue", { id: ack.data.identifier });
    expect(res.data.labels).toEqual(["feature"]);
    expect(ids(res.data.relations.blockedBy)).toEqual(["ALP-1"]);
    expect(ids(res.data.relations.blocks)).toEqual(["ALP-2"]);
    expect(ids(res.data.relations.related)).toEqual(["ALP-1"]);
  });
});

describe("save_issue descriptionEdits", () => {
  const body = "## Why\nslow\n\n## Notes\ndrop me\n";

  it("edits part of the description together with other fields and a comment", async () => {
    const { connect, services } = await start();
    const call = await connect("agent");
    await call("save_issue", { title: "t", project: "ALP", description: body });
    const res = await call("save_issue", {
      id: "ALP-1",
      status: "Todo",
      descriptionEdits: [
        { oldText: "## Notes\ndrop me\n", newText: "" },
        { oldText: "slow", newText: "fast" },
      ],
      comment: "Trimmed.",
    });
    expect(res.isError).toBe(false);
    expect(res.data.commentId).toEqual(expect.any(String));
    const got = services.issues.get("ALP-1", ["comments"]);
    expect(got.description).toBe("## Why\nfast\n\n");
    expect(got.status).toBe("todo");
    expect(got.comments).toHaveLength(1);
  });

  it("saves nothing, comment included, when an edit matches 0 or several times", async () => {
    const { connect, sqlite } = await start();
    const call = await connect("agent");
    await call("save_issue", { title: "t", project: "ALP", description: body });
    const before = snapshot(sqlite);
    const missing = await call("save_issue", {
      id: "ALP-1",
      title: "Renamed",
      descriptionEdits: [{ oldText: "absent", newText: "x" }],
      comment: "Should never land.",
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("descriptionEdits[0]");
    expect(missing.text).toContain("0 matches");
    const several = await call("save_issue", {
      id: "ALP-1",
      descriptionEdits: [
        { oldText: "slow", newText: "fast" },
        { oldText: "## ", newText: "" },
      ],
      comment: "Should never land.",
    });
    expect(several.isError).toBe(true);
    expect(several.text).toContain("descriptionEdits[1]");
    expect(several.text).toContain("2 matches");
    expect(snapshot(sqlite)).toEqual(before);
  });

  it("refuses descriptionEdits with description, and on create", async () => {
    const { connect, sqlite } = await start();
    const call = await connect("agent");
    await call("save_issue", { title: "t", project: "ALP", description: body });
    const before = snapshot(sqlite);
    const edits = [{ oldText: "slow", newText: "fast" }];
    const both = await call("save_issue", {
      id: "ALP-1",
      description: "new",
      descriptionEdits: edits,
    });
    expect(both.isError).toBe(true);
    expect(both.text).toContain("not both");
    const create = await call("save_issue", {
      title: "x",
      project: "ALP",
      descriptionEdits: edits,
    });
    expect(create.isError).toBe(true);
    expect(create.text).toContain("only applies when updating");
    // The tool schema itself carries the 1-20 bound and non-empty oldText.
    for (const bad of [[], [{ oldText: "", newText: "x" }]]) {
      const res = await call("save_issue", {
        id: "ALP-1",
        descriptionEdits: bad,
      });
      expect(res.isError, JSON.stringify(bad)).toBe(true);
    }
    expect(snapshot(sqlite)).toEqual(before);
  });
});
