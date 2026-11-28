import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { issues } from "../../src/db/schema.js";
import { newId } from "../../src/ids.js";
import {
  buildIssueListQuery,
  createServices,
} from "../../src/service/index.js";
import { createTestDb } from "../helpers/test-db.js";
import { code, setupServices } from "./helpers.js";

function setup() {
  const s = setupServices();
  const { services, db, sqlite } = s;
  const p1 = services.projects.create("you", { name: "P1" });
  const p2 = services.projects.create("you", { name: "P2" });
  const create = (input: Record<string, unknown> = {}) =>
    services.issues.create("agent", { project: p1.id, title: "T", ...input });
  const ids = (input: Parameters<typeof services.issues.list>[0] = {}) =>
    services.issues.list({ limit: 250, ...input }).items.map((i) => i.title);
  return { ...s, services, db, sqlite, p1, p2, create, ids };
}

describe("list filters", () => {
  it("filters each field alone", () => {
    const { create, ids, services, p1, p2 } = setup();
    const m = services.milestones.create("you", p1.id, { name: "Alpha" });
    services.labels.create({ name: "bug" });
    const parent = create({ title: "parent" });
    create({ title: "a", status: "todo", assignee: "you", priority: 1 });
    create({ title: "b", status: "done", milestoneId: m.id });
    create({ title: "c", parentId: parent.id });
    services.issues.create("you", { project: p2.id, title: "d" });
    const e = create({ title: "e" });
    services.issues.update("agent", e.id, { labels: ["bug"] });

    expect(ids({ project: p2.name })).toEqual(["d"]);
    expect(ids({ status: ["todo", "done"] }).sort()).toEqual(["a", "b"]);
    expect(ids({ status: "todo" as never })).toEqual(["a"]);
    expect(ids({ assignee: "you" })).toEqual(["a"]);
    expect(ids({ assignee: "none" })).toHaveLength(5);
    expect(ids({ label: ["BUG"] })).toEqual(["e"]);
    expect(ids({ milestone: "Alpha", project: p1.id })).toEqual(["b"]);
    expect(ids({ milestone: m.id })).toEqual(["b"]);
    expect(ids({ parent: parent.identifier })).toEqual(["c"]);
    expect(ids({ priority: "urgent" as never })).toEqual(["a"]);
    expect(ids({ createdBy: "you" })).toEqual(["d"]);
    expect(code(() => ids({ milestone: "Nope" }))).toBe("not_found");
  });

  it('expands the "open" status alias to the four unresolved statuses', () => {
    const { create, ids } = setup();
    for (const status of [
      "backlog",
      "todo",
      "in_progress",
      "in_review",
      "done",
      "canceled",
    ]) {
      create({ title: status, status });
    }
    const open = ["backlog", "in_progress", "in_review", "todo"];
    expect(ids({ status: "open" as never }).sort()).toEqual(open);
    expect(ids({ status: ["OPEN"] as never }).sort()).toEqual(open);
    expect(ids({ status: ["Open", "done", "todo"] as never }).sort()).toEqual(
      [...open, "done"].sort(),
    );
  });

  it('rejects "open" as a real status on create and update', () => {
    const { create, services } = setup();
    expect(code(() => create({ status: "open" }))).toBe("validation_error");
    const issue = create();
    expect(
      code(() =>
        services.issues.update("agent", issue.id, { status: "open" as never }),
      ),
    ).toBe("validation_error");
  });

  it("unblockedOnly drops issues with a live, unresolved blocker", async () => {
    const { create, ids, services } = setup();
    const blocked = create({ title: "blocked", status: "todo" });
    const freed = create({ title: "freed", status: "todo" });
    const ghost = create({ title: "ghost", status: "todo" });
    create({ title: "free", status: "todo" });
    const openBlocker = create({ title: "open blocker", status: "done" });
    services.issues.update("agent", openBlocker.id, { status: "in_review" });
    const doneBlocker = create({ title: "done blocker", status: "done" });
    const deletedBlocker = create({ title: "deleted blocker" });
    services.relations.addBlocker("you", openBlocker.id, blocked.id);
    services.relations.addBlocker("you", doneBlocker.id, freed.id);
    services.relations.addBlocker("you", deletedBlocker.id, ghost.id);
    await services.trash.delete("you", "issue", deletedBlocker.id);

    expect(ids({ unblockedOnly: true, status: ["todo"] }).sort()).toEqual([
      "free",
      "freed",
      "ghost",
    ]);
    expect(
      ids({ unblockedOnly: true, status: "open" as never }).sort(),
    ).toEqual(["free", "freed", "ghost", "open blocker"]);
    expect(ids({ status: ["todo"] })).toHaveLength(4);
  });

  it("matches milestone names case-insensitively", () => {
    const { create, ids, services, p1 } = setup();
    const m = services.milestones.create("you", p1.id, { name: "Alpha" });
    create({ title: "in", milestoneId: m.id });
    create({ title: "out" });
    expect(ids({ milestone: "alpha" })).toEqual(["in"]);
    expect(ids({ milestone: "ALPHA", project: p1.id })).toEqual(["in"]);
    // Exact names still match when SQLite's ASCII-only lower() can't fold them.
    const e = services.milestones.create("you", p1.id, { name: "Été" });
    create({ title: "summer", milestoneId: e.id });
    expect(ids({ milestone: "Été" })).toEqual(["summer"]);
  });

  it("ANDs filters, ORs statuses, ANDs labels", () => {
    const { create, ids, services } = setup();
    services.labels.create({ name: "x" });
    services.labels.create({ name: "y" });
    const a = create({ title: "a", status: "todo" });
    const b = create({ title: "b", status: "todo" });
    create({ title: "c", status: "done" });
    services.issues.update("agent", a.id, { labels: ["x", "y"] });
    services.issues.update("agent", b.id, { labels: ["x"] });
    expect(ids({ label: ["x", "y"] })).toEqual(["a"]);
    expect(ids({ label: ["x"], status: ["todo", "done"] }).sort()).toEqual([
      "a",
      "b",
    ]);
    expect(ids({ label: ["x"], status: ["done"] })).toEqual([]);
  });

  it("hides deleted unless asked and filters updatedAfter", async () => {
    const { create, ids, db } = setup();
    const a = create({ title: "a" });
    create({ title: "b" });
    db.update(issues)
      .set({ deletedAt: "2026-01-01T00:00:00.000Z" })
      .where(eqId(a.id))
      .run();
    expect(ids()).toEqual(["b"]);
    expect(ids({ includeDeleted: true }).sort()).toEqual(["a", "b"]);
    expect(ids({ updatedAfter: "2999-01-01T00:00:00.000Z" })).toEqual([]);
    expect(ids({ updatedAfter: "2000-01-01T00:00:00.000Z" })).toEqual(["b"]);
  });
});

import { eq } from "drizzle-orm";

const eqId = (id: string) => eq(issues.id, id);

describe("pagination", () => {
  const ROWS = 600;
  // Seeded once and shared: the paging tests only read. 600 `create` calls per
  // test blocked the vitest worker past its fixed 60 s RPC timeout under load (TRC-186).
  let sqlite: import("better-sqlite3").Database;
  let services: ReturnType<typeof createServices>;
  const all = new Set<string>();

  beforeAll(() => {
    // Own database: setupServices() closes its database after every test.
    const t = createTestDb();
    sqlite = t.sqlite;
    services = createServices({ db: t.db, defaultIssueKey: "MAT" });
    const project = services.projects.create("you", { name: "Bulk" });
    const base = Date.parse("2026-01-01T00:00:00.000Z");
    const insert = sqlite.prepare(
      `INSERT INTO issues (id, project_id, key, number, identifier, title, priority, sort_order, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'agent', ?, ?)`,
    );
    sqlite.transaction(() => {
      for (let i = 0; i < ROWS; i++) {
        const id = newId();
        all.add(id);
        const number = i + 1;
        insert.run(
          id,
          project.id,
          project.key,
          number,
          `${project.key}-${number}`,
          // 150 distinct titles, each shared by 4 rows.
          `T${(i * 7) % 150}`,
          // Few distinct values -> heavy ties exercise the id tiebreaker.
          i % 5,
          i % 7,
          // Timestamps in 3-row ties, with updatedAt ordered differently.
          new Date(base + Math.floor(i / 3) * 1000).toISOString(),
          new Date(
            base + Math.floor(((i * 11) % ROWS) / 3) * 1000,
          ).toISOString(),
        );
      }
    })();
  });
  afterAll(() => {
    sqlite.close();
  });

  for (const orderBy of [
    "updatedAt",
    "createdAt",
    "priority",
    "sortOrder",
    "title",
  ] as const) {
    for (const order of ["asc", "desc"] as const) {
      it(`pages 600 rows without gaps or repeats (${orderBy} ${order})`, () => {
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const page = services.issues.list({
            orderBy,
            order,
            limit: 97,
            cursor,
          });
          seen.push(...page.items.map((i) => i.id));
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        expect(seen).toHaveLength(ROWS);
        expect(new Set(seen)).toEqual(all);
      });
    }
  }

  it("clamps limit and rejects foreign cursors", () => {
    const { services, create } = setup();
    create();
    const page = services.issues.list({ orderBy: "priority" });
    expect(page.nextCursor).toBeNull();
    for (let i = 0; i < 3; i++) create();
    const first = services.issues.list({ limit: 2, orderBy: "priority" });
    expect(
      code(() =>
        services.issues.list({
          cursor: first.nextCursor ?? "",
          orderBy: "createdAt",
        }),
      ),
    ).toBe("validation_error");
    expect(code(() => services.issues.list({ cursor: "!!" }))).toBe(
      "validation_error",
    );
    expect(code(() => services.issues.list({ limit: 0 }))).toBe(
      "validation_error",
    );
  });
});

describe("query plans", () => {
  const plan = (
    sqlite: import("better-sqlite3").Database,
    input: Parameters<typeof buildIssueListQuery>[1],
    db: Parameters<typeof buildIssueListQuery>[0],
  ) => {
    const { sql, params } = buildIssueListQuery(db, input).query.toSQL();
    return (
      sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as {
        detail: string;
      }[]
    )
      .map((r) => r.detail)
      .join("\n");
  };
  it("uses indexes for the common filters", () => {
    const { sqlite, db, p1, services } = setup();
    services.milestones.create("you", p1.id, { name: "M" });
    expect(plan(sqlite, { project: p1.id, status: ["todo"] }, db)).toContain(
      "issues_project_status",
    );
    expect(plan(sqlite, { assignee: "you", status: ["todo"] }, db)).toContain(
      "issues_assignee",
    );
    expect(
      plan(sqlite, { updatedAfter: "2026-01-01T00:00:00.000Z" }, db),
    ).toContain("issues_updated");
    expect(
      plan(sqlite, { parent: undefined, project: p1.id }, db),
    ).not.toContain("SCAN issues\n");
  });
});

describe("listGroups", () => {
  it("returns one page per status in workflow order, each equal to a filtered list", () => {
    const { create, services } = setup();
    create({ title: "a", status: "todo" });
    create({ title: "b", status: "todo" });
    create({ title: "c", status: "done" });
    const { groups } = services.issues.listGroups({ limit: 10 });
    expect(groups.map((g) => g.status)).toEqual([
      "backlog",
      "todo",
      "in_progress",
      "in_review",
      "done",
      "canceled",
    ]);
    for (const g of groups) {
      expect(g.items.map((i) => i.id)).toEqual(
        services.issues
          .list({ status: [g.status], limit: 10 })
          .items.map((i) => i.id),
      );
    }
  });

  it("narrows by status, applies filters, and continues one group by its own cursor", () => {
    const { create, services } = setup();
    for (let i = 0; i < 5; i++)
      create({ title: `t${i}`, status: "todo", assignee: "you" });
    for (let i = 0; i < 3; i++)
      create({ title: `b${i}`, status: "backlog", assignee: "you" });
    create({ title: "other", status: "todo" });
    const first = services.issues.listGroups({
      status: ["todo", "backlog"],
      assignee: "you",
      limit: 2,
    });
    expect(first.groups.map((g) => g.status)).toEqual(["backlog", "todo"]);
    const todo = first.groups.find((g) => g.status === "todo")!;
    expect(todo.nextCursor).not.toBeNull();
    const more = services.issues.listGroups({
      status: ["todo"],
      assignee: "you",
      limit: 10,
      cursors: { todo: todo.nextCursor! },
    });
    expect(more.groups).toHaveLength(1);
    expect(more.groups[0]!.items).toHaveLength(3);
    expect(more.groups[0]!.nextCursor).toBeNull();
  });

  it("syncToken is the newest change, deleted issues included, and the epoch when empty", async () => {
    const { create, services } = setup();
    expect(services.issues.listGroups().syncToken).toBe(
      "1970-01-01T00:00:00.000Z",
    );
    const a = create({ title: "a" });
    expect(services.issues.listGroups({ status: ["done"] }).syncToken).toBe(
      a.updatedAt,
    );
    await new Promise((r) => setTimeout(r, 5));
    const b = create({ title: "b" });
    await new Promise((r) => setTimeout(r, 5));
    await services.trash.delete("you", "issue", b.id);
    // The delete itself bumps updatedAt, so the token moves past `b`'s creation (TRC-90).
    const token = services.issues.listGroups().syncToken;
    expect(token > b.updatedAt).toBe(true);
    expect(services.issues.latestChange(b.updatedAt)).toBe(token);
    expect(services.issues.latestChange(token)).toBeNull();
    expect(services.issues.latestChange(a.updatedAt)).toBe(token);
  });
});
