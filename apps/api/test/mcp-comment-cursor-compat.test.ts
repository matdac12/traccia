import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { comments } from "../src/db/schema.js";
import { encodeCursor } from "../src/rest/pagination.js";
import { call, startMcp } from "./helpers/mcp-client.js";

// get_issue pages comments in SQL (TRC-213), but a cursor the old in-memory
// paging accepted must still page exactly as it did, including cursors no
// answer ever handed out (lower-case ids, other timestamp forms). The old
// paging is kept here as the reference.

let app: Awaited<ReturnType<typeof startMcp>>;
afterEach(async () => {
  await app.close();
});

type Row = { id: string; createdAt: string };

/** The pre-SQL paging: sort and filter on "createdAt id" with localeCompare. */
function oldPage(all: Row[], cursor: { t: string; i: string }, limit: number) {
  const key = (c: Row) => `${c.createdAt} ${c.id}`;
  const oldestFirst = [...all].sort((a, b) => key(a).localeCompare(key(b)));
  const before = `${cursor.t} ${cursor.i}`;
  const older = oldestFirst.filter((x) => key(x).localeCompare(before) < 0);
  const page = older.slice(Math.max(older.length - limit, 0));
  const first = page[0];
  return {
    ids: page.map((c) => c.id),
    next:
      first && older.length > page.length
        ? encodeCursor({ t: first.createdAt, i: first.id })
        : undefined,
  };
}

describe("get_issue comment cursors", () => {
  it("pages any accepted cursor exactly like the old in-memory paging", async () => {
    app = await startMcp();
    app.services.projects.create("you", { name: "Alpha", key: "ALP" });
    const agent = await app.connect("agent");
    await call(agent, "save_issue", { project: "ALP", title: "Talky" });
    const stamps = [
      "2026-01-01T10:00:00.000Z",
      "2026-01-01T10:00:00.000Z",
      "2026-01-01T10:00:00.500Z",
      "2026-01-01T10:00:01.000Z",
      "2026-01-02T00:00:00.000Z",
      "2026-01-02T00:00:00.000Z",
    ];
    const rows: Row[] = [];
    for (const [n, createdAt] of stamps.entries()) {
      const c = app.services.comments.create("agent", "ALP-1", {
        body: `c${n}`,
      });
      app.db
        .update(comments)
        .set({ createdAt, updatedAt: createdAt })
        .where(eq(comments.id, c.id))
        .run();
      rows.push({ id: c.id, createdAt });
    }
    const [, second, third] = rows as [Row, Row, Row];
    const cursors = [
      { t: third.createdAt, i: third.id },
      { t: third.createdAt, i: third.id.toLowerCase() },
      { t: second.createdAt, i: second.id.toLowerCase() },
      { t: "2026-01-01T10:00:00Z", i: third.id },
      { t: "2026-01-01T10:00:00.5Z", i: "" },
      { t: "2026-01-01T10:00:00+00:00", i: second.id },
      { t: "2026-01-01 10:00:01", i: "z" },
      { t: "2026-01-02", i: "0" },
      { t: "2026-01-02T00:00:00.000z", i: third.id },
      { t: "", i: "" },
      { t: "9999", i: "" },
    ];
    for (const cursor of cursors) {
      for (const limit of [1, 2, 50]) {
        const { data, isError, text } = await call(agent, "get_issue", {
          id: "ALP-1",
          commentsLimit: limit,
          commentsCursor: encodeCursor(cursor),
        });
        expect(isError, text).toBe(false);
        const want = oldPage(rows, cursor, limit);
        expect(
          {
            ids: (data.comments ?? []).map((c: { id: string }) => c.id),
            next: data.commentsNextCursor,
            count: data.commentCount,
          },
          JSON.stringify({ cursor, limit }),
        ).toEqual({ ...want, count: rows.length });
      }
    }
  });
});
