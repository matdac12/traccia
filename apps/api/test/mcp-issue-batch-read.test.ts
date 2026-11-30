import type { IssueInclude } from "@traccia/shared";
import { describe, expect, it } from "vitest";
import { findIssues } from "../src/service/issues.js";
import { createServices } from "../src/service/index.js";
import { createTestDb } from "./helpers/test-db.js";

// get_issue with ids reads its issues in a few batched queries instead of a
// handful per issue (TRC-213). The batch must answer exactly what one `get`
// per issue answers.

function setup() {
  const { db } = createTestDb();
  const services = createServices({ db, defaultIssueKey: "TRC" });
  services.projects.create("you", { name: "Alpha", key: "ALP" });
  const make = (title: string, extra: Record<string, unknown> = {}) =>
    services.issues.create("agent", { project: "ALP", title, ...extra });
  return { db, services, make };
}

describe("findIssues", () => {
  it("maps identifiers and ids, any case, to live issues and skips the rest", async () => {
    const { db, services, make } = setup();
    const a = make("A");
    const b = make("B");
    const gone = make("Gone");
    await services.trash.delete("you", "issue", gone.identifier);
    const found = findIssues(db, [
      "alp-1",
      b.id.toLowerCase(),
      b.id,
      gone.identifier,
      "NOPE-9",
    ]);
    expect(found.get("alp-1")?.id).toBe(a.id);
    expect(found.get(b.id.toLowerCase())?.id).toBe(b.id);
    expect(found.get(b.id)?.id).toBe(b.id);
    expect(found.has(gone.identifier)).toBe(false);
    expect(found.has("NOPE-9")).toBe(false);
  });
});

describe("issues.getMany", () => {
  it("returns what one get per issue returns, for every include", () => {
    const { db, services, make } = setup();
    const issues = Array.from({ length: 6 }, (_, i) => make(`I${i + 1}`));
    make("Child 1", { parentId: "ALP-1" });
    make("Child 2", { parentId: "ALP-1", sortOrder: -1 });
    make("Child 3", { parentId: "ALP-3" });
    services.relations.addBlocker("agent", "ALP-2", "ALP-1");
    services.relations.addBlocker("agent", "ALP-3", "ALP-1");
    services.relations.addBlocker("agent", "ALP-1", "ALP-4");
    services.relations.addRelated("agent", "ALP-1", "ALP-5");
    services.relations.addRelated("agent", "ALP-6", "ALP-1");
    services.relations.addRelated("agent", "ALP-5", "ALP-6");
    const top = services.comments.create("you", "ALP-1", { body: "hi" });
    services.comments.create("agent", "ALP-1", {
      body: "re",
      parentId: top.id,
    });
    services.issues.update("you", "ALP-2", { status: "todo" });
    const include: IssueInclude[] = [
      "comments",
      "attachments",
      "activity",
      "children",
      "relations",
    ];
    const rows = [
      ...findIssues(
        db,
        issues.map((i) => i.id),
      ).values(),
    ];
    for (const sections of [include, ["relations"], []] as IssueInclude[][]) {
      expect(services.issues.getMany(rows, sections)).toEqual(
        issues.map((i) => services.issues.get(i.id, sections)),
      );
    }
  });
});
