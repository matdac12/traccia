import { describe, expect, it } from "vitest";
import { createCommentTx } from "../../src/service/comments.js";
import { attachLabels } from "../../src/service/labels.js";
import { code, setupServices } from "./helpers.js";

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

describe("issues.createMany", () => {
  it("creates several issues in one transaction, in call order", () => {
    const { services } = setupServices();
    const project = services.projects.create("you", { name: "P", key: "PRJ" });
    const made = services.issues.createMany("agent", (_tx, create) => {
      const a = create({ project: project.id, title: "A" });
      const b = create({ project: project.id, title: "B", parentId: a.id });
      return [a, b];
    });
    expect(made.map((i) => i.identifier)).toEqual(["PRJ-1", "PRJ-2"]);
    expect(made[1]?.parentId).toBe(made[0]?.id);
    expect(made.every((i) => i.createdBy === "agent")).toBe(true);
    expect(services.issues.get("PRJ-2").createdBy).toBe("agent");
  });

  it("rolls everything back on any failure and leaves no identifier gap", () => {
    const { services, sqlite } = setupServices();
    const project = services.projects.create("you", { name: "P", key: "PRJ" });
    services.labels.create({ name: "bug" });
    services.issues.create("you", { project: project.id, title: "seed" });
    const before = snapshot(sqlite);

    expect(
      code(() =>
        services.issues.createMany("agent", (tx, create) => {
          const a = create({ project: project.id, title: "A" });
          attachLabels(tx, "agent", a.id, ["bug"]);
          createCommentTx(tx, "agent", a.id, { body: "note" });
          create({ project: project.id, title: "B" });
          attachLabels(tx, "agent", a.id, ["nope"]);
        }),
      ),
    ).toBe("validation_error");
    expect(snapshot(sqlite)).toEqual(before);

    // A bad input on a later item rolls back the earlier ones too.
    expect(
      code(() =>
        services.issues.createMany("agent", (_tx, create) => {
          create({ project: project.id, title: "A" });
          create({ project: project.id, title: "" });
        }),
      ),
    ).toBe("validation_error");
    expect(snapshot(sqlite)).toEqual(before);

    const next = services.issues.create("agent", {
      project: project.id,
      title: "after",
    });
    expect(next.identifier).toBe("PRJ-2");
  });
});
