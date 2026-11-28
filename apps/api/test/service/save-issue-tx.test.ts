import { describe, expect, it } from "vitest";
import { activity, comments, issues } from "../../src/db/schema.js";
import { createCommentTx } from "../../src/service/comments.js";
import type { Tx } from "../../src/service/context.js";
import {
  loadRelations,
  patchBlockersTx,
  patchRelatedTx,
} from "../../src/service/relations.js";
import { code, setupServices } from "./helpers.js";

function setup() {
  const s = setupServices();
  const project = s.services.projects.create("you", { name: "P" });
  const create = (title = "T") =>
    s.services.issues.create("agent", { project: project.id, title });
  const write = <T>(fn: (tx: Tx) => T): T =>
    s.db.transaction(fn, { behavior: "immediate" });
  return { ...s, project, create, write };
}

describe("createCommentTx", () => {
  it("writes the comment, its activity and search row in the caller's transaction", () => {
    const { create, write, db } = setup();
    const issue = create();
    expect(() =>
      write((tx) => {
        createCommentTx(tx, "agent", issue.id, { body: "rolled back" });
        throw new Error("abort");
      }),
    ).toThrow("abort");
    expect(db.select().from(comments).all()).toEqual([]);
    const c = write((tx) =>
      createCommentTx(tx, "agent", issue.identifier, { body: " kept " }),
    );
    expect(c).toMatchObject({ issueId: issue.id, body: "kept" });
    expect(
      db
        .select()
        .from(activity)
        .all()
        .map((a) => a.type),
    ).toEqual(["issue_created", "comment_added"]);
  });
});

describe("issues.create hook", () => {
  it("runs inside the create transaction; a throwing hook leaves no issue", () => {
    const { services, project, db } = setup();
    expect(() =>
      services.issues.create(
        "agent",
        { project: project.id, title: "T" },
        (tx, issue, actor) => {
          createCommentTx(tx, actor, issue.id, { body: "note" });
          throw new Error("abort");
        },
      ),
    ).toThrow("abort");
    expect(db.select().from(issues).all()).toEqual([]);
    expect(db.select().from(comments).all()).toEqual([]);
    expect(db.select().from(activity).all()).toEqual([]);
  });
});

describe("patchBlockersTx", () => {
  it("removes before it adds, so a direction flip is no false cycle", () => {
    const { create, write, db } = setup();
    const a = create("a");
    const b = create("b");
    write((tx) =>
      patchBlockersTx(tx, "agent", a.id, { blocks: { add: [b.id] } }),
    );
    const changed = write((tx) =>
      patchBlockersTx(tx, "agent", a.id, {
        blockedBy: { add: [b.identifier] },
        blocks: { remove: [b.identifier] },
      }),
    );
    expect(changed).toBe(true);
    const r = loadRelations(db, a.id);
    expect(r.blockedBy.map((x) => x.id)).toEqual([b.id]);
    expect(r.blocks).toEqual([]);
  });

  it("replaces a side with `set` and is a no-op for absent removals", () => {
    const { create, write, db } = setup();
    const [a, b, c] = [create("a"), create("b"), create("c")];
    write((tx) =>
      patchBlockersTx(tx, "agent", a.id, { blockedBy: { set: [b.id] } }),
    );
    expect(
      write((tx) =>
        patchBlockersTx(tx, "agent", a.id, { blockedBy: { remove: [c.id] } }),
      ),
    ).toBe(false);
    write((tx) =>
      patchBlockersTx(tx, "agent", a.id, { blockedBy: { set: [c.id] } }),
    );
    expect(loadRelations(db, a.id).blockedBy.map((x) => x.id)).toEqual([c.id]);
  });
});

describe("patchRelatedTx", () => {
  it("removes and adds related links, rejecting a self-link", () => {
    const { create, write, db } = setup();
    const [a, b, c] = [create("a"), create("b"), create("c")];
    write((tx) => patchRelatedTx(tx, "agent", a.id, { add: [b.id] }));
    write((tx) =>
      patchRelatedTx(tx, "agent", a.id, { remove: [b.id], add: [c.id] }),
    );
    expect(loadRelations(db, a.id).related.map((x) => x.id)).toEqual([c.id]);
    expect(
      code(() =>
        write((tx) => patchRelatedTx(tx, "agent", a.id, { add: [a.id] })),
      ),
    ).toBe("validation_error");
  });
});
