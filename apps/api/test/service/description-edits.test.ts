import { ServiceError } from "@traccia/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { activity, comments } from "../../src/db/schema.js";
import { createCommentTx } from "../../src/service/comments.js";
import {
  applyDescriptionEdits,
  type IssueUpdateHook,
} from "../../src/service/issues.js";
import { code, setupServices } from "./helpers.js";

const BODY = "## Why\nslow\n\n## What\nadd edits\n\n## Notes\ndrop me\n";

function setup() {
  const s = setupServices();
  const project = s.services.projects.create("you", { name: "P" });
  const issue = s.services.issues.create("agent", {
    project: project.id,
    title: "T",
    description: BODY,
  });
  const reload = () => s.services.issues.get(issue.id);
  const error = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      if (e instanceof ServiceError) return e;
      throw e;
    }
    throw new Error("expected a ServiceError");
  };
  return { ...s, issue, reload, error };
}

describe("issues.update descriptionEdits", () => {
  it("replaces one exact match in the stored description", () => {
    const { services, issue, reload } = setup();
    const saved = services.issues.update("agent", issue.id, {
      descriptionEdits: [
        { oldText: "add edits", newText: "add descriptionEdits" },
      ],
    });
    expect(saved.description).toBe(
      BODY.replace("add edits", "add descriptionEdits"),
    );
    expect(reload().description).toBe(saved.description);
    expect(saved.updatedAt > issue.updatedAt).toBe(true);
  });

  it("applies several edits in order, each against the text left by the earlier ones", () => {
    const { services, issue } = setup();
    const saved = services.issues.update("agent", issue.id, {
      descriptionEdits: [
        { oldText: "## Notes\ndrop me\n", newText: "" },
        { oldText: "slow", newText: "slow and costly" },
        // Matches only the text the previous edit wrote.
        { oldText: "and costly", newText: "and wasteful" },
      ],
    });
    expect(saved.description).toBe(
      "## Why\nslow and wasteful\n\n## What\nadd edits\n\n",
    );
  });

  it("logs one description_changed activity, like a full replace", () => {
    const { services, issue, db } = setup();
    services.issues.update("agent", issue.id, {
      descriptionEdits: [{ oldText: "slow", newText: "fast" }],
    });
    const rows = db
      .select()
      .from(activity)
      .where(eq(activity.issueId, issue.id))
      .all()
      .filter((a) => a.type === "description_changed");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.data)).toEqual({ oldLength: BODY.length });
  });

  it("refuses an edit with no match, naming its index; nothing is saved", () => {
    const { services, issue, reload, error, db } = setup();
    const hook: IssueUpdateHook = (tx, i, by) => {
      createCommentTx(tx, by, i.id, { body: "note" });
      return true;
    };
    const err = error(() =>
      services.issues.update(
        "agent",
        issue.id,
        {
          title: "renamed",
          descriptionEdits: [
            { oldText: "slow", newText: "fast" },
            { oldText: "not there", newText: "x" },
          ],
        },
        hook,
      ),
    );
    expect(err.code).toBe("validation_error");
    expect(err.message).toContain("descriptionEdits[1]");
    expect(err.message).toContain("0 matches");
    expect(err.message).toContain("re-read");
    expect(err.message).not.toContain("make it unique");
    const after = reload();
    expect(after.title).toBe("T");
    expect(after.description).toBe(BODY);
    expect(after.updatedAt).toBe(issue.updatedAt);
    expect(db.select().from(comments).all()).toHaveLength(0);
  });

  it("refuses an edit whose oldText matches several times, with the count", () => {
    const { services, issue, reload, error } = setup();
    const err = error(() =>
      services.issues.update("agent", issue.id, {
        descriptionEdits: [{ oldText: "## ", newText: "### " }],
      }),
    );
    expect(err.code).toBe("validation_error");
    expect(err.message).toContain("descriptionEdits[0]");
    expect(err.message).toContain("3 matches");
    expect(reload().description).toBe(BODY);
  });

  it("refuses an empty oldText when called directly, without looping", () => {
    expect(
      code(() => applyDescriptionEdits("abc", [{ oldText: "", newText: "x" }])),
    ).toBe("validation_error");
  });

  it("counts overlapping occurrences as several matches", () => {
    expect(() =>
      applyDescriptionEdits("aaa", [{ oldText: "aa", newText: "b" }]),
    ).toThrow("2 matches");
  });

  it("refuses description and descriptionEdits together", () => {
    const { services, issue } = setup();
    expect(
      code(() =>
        services.issues.update("agent", issue.id, {
          description: "new",
          descriptionEdits: [{ oldText: "slow", newText: "fast" }],
        }),
      ),
    ).toBe("validation_error");
  });

  it("refuses an empty oldText and an empty or oversized edit list", () => {
    const { services, issue } = setup();
    const edit = { oldText: "slow", newText: "fast" };
    for (const descriptionEdits of [
      [{ oldText: "", newText: "x" }],
      [],
      Array.from({ length: 21 }, () => edit),
    ]) {
      expect(
        code(() =>
          services.issues.update("agent", issue.id, { descriptionEdits }),
        ),
      ).toBe("validation_error");
    }
  });

  it("re-indexes the new text for search", () => {
    const { services, issue } = setup();
    services.issues.update("agent", issue.id, {
      descriptionEdits: [{ oldText: "drop me", newText: "zanzibar" }],
    });
    const hits = services.search.search({ q: "zanzibar" }).items;
    expect(hits.map((h) => h.identifier)).toEqual([issue.identifier]);
  });
});
