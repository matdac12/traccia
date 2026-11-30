import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { comments } from "../src/db/schema.js";
import { pageIssueComments } from "../src/service/comments.js";
import { createServices } from "../src/service/index.js";
import { createTestDb } from "./helpers/test-db.js";

// get_issue reads one page of comments and their count in SQL instead of
// loading every comment of the issue (TRC-213). The page must match what the
// old in-memory paging returned: live comments, replies of a hidden parent
// hidden, newest first counted back, returned oldest first.

function setup() {
  const { db } = createTestDb();
  const services = createServices({ db, defaultIssueKey: "TRC" });
  services.projects.create("you", { name: "Alpha", key: "ALP" });
  const issue = services.issues.create("agent", { project: "ALP", title: "A" });
  const other = services.issues.create("agent", { project: "ALP", title: "B" });
  const add = (body: string, parentId?: string, on = issue.identifier) =>
    services.comments.create("agent", on, { body, parentId });
  return { db, issue, other, add };
}

const bodies = (page: { comments: Array<{ body: string }> }) =>
  page.comments.map((c) => c.body);

describe("pageIssueComments", () => {
  it("returns the newest comments oldest first, the total and whether older ones exist", () => {
    const { db, issue, add } = setup();
    for (const b of ["c1", "c2", "c3", "c4", "c5"]) add(b);
    const page = pageIssueComments(db, issue.id, { limit: 3 });
    expect(bodies(page)).toEqual(["c3", "c4", "c5"]);
    expect(page.total).toBe(5);
    expect(page.more).toBe(true);
    const all = pageIssueComments(db, issue.id, { limit: 5 });
    expect(all.more).toBe(false);
  });

  it("pages strictly before a given comment", () => {
    const { db, issue, add } = setup();
    const made = ["c1", "c2", "c3", "c4", "c5"].map((b) => add(b));
    const c3 = made[2] as (typeof made)[number];
    const page = pageIssueComments(db, issue.id, {
      limit: 3,
      before: { createdAt: c3.createdAt, id: c3.id },
    });
    expect(bodies(page)).toEqual(["c1", "c2"]);
    expect(page.more).toBe(false);
    expect(page.total).toBe(5);
  });

  it("counts and pages replies with their threads, never other issues' comments", () => {
    const { db, issue, other, add } = setup();
    const top = add("top");
    add("reply", top.id);
    add("elsewhere", undefined, other.identifier);
    const page = pageIssueComments(db, issue.id, { limit: 10 });
    expect(bodies(page)).toEqual(["top", "reply"]);
    expect(page.comments[1]?.parentId).toBe(top.id);
    expect(page.total).toBe(2);
  });

  it("hides deleted comments and the replies of a deleted parent", () => {
    const { db, issue, add } = setup();
    const gone = add("gone");
    add("orphan", gone.id);
    add("kept");
    const deleted = add("deleted");
    for (const id of [gone.id, deleted.id]) {
      db.update(comments)
        .set({ deletedAt: "2026-01-01T00:00:00.000Z" })
        .where(eq(comments.id, id))
        .run();
    }
    const page = pageIssueComments(db, issue.id, { limit: 10 });
    expect(bodies(page)).toEqual(["kept"]);
    expect(page.total).toBe(1);
  });
});
