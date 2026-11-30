import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServices } from "../src/service/index.js";
import { LocalDiskStorage } from "../src/storage/index.js";
import { call, startMcp } from "./helpers/mcp-client.js";

let app: Awaited<ReturnType<typeof startMcp>>;
afterEach(async () => app.close());

async function setup(env: Record<string, string> = {}) {
  app = await startMcp(env);
  return { agent: await app.connect("agent"), you: await app.connect("you") };
}

describe("project tools", () => {
  it("creates with the default key, lists with issue counts and gets with milestones", async () => {
    const { agent } = await setup();
    const created = await call(agent, "save_project", {
      name: "Alpha",
      description: "# Alpha",
    });
    expect(created.data).toMatchObject({ key: "MAT" });
    expect(
      (await call(agent, "get_project", { project: created.data.id })).data,
    ).toMatchObject({ key: "MAT", name: "Alpha", status: "active" });

    const project = app.services.projects.get("Alpha");
    const ms = app.services.milestones.create("agent", project.id, {
      name: "M1",
      description: "Rules: one PR per issue.",
    });
    app.services.issues.create("agent", {
      project: "Alpha",
      title: "a",
      status: "done",
      milestoneId: ms.id,
    });
    app.services.issues.create("agent", {
      project: "Alpha",
      title: "b",
      milestoneId: ms.id,
    });
    app.services.issues.create("agent", {
      project: "Alpha",
      title: "c",
      status: "canceled",
      milestoneId: ms.id,
    });

    const list = await call(agent, "list_projects", { query: "alp" });
    expect(list.data.items).toHaveLength(1);
    expect(list.data.items[0].issueCounts).toEqual({
      backlog: 1,
      todo: 0,
      in_progress: 0,
      in_review: 0,
      done: 1,
      canceled: 1,
    });
    expect(list.data.nextCursor).toBeUndefined();

    const got = await call(agent, "get_project", { project: "Alpha" });
    expect(got.data.description).toBe("# Alpha");
    expect(got.data.milestones).toEqual([
      expect.objectContaining({
        name: "M1",
        description: "Rules: one PR per issue.",
        progress: { done: 1, total: 2 },
      }),
    ]);
    const bare = await call(agent, "get_project", {
      project: "Alpha",
      includeMilestones: false,
    });
    expect(bare.data.milestones).toBeUndefined();
  });

  it("updates by id, and refuses to change the key", async () => {
    const { agent } = await setup();
    const { data } = await call(agent, "save_project", {
      name: "Alpha",
      key: "ALP",
    });
    const upd = await call(agent, "save_project", {
      id: data.id,
      status: "paused",
    });
    expect(upd.data).toMatchObject({ id: data.id, key: "ALP" });
    expect(
      (await call(agent, "get_project", { project: data.id })).data.status,
    ).toBe("paused");
    const bad = await call(agent, "save_project", { id: data.id, key: "ZZZ" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("cannot be changed");
    expect((await call(agent, "save_project", {})).isError).toBe(true);
  });

  it("refuses to create a second live project with an explicit existing key", async () => {
    const { agent } = await setup();
    await call(agent, "save_project", { name: "Beta", key: "BET" });
    const dup = await call(agent, "save_project", {
      name: "Beta two",
      key: "BET",
    });
    expect(dup.isError).toBe(true);
    expect(dup.text).toContain(
      "Project with key 'BET' already exists ('Beta'). Pass id: 'BET' to update it.",
    );
    expect(app.services.projects.list().map((p) => p.name)).toEqual(["Beta"]);

    // Omitting the key still shares the default key, as before.
    await call(agent, "save_project", { name: "Alpha" });
    const shared = await call(agent, "save_project", { name: "Gamma" });
    expect(shared.isError).toBe(false);
    expect(shared.data.key).toBe("MAT");
    // Several projects share that key, so the hint names an id instead.
    const ambiguous = await call(agent, "save_project", {
      name: "Delta",
      key: "MAT",
    });
    expect(ambiguous.isError).toBe(true);
    const hinted = ambiguous.text.match(/Pass id: '([^']+)'/)?.[1];
    expect(hinted).not.toBe("MAT");
    expect(app.services.projects.get(hinted!).key).toBe("MAT");

    // A deleted project no longer holds its key.
    await call(agent, "delete", { type: "project", id: "BET" });
    const reused = await call(agent, "save_project", {
      name: "Beta again",
      key: "BET",
    });
    expect(reused.isError).toBe(false);

    // A project named like the key would win that reference: hint the id.
    await call(agent, "save_project", { name: "BET" });
    const shadowed = await call(agent, "save_project", {
      name: "Beta three",
      key: "BET",
    });
    const shadowHint = shadowed.text.match(/Pass id: '([^']+)'/)?.[1];
    expect(app.services.projects.get(shadowHint!).name).toBe("Beta again");
  });

  it("lists known projects when a reference is unknown", async () => {
    const { agent } = await setup();
    await call(agent, "save_project", { name: "Alpha", key: "ALP" });
    const res = await call(agent, "get_project", { project: "Nope" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Known projects: Alpha (ALP)");
  });

  it("paginates with nextCursor", async () => {
    const { agent } = await setup();
    for (const name of ["A", "B", "C"])
      await call(agent, "save_project", { name });
    const p1 = await call(agent, "list_projects", { limit: 2 });
    expect(p1.data.items.map((i: any) => i.name)).toEqual(["A", "B"]);
    const p2 = await call(agent, "list_projects", {
      limit: 2,
      cursor: p1.data.nextCursor,
    });
    expect(p2.data.items.map((i: any) => i.name)).toEqual(["C"]);
    expect(p2.data.nextCursor).toBeUndefined();
    expect((await call(agent, "list_projects", { cursor: "!!" })).isError).toBe(
      true,
    );
  });

  it("soft-deletes, restores, and blocks agent purge without changing data", async () => {
    const { agent, you } = await setup();
    await call(agent, "save_project", { name: "Alpha" });
    const del = await call(agent, "delete", { type: "project", id: "Alpha" });
    expect(del.data).toMatchObject({ type: "project" });
    expect((await call(agent, "list_projects")).data.items).toEqual([]);
    const withDeleted = await call(agent, "list_projects", {
      includeDeleted: true,
    });
    expect(withDeleted.data.items[0].deleted).toBe(true);

    const denied = await call(agent, "delete", {
      type: "project",
      id: "Alpha",
      purge: true,
    });
    expect(denied.isError).toBe(true);
    expect(denied.text).toMatch(/Agents cannot purge by default/);
    expect(
      app.services.projects.get("Alpha", { includeDeleted: true }).deletedAt,
    ).not.toBeNull();

    const restored = await call(agent, "restore", {
      type: "project",
      id: del.data.id,
    });
    expect(restored.data).toMatchObject({ type: "project" });
    expect((await call(agent, "list_projects")).data.items).toHaveLength(1);

    await call(you, "delete", { type: "project", id: "Alpha" });
    const purged = await call(you, "delete", {
      type: "project",
      id: "Alpha",
      purge: true,
    });
    expect(purged.isError).toBe(false);
    expect(app.services.projects.list({ includeDeleted: true })).toEqual([]);
  });
});

describe("get_project briefing", () => {
  let dataDir: string | undefined;
  afterEach(async () => {
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  async function briefingSetup() {
    dataDir = await mkdtemp(path.join(tmpdir(), "mcp-briefing-"));
    const { agent } = await setup({ DATA_DIR: dataDir });
    // Wired like the MCP tools, with file storage (app.services has none).
    const s = createServices({
      db: app.db,
      defaultIssueKey: app.config.defaultIssueKey,
      allowAgentPurge: app.config.allowAgentPurge,
      storage: new LocalDiskStorage(
        path.join(app.config.dataDir, "attachments"),
      ),
    });
    const project = s.projects.create("you", { name: "Alpha" });
    const other = s.projects.create("you", { name: "Beta", key: "BET" });
    s.milestones.create("agent", project.id, { name: "M1" });
    const memory = (title: string, extra: Record<string, unknown> = {}) =>
      s.memories.save("agent", { project: project.id, title, ...extra });
    const document = (filename: string, description?: string, ref = "Alpha") =>
      s.documents.create("agent", ref, {
        filename,
        mimeType: "text/markdown",
        description,
        content: Buffer.from(`# ${filename}`),
      });
    return { agent, s, project, other, memory, document };
  }

  it("returns milestones, active memories and documents by default as index items", async () => {
    const { agent, s, other, memory, document } = await briefingSetup();
    const kept = memory("Deploy notes", { tags: ["ops"], body: "long body" });
    const old = memory("Old rule");
    memory("New rule");
    s.memories.save("agent", { id: old.id, supersededBy: kept.id });
    const trashed = memory("Trashed");
    s.memories.delete("agent", trashed.id);
    // A replacement that is itself deleted no longer hides the old memory.
    const revived = memory("Revived");
    const gone = memory("Gone replacement");
    s.memories.save("agent", { id: revived.id, supersededBy: gone.id });
    s.memories.delete("agent", gone.id);
    s.memories.save("agent", { project: other.id, title: "Other project" });
    const spec = await document("spec.md", "The spec");
    const deletedDoc = await document("old.md");
    s.documents.delete("agent", deletedDoc.id);
    await document("elsewhere.md", undefined, "Beta");

    const got = await call(agent, "get_project", { project: "Alpha" });
    expect(got.isError).toBe(false);
    expect(got.data.milestones).toEqual([
      expect.objectContaining({ name: "M1" }),
    ]);
    expect(
      got.data.memories.map((m: { title: string }) => m.title).sort(),
    ).toEqual(["Deploy notes", "New rule", "Revived"]);
    const deploy = got.data.memories.find(
      (m: { id: string }) => m.id === kept.id,
    );
    expect(deploy).toEqual({
      id: kept.id,
      title: "Deploy notes",
      tags: ["ops"],
      updatedAt: expect.any(String),
    });
    expect(got.data.documents).toEqual([
      {
        id: spec.id,
        filename: "spec.md",
        mimeType: "text/markdown",
        sizeBytes: spec.sizeBytes,
        description: "The spec",
        updatedAt: spec.updatedAt,
      },
    ]);
  });

  it("include picks sections and wins over includeMilestones", async () => {
    const { agent, memory, document } = await briefingSetup();
    memory("A memory");
    await document("a.md");

    const onlyMilestones = await call(agent, "get_project", {
      project: "Alpha",
      include: ["milestones"],
    });
    expect(onlyMilestones.data.milestones).toHaveLength(1);
    expect(onlyMilestones.data.memories).toBeUndefined();
    expect(onlyMilestones.data.documents).toBeUndefined();

    const onlyMemories = await call(agent, "get_project", {
      project: "Alpha",
      include: ["memories"],
      includeMilestones: true,
    });
    expect(onlyMemories.data.milestones).toBeUndefined();
    expect(onlyMemories.data.memories).toHaveLength(1);
    expect(onlyMemories.data.documents).toBeUndefined();

    const none = await call(agent, "get_project", {
      project: "Alpha",
      include: [],
    });
    expect(none.data.milestones).toBeUndefined();
    expect(none.data.memories).toBeUndefined();
    expect(none.data.documents).toBeUndefined();
  });

  it("includeMilestones false without include drops only milestones", async () => {
    const { agent, memory, document } = await briefingSetup();
    memory("A memory");
    await document("a.md");
    const got = await call(agent, "get_project", {
      project: "Alpha",
      includeMilestones: false,
    });
    expect(got.data.milestones).toBeUndefined();
    expect(got.data.memories).toHaveLength(1);
    expect(got.data.documents).toHaveLength(1);
  });

  it("omits memories and documents when the project has none", async () => {
    const { agent } = await briefingSetup();
    const got = await call(agent, "get_project", { project: "Alpha" });
    expect(got.isError).toBe(false);
    expect(got.data.milestones).toHaveLength(1);
    expect("memories" in got.data).toBe(false);
    expect("documents" in got.data).toBe(false);
  });

  it("caps each list at the 50 most recently updated items", async () => {
    const { agent, s, memory, document } = await briefingSetup();
    const made = [];
    const docs = [];
    // One second apart, so "most recently updated" has a single answer.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const start = Date.parse("2026-01-01T00:00:00Z");
      for (let i = 0; i < 55; i++) {
        vi.setSystemTime(start + i * 1000);
        made.push(memory(`Memory ${i}`));
        docs.push(await document(`doc-${i}.md`));
      }
      // Touching the oldest memory moves it to the front.
      vi.setSystemTime(start + 55 * 1000);
      s.memories.save("agent", { id: made[0]?.id ?? "", body: "touched" });
    } finally {
      vi.useRealTimers();
    }
    const got = await call(agent, "get_project", { project: "Alpha" });
    const ids = (items: { id: string }[]) => items.map((i) => i.id);
    expect(ids(got.data.memories)).toEqual(
      [made[0], ...made.slice(6).reverse()].map((m) => m?.id),
    );
    expect(ids(got.data.documents)).toEqual(
      docs
        .slice(5)
        .reverse()
        .map((d) => d.id),
    );
  });

  it("keeps a typical briefing compact", async () => {
    const { agent, s, project, memory, document } = await briefingSetup();
    // A typical project: a few milestones with rules, ~15 memories, ~8 documents.
    for (let i = 2; i <= 4; i++) {
      s.milestones.create("agent", project.id, {
        name: `M${i}`,
        description: "Rules: one PR per issue; run the checks before review.",
      });
    }
    for (let i = 0; i < 15; i++) {
      memory(`How we handle topic number ${i}`, {
        tags: ["process", "deploy"],
        body: "A long memory body that must not appear in the briefing. ".repeat(
          20,
        ),
      });
    }
    for (let i = 0; i < 8; i++) {
      await document(`design-note-${i}.md`, "A short description of the doc");
    }
    const got = await call(agent, "get_project", { project: "Alpha" });
    expect(got.text).not.toContain("must not appear");
    const size = Buffer.byteLength(got.text);
    // Measured at 4581 bytes (about 1.1k tokens); the budget allows ~20% drift.
    expect(size).toBeLessThan(5500);
  });

  it("gives rules only for milestones with open issues or none yet", async () => {
    const { agent, s, project } = await briefingSetup();
    const issue = (milestoneId: string, status: string) =>
      s.issues.create("agent", {
        project: project.id,
        title: status,
        status,
        milestoneId,
      });
    const rules = (name: string) =>
      s.milestones.create("agent", project.id, {
        name,
        description: `${name} rules`,
        targetDate: "2026-12-31",
      });
    // A finished milestone is history: no rules and no target date.
    const finished = rules("Finished");
    issue(finished.id, "done");
    issue(finished.id, "canceled");
    const open = rules("Open");
    issue(open.id, "done");
    issue(open.id, "in_progress");
    rules("Empty");
    // Canceled issues do not count: all canceled is like no issues yet.
    const canceled = rules("Canceled");
    issue(canceled.id, "canceled");

    const got = await call(agent, "get_project", { project: "Alpha" });
    const byName = Object.fromEntries(
      got.data.milestones.map((m: { name: string }) => [m.name, m]),
    );
    expect(byName.Finished).toEqual({
      id: finished.id,
      project: "Alpha",
      name: "Finished",
      progress: { done: 1, total: 1 },
    });
    expect(byName.Open.description).toBe("Open rules");
    expect(byName.Open.targetDate).toBe("2026-12-31");
    expect(byName.Empty.description).toBe("Empty rules");
    expect(byName.Canceled.description).toBe("Canceled rules");

    // list_milestones still returns every milestone's rules.
    const listed = await call(agent, "list_milestones", { project: "Alpha" });
    expect(
      listed.data.items.find((m: { name: string }) => m.name === "Finished")
        .description,
    ).toBe("Finished rules");
  });

  it("keeps a briefing with many finished milestones compact", async () => {
    const { agent, s, project } = await briefingSetup();
    // Production-like: 15 finished milestones with long rules, 2 open ones.
    const longRules =
      "Rules: one PR per issue; run the checks before review. ".repeat(20);
    for (let i = 0; i < 17; i++) {
      const m = s.milestones.create("agent", project.id, {
        name: `P${i}`,
        description: longRules,
      });
      s.issues.create("agent", {
        project: project.id,
        title: `Work ${i}`,
        status: i < 15 ? "done" : "todo",
        milestoneId: m.id,
      });
    }
    const got = await call(agent, "get_project", { project: "Alpha" });
    const size = Buffer.byteLength(got.text);
    // Measured at 4268 bytes (21023 with every milestone's rules); the
    // budget allows ~20% drift.
    expect(size).toBeLessThan(5100);
  });
});

describe("milestone tools", () => {
  it("creates, updates, lists with progress and paginates", async () => {
    const { agent } = await setup();
    await call(agent, "save_project", { name: "Alpha" });
    await call(agent, "save_project", { name: "Beta", key: "BET" });
    const m = await call(agent, "save_milestone", {
      project: "Alpha",
      name: "M1",
      targetDate: "2026-12-01",
    });
    const alphaM = async () =>
      (await call(agent, "list_milestones", { project: "Alpha" })).data
        .items[0];
    expect(await alphaM()).toMatchObject({
      id: m.data.id,
      project: "Alpha",
      name: "M1",
      targetDate: "2026-12-01",
      progress: { done: 0, total: 0 },
    });
    await call(agent, "save_milestone", { project: "Beta", name: "M2" });
    await call(agent, "save_milestone", { project: "Beta", name: "M3" });

    const upd = await call(agent, "save_milestone", {
      id: m.data.id,
      targetDate: null,
      name: "M1b",
    });
    expect(upd.data.id).toBe(m.data.id);
    expect((await alphaM()).name).toBe("M1b");
    expect((await alphaM()).targetDate).toBeUndefined();

    await call(agent, "save_milestone", {
      id: m.data.id,
      description: "Rules: one PR per issue.",
    });
    const alpha = await call(agent, "list_milestones", { project: "Alpha" });
    expect(alpha.data.items[0].description).toBe("Rules: one PR per issue.");

    const one = await call(agent, "list_milestones", { project: "Beta" });
    expect(one.data.items.map((i: any) => i.name)).toEqual(["M2", "M3"]);
    const all1 = await call(agent, "list_milestones", { limit: 2 });
    expect(all1.data.items).toHaveLength(2);
    const all2 = await call(agent, "list_milestones", {
      limit: 2,
      cursor: all1.data.nextCursor,
    });
    expect(all2.data.items).toHaveLength(1);
    expect(all2.data.nextCursor).toBeUndefined();
  });

  it("returns actionable errors", async () => {
    const { agent } = await setup();
    await call(agent, "save_project", { name: "Alpha" });
    const unknown = await call(agent, "save_milestone", {
      project: "Nope",
      name: "x",
    });
    expect(unknown.text).toContain("Known projects: Alpha (MAT)");
    expect((await call(agent, "save_milestone", { name: "x" })).isError).toBe(
      true,
    );
    const m = await call(agent, "save_milestone", {
      project: "Alpha",
      name: "M",
    });
    const moved = await call(agent, "save_milestone", {
      id: m.data.id,
      project: "Alpha",
    });
    expect(moved.isError).toBe(true);
  });

  it("deletes keeping issues, restores, and blocks agent purge", async () => {
    const { agent, you } = await setup();
    await call(agent, "save_project", { name: "Alpha" });
    const m = await call(agent, "save_milestone", {
      project: "Alpha",
      name: "M",
    });
    const issue = app.services.issues.create("agent", {
      project: "Alpha",
      title: "t",
      milestoneId: m.data.id,
    });
    const del = await call(agent, "delete", {
      type: "milestone",
      id: m.data.id,
    });
    expect(del.isError).toBe(false);
    expect(app.services.issues.get(issue.id).milestoneId).toBeNull();
    expect((await call(agent, "list_milestones")).data.items).toEqual([]);

    const denied = await call(agent, "delete", {
      type: "milestone",
      id: m.data.id,
      purge: true,
    });
    expect(denied.isError).toBe(true);
    expect(denied.text).toMatch(/Agents cannot purge/);
    expect(
      (await call(agent, "list_milestones", { includeDeleted: true })).data
        .items,
    ).toHaveLength(1);

    const back = await call(agent, "restore", {
      type: "milestone",
      id: m.data.id,
    });
    expect(back.isError).toBe(false);
    await call(you, "delete", { type: "milestone", id: m.data.id });
    expect(
      (
        await call(you, "delete", {
          type: "milestone",
          id: m.data.id,
          purge: true,
        })
      ).isError,
    ).toBe(false);
  });
});

describe("label tools", () => {
  it("creates global and project labels, lists them, updates, and paginates", async () => {
    const { agent } = await setup();
    await call(agent, "save_project", { name: "Alpha" });
    await call(agent, "save_project", { name: "Beta", key: "BET" });
    const g = await call(agent, "save_issue_label", {
      name: "bug",
      color: "#ff0000",
    });
    expect(g.data).toMatchObject({ name: "bug", color: "#ff0000" });
    expect(g.data.project).toBeUndefined();
    await call(agent, "save_issue_label", {
      name: "alpha-only",
      project: "Alpha",
    });
    await call(agent, "save_issue_label", {
      name: "beta-only",
      project: "Beta",
    });

    const globalOnly = await call(agent, "list_issue_labels");
    expect(globalOnly.data.items.map((i: any) => i.name)).toEqual(["bug"]);
    const alpha = await call(agent, "list_issue_labels", { project: "Alpha" });
    expect(alpha.data.items.map((i: any) => i.name)).toEqual([
      "alpha-only",
      "bug",
    ]);
    expect(alpha.data.items[0].project).toBe("Alpha");

    const p1 = await call(agent, "list_issue_labels", {
      project: "Alpha",
      limit: 1,
    });
    const p2 = await call(agent, "list_issue_labels", {
      project: "Alpha",
      limit: 1,
      cursor: p1.data.nextCursor,
    });
    expect([p1.data.items[0].name, p2.data.items[0].name]).toEqual([
      "alpha-only",
      "bug",
    ]);
    expect(p2.data.nextCursor).toBeUndefined();

    const upd = await call(agent, "save_issue_label", {
      id: g.data.id,
      name: "defect",
    });
    expect(upd.data.name).toBe("defect");
  });

  it("returns actionable errors and has no delete tool", async () => {
    const { agent } = await setup();
    await call(agent, "save_issue_label", { name: "bug" });
    const dup = await call(agent, "save_issue_label", { name: "BUG" });
    expect(dup.isError).toBe(true);
    expect(dup.text).toContain("already exists");
    expect(
      (await call(agent, "save_issue_label", { name: "x", project: "Nope" }))
        .text,
    ).toContain("Known projects");
    expect(
      (await call(agent, "save_issue_label", { name: "x", color: "red" }))
        .isError,
    ).toBe(true);
    const names = (await agent.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("delete_issue_label");
    expect(names).toEqual(
      expect.arrayContaining(["restore", "list_projects", "save_milestone"]),
    );
  });
});

describe("restore tool", () => {
  it("restores an issue and a comment by identifier and id, and errors clearly", async () => {
    const { agent } = await setup();
    await call(agent, "save_project", { name: "Alpha" });
    const issue = app.services.issues.create("agent", {
      project: "Alpha",
      title: "t",
    });
    await app.services.trash.delete("agent", "issue", issue.id);
    const res = await call(agent, "restore", {
      type: "issue",
      id: issue.identifier,
    });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ type: "issue" });
    expect(app.services.issues.get(issue.id).deletedAt).toBeNull();

    const missing = await call(agent, "restore", {
      type: "issue",
      id: "MAT-999",
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("not found");
  });
});
