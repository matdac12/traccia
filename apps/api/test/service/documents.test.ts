import { createReadStream, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { documents } from "../../src/db/schema.js";
import { createServices } from "../../src/service/index.js";
import {
  type AttachmentStorage,
  LocalDiskStorage,
  StorageNotFoundError,
} from "../../src/storage/index.js";
import { createTestDb } from "../helpers/test-db.js";
import { onCleanup } from "./helpers.js";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 1),
]);

afterEach(() => vi.useRealTimers());

async function setup(
  opts: {
    allowAgentPurge?: boolean;
    wrapStorage?: (s: AttachmentStorage, dir: string) => AttachmentStorage;
  } = {},
) {
  const { wrapStorage = (s) => s, ...rest } = opts;
  const { sqlite, db } = createTestDb();
  onCleanup(() => sqlite.close());
  const dir = await mkdtemp(path.join(tmpdir(), "docs-"));
  onCleanup(() => void rm(dir, { recursive: true, force: true }));
  const services = createServices({
    db,
    defaultIssueKey: "MAT",
    storage: wrapStorage(new LocalDiskStorage(dir), dir),
    ...rest,
  });
  const project = services.projects.create("you", { name: "P" });
  const files = () => {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, {
        withFileTypes: true,
      })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else out.push(f);
      }
    };
    walk(dir);
    return out;
  };
  const make = (
    filename: string,
    text: string,
    extra: { description?: string; mimeType?: string } = {},
    projectId = project.id,
  ) =>
    services.documents.create("agent", projectId, {
      filename,
      mimeType: extra.mimeType ?? "text/markdown",
      description: extra.description,
      content: Buffer.from(text),
    });
  const find = (q: string) =>
    db.all<{ ref_id: string }>(
      sql`SELECT ref_id FROM search_index WHERE kind = 'document' AND search_index MATCH ${`"${q}"`}`,
    );
  return { db, services, project, dir, files, make, find };
}

describe("documents: create", () => {
  it("stores the bytes and records metadata without the storage key", async () => {
    const { make, services, files, db } = await setup();
    const d = await make("notes.md", "# hi", { description: "my notes" });
    expect(d).toMatchObject({
      filename: "notes.md",
      mimeType: "text/markdown",
      sizeBytes: 4,
      description: "my notes",
      createdBy: "agent",
      deletedAt: null,
    });
    expect(d.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect("storageKey" in d).toBe(false);
    expect(services.documents.get(d.id)).toEqual(d);
    const rec = services.documents.getRecord(d.id);
    expect(files()).toHaveLength(1);
    // Storage keys use "/"; on Windows path.join yields "\\".
    expect(files()[0]?.replaceAll(path.sep, "/").endsWith(rec.storageKey)).toBe(
      true,
    );
    expect(db.select().from(documents).all()).toHaveLength(1);
  });

  it("accepts a stream and sanitizes the filename", async () => {
    const { services, project } = await setup();
    const d = await services.documents.create("you", project.id, {
      filename: "../../etc/pic.png",
      mimeType: "image/png",
      content: Readable.from([PNG]),
    });
    expect(d.filename).toBe("pic.png");
  });

  it("enforces the MIME allowlist, content sniffing and the 10 MiB cap", async () => {
    const { services, project, make, files } = await setup();
    const reject = async (p: Promise<unknown>) =>
      await expect(p).rejects.toMatchObject({ code: "validation_error" });
    await reject(make("a.zip", "x", { mimeType: "application/zip" }));
    await reject(make("a.png", "not a png", { mimeType: "image/png" }));
    await reject(make("a.md", "", { mimeType: "text/markdown" }));
    await reject(make("a.html", "<html></html>", { mimeType: "text/plain" }));
    await reject(
      services.documents.create("you", project.id, {
        filename: "big.txt",
        mimeType: "text/plain",
        content: Buffer.alloc(10 * 1024 * 1024 + 1, 97),
      }),
    );
    const ok = await services.documents.create("you", project.id, {
      filename: "max.txt",
      mimeType: "text/plain",
      content: Buffer.alloc(10 * 1024 * 1024, 97),
    });
    expect(ok.sizeBytes).toBe(10 * 1024 * 1024);
    expect(files()).toHaveLength(1);
  });

  it("caps the description at 2000 chars and rejects unknown projects before storing", async () => {
    const { make, files } = await setup();
    await make("a.md", "x", { description: "d".repeat(2000) });
    await expect(
      make("b.md", "y", { description: "d".repeat(2001) }),
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(make("c.md", "z", {}, "nope")).rejects.toMatchObject({
      code: "not_found",
    });
    expect(files()).toHaveLength(1);
  });

  it("needs configured storage", async () => {
    const { sqlite, db } = createTestDb();
    onCleanup(() => sqlite.close());
    const services = createServices({ db, defaultIssueKey: "MAT" });
    const p = services.projects.create("you", { name: "P" });
    await expect(
      services.documents.create("you", p.id, {
        filename: "a.md",
        mimeType: "text/markdown",
        content: Buffer.from("x"),
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("dedupes by sha256 within a project: one stored object, two rows", async () => {
    const { make, files, services, project } = await setup();
    const a = await make("a.md", "same bytes");
    const b = await make("b.md", "same bytes");
    expect(b.id).not.toBe(a.id);
    expect(b.sha256).toBe(a.sha256);
    expect(files()).toHaveLength(1);
    expect(services.documents.getRecord(b.id).storageKey).toBe(
      services.documents.getRecord(a.id).storageKey,
    );
    const other = services.projects.create("you", { name: "Other" });
    await make("c.md", "same bytes", {}, other.id);
    expect(files()).toHaveLength(2);
    void project;
  });
});

describe("documents: update, get, list", () => {
  it("updates metadata with optimistic concurrency and re-indexes", async () => {
    const { make, services, find } = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-10-10T00:00:00.000Z"));
    const d = await make("old.md", "x", { description: "first" });
    vi.setSystemTime(Date.parse("2026-10-10T00:00:01.000Z"));
    const u = await services.documents.update(d.id, {
      filename: "new.md",
      expectedUpdatedAt: d.updatedAt,
    });
    expect(u).toMatchObject({ filename: "new.md", description: "first" });
    expect(find("old")).toEqual([]);
    expect(find("new")).toHaveLength(1);
    await expect(
      services.documents.update(d.id, {
        description: "x",
        expectedUpdatedAt: d.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(services.documents.update(d.id, {})).rejects.toMatchObject({
      code: "validation_error",
    });
    await expect(
      services.documents.update(d.id, { description: "d".repeat(2001) }),
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      services.documents.update("nope", { description: "x" }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("query is FTS: words in any order, last word a prefix, punctuation inert", async () => {
    const { make, services, project } = await setup();
    const r = await make("report.md", "r", {
      description: "quarterly numbers for finance",
    });
    await make("other.md", "o", { description: "numbers only" });
    const ids = (query: string) =>
      services.documents.list(project.id, { query }).items.map((d) => d.id);
    expect(ids("finance quarterly")).toEqual([r.id]);
    expect(ids("numbers quart")).toEqual([r.id]);
    expect(ids('"(finance*')).toEqual([r.id]);
    expect(ids("!!!")).toEqual([]);
  });

  it("query with includeDeleted is a substring match over every row", async () => {
    const { make, services, project } = await setup();
    const live = await make("alpha-notes.md", "a");
    const gone = await make("alpha-old.md", "b");
    services.documents.delete("you", gone.id);
    const items = services.documents.list(project.id, {
      query: "pha-",
      includeDeleted: true,
    }).items;
    expect(items.map((d) => d.id).sort()).toEqual([live.id, gone.id].sort());
    expect(items.find((d) => d.id === gone.id)?.deleted).toBe(true);
  });

  it("lists per project with query and keyset pagination", async () => {
    const { make, services, project } = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await make(`f${i}.md`, `c${i}`)).id);
    const other = services.projects.create("you", { name: "Other" });
    await make("x.md", "zz", {}, other.id);
    await make("report.md", "r", { description: "quarterly numbers" });
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = services.documents.list(project.id, { limit: 2, cursor });
      seen.push(...page.items.map((d) => d.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toHaveLength(6);
    expect(
      services.documents.list(project.id, { query: "quarterly" }).items,
    ).toHaveLength(1);
    expect(
      services.documents.list(project.id, { query: "REPORT" }).items,
    ).toHaveLength(1);
    expect(() =>
      services.documents.list(project.id, { cursor: "bad" }),
    ).toThrowError(expect.objectContaining({ code: "validation_error" }));
  });
});

describe("documents: in-place text content", () => {
  const read = (dir: string, key: string) =>
    readFileSync(path.join(dir, ...key.split("/")), "utf8");

  it("replaces the bytes, keeps the id, and deletes the orphaned old file", async () => {
    const { make, services, files, dir, db } = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-10-10T00:00:00.000Z"));
    const d = await make("notes.md", "# v1");
    const oldKey = services.documents.getRecord(d.id).storageKey;
    vi.setSystemTime(Date.parse("2026-10-10T00:00:01.000Z"));
    const u = await services.documents.update(d.id, {
      content: "# version two",
      filename: "notes-v2.md",
      expectedUpdatedAt: d.updatedAt,
    });
    expect(u).toMatchObject({
      id: d.id,
      filename: "notes-v2.md",
      mimeType: "text/markdown",
      sizeBytes: 13,
      updatedAt: "2026-10-10T00:00:01.000Z",
    });
    expect(u.sha256).not.toBe(d.sha256);
    const rec = services.documents.getRecord(d.id);
    expect(rec.storageKey).not.toBe(oldKey);
    expect(read(dir, rec.storageKey)).toBe("# version two");
    expect(files()).toHaveLength(1);
    expect(db.select().from(documents).all()).toHaveLength(1);
  });

  it("dedupes onto a twin's object and keeps an old object another row (even deleted) still uses", async () => {
    const { make, services, files, dir } = await setup();
    const a = await make("a.md", "shared");
    const b = await make("b.md", "shared");
    const twin = await make("t.md", "target text");
    services.documents.delete("you", b.id);
    const sharedKey = services.documents.getRecord(a.id).storageKey;
    expect(files()).toHaveLength(2);

    await services.documents.update(a.id, { content: "target text" });
    expect(services.documents.getRecord(a.id).storageKey).toBe(
      services.documents.getRecord(twin.id).storageKey,
    );
    // b (soft-deleted) still points at the old object, so it survives.
    expect(files()).toHaveLength(2);
    expect(read(dir, sharedKey)).toBe("shared");

    services.documents.restore("you", b.id);
    await services.documents.update(b.id, { content: "fresh" });
    expect(files()).toHaveLength(2);
    expect(read(dir, services.documents.getRecord(b.id).storageKey)).toBe(
      "fresh",
    );
  });

  it("keeps an old object an attachment (even deleted) still references", async () => {
    const { make, services, project, dir } = await setup();
    const d = await make("a.md", "v1");
    const oldKey = services.documents.getRecord(d.id).storageKey;
    const issue = services.issues.create("agent", {
      project: project.id,
      title: "T",
    });
    // The attachments service records whatever storageKey it is given.
    const attachTo = (storageKey: string) =>
      services.attachments.create("agent", issue.id, {
        filename: "a.md",
        mimeType: "text/markdown",
        sizeBytes: 2,
        sha256: services.documents.get(d.id).sha256,
        storageKey,
      });
    attachTo(oldKey);
    await services.documents.update(d.id, { content: "v2" });
    expect(read(dir, oldKey)).toBe("v1");

    // A soft-deleted attachment on the key this update retires keeps it too.
    const v2Key = services.documents.getRecord(d.id).storageKey;
    const gone = attachTo(v2Key);
    services.trash.softDelete("you", "attachment", gone.id);
    await services.documents.update(d.id, { content: "v3" });
    expect(services.documents.getRecord(d.id).storageKey).not.toBe(v2Key);
    expect(read(dir, v2Key)).toBe("v2");
  });

  it("every update stamps a strictly later updatedAt, so a reused token conflicts", async () => {
    const { make, services } = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-10-10T00:00:00.000Z"));
    const d = await make("a.md", "v1");
    const first = await services.documents.update(d.id, {
      content: "v2",
      expectedUpdatedAt: d.updatedAt,
    });
    expect(first.updatedAt).toBe("2026-10-10T00:00:00.001Z");
    await expect(
      services.documents.update(d.id, {
        content: "v3",
        expectedUpdatedAt: d.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    const meta = await services.documents.update(d.id, {
      description: "x",
      expectedUpdatedAt: first.updatedAt,
    });
    expect(meta.updatedAt).toBe("2026-10-10T00:00:00.002Z");
    await expect(
      services.documents.update(d.id, {
        description: "y",
        expectedUpdatedAt: first.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("same content again is a no-op for storage", async () => {
    const { make, services, files, dir } = await setup();
    const d = await make("a.txt", "same", { mimeType: "text/plain" });
    const key = services.documents.getRecord(d.id).storageKey;
    await services.documents.update(d.id, { content: "same" });
    expect(services.documents.getRecord(d.id).storageKey).toBe(key);
    expect(files()).toHaveLength(1);
    expect(read(dir, key)).toBe("same");
  });

  it("refuses binary documents, oversize and invalid text without touching storage", async () => {
    const { make, services, project, files } = await setup();
    const png = await services.documents.create("you", project.id, {
      filename: "p.png",
      mimeType: "image/png",
      content: PNG,
    });
    const md = await make("a.md", "x");
    await expect(
      services.documents.update(png.id, { content: "text" }),
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      services.documents.update(md.id, {
        content: "a".repeat(10 * 1024 * 1024 + 1),
      }),
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      services.documents.update(md.id, { content: "" }),
    ).rejects.toMatchObject({ code: "validation_error" });
    expect(files()).toHaveLength(2);
    expect(services.documents.get(md.id).sha256).toBe(md.sha256);
  });

  it("a stale expectedUpdatedAt is a conflict and leaves no new file", async () => {
    const { make, services, files, dir } = await setup();
    const d = await make("a.md", "v1");
    const key = services.documents.getRecord(d.id).storageKey;
    await expect(
      services.documents.update(d.id, {
        content: "v2",
        expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(files()).toHaveLength(1);
    expect(read(dir, key)).toBe("v1");
  });

  it("contentEdits re-applies on the new text when another write lands first", async () => {
    // Between this edit's read and its commit, `race` runs once.
    let race: (() => Promise<unknown>) | undefined;
    const { services, make, dir, files } = await setup({
      wrapStorage: (s) => ({
        put: async (...args) => {
          const run = race;
          race = undefined;
          await run?.();
          return s.put(...args);
        },
        get: (key) => s.get(key),
        delete: (key) => s.delete(key),
      }),
    });
    const doc = await make("a.md", "one two");
    race = () =>
      services.documents.update(doc.id, {
        contentEdits: [{ oldText: "two", newText: "2" }],
      });
    await services.documents.update(doc.id, {
      contentEdits: [{ oldText: "one", newText: "1" }],
    });
    const stored = read(dir, services.documents.getRecord(doc.id).storageKey);
    expect(stored).toBe("1 2");
    expect(files()).toHaveLength(1);

    // The text this edit targets is gone by the time it would commit.
    race = () => services.documents.update(doc.id, { content: "rewritten" });
    await expect(
      services.documents.update(doc.id, {
        contentEdits: [{ oldText: "1", newText: "one" }],
      }),
    ).rejects.toThrow("contentEdits[0]: oldText has 0 matches");
    expect(read(dir, services.documents.getRecord(doc.id).storageKey)).toBe(
      "rewritten",
    );
    expect(files()).toHaveLength(1);
  });

  it("openFile follows an in-place edit that replaced the object mid-read", async () => {
    // The first read is overtaken by an edit: the reader holds the old key,
    // which the edit deletes after commit.
    let raceWith: (() => Promise<unknown>) | undefined;
    const { make, services } = await setup({
      wrapStorage: (inner) => ({
        put: (k, d, m) => inner.put(k, d, m),
        delete: (k) => inner.delete(k),
        get: async (k) => {
          const race = raceWith;
          raceWith = undefined;
          await race?.();
          return inner.get(k);
        },
      }),
    });
    const d = await make("a.md", "v1");
    raceWith = () => services.documents.update(d.id, { content: "v2" });
    const file = await services.documents.openFile(d.id);
    const chunks: Buffer[] = [];
    for await (const c of file.stream) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString("utf8")).toBe("v2");
    expect(file.record.sha256).toBe(services.documents.get(d.id).sha256);
    expect(file.size).toBe(2);
  });

  it("openFile follows an edit that deletes the old object after get() returned", async () => {
    // Like LocalDiskStorage: get() stats the file and returns a stream that
    // opens it later; here the edit lands (and deletes it) in between.
    let raceWith: (() => Promise<unknown>) | undefined;
    const { make, services } = await setup({
      wrapStorage: (inner, dir) => ({
        put: (k, d, m) => inner.put(k, d, m),
        delete: (k) => inner.delete(k),
        get: async (k) => {
          const race = raceWith;
          raceWith = undefined;
          if (!race) return inner.get(k);
          const { stream, size } = await inner.get(k);
          stream.destroy();
          await race();
          return {
            stream: createReadStream(path.join(dir, ...k.split("/"))),
            size,
          };
        },
      }),
    });
    const d = await make("a.md", "v1");
    raceWith = () => services.documents.update(d.id, { content: "v2" });
    const file = await services.documents.openFile(d.id);
    const chunks: Buffer[] = [];
    for await (const c of file.stream) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString("utf8")).toBe("v2");
  });

  it.each([
    [
      "an fs stream destroyed before it opened",
      (file: string) => {
        const s = createReadStream(file);
        s.destroy();
        return s;
      },
    ],
    [
      "a closed stream that still reports pending",
      () => {
        // Will never emit "ready": a ready-wait alone would hang forever.
        const s = Object.assign(new PassThrough(), { pending: true });
        s.destroy();
        return s;
      },
    ],
  ])(
    "openFile settles, never hangs, on %s",
    async (_, deadStream) => {
      const { make, services } = await setup({
        wrapStorage: (inner, dir) => ({
          put: (k, d, m) => inner.put(k, d, m),
          delete: (k) => inner.delete(k),
          get: async (k) => {
            const { stream, size } = await inner.get(k);
            stream.destroy();
            return {
              stream: deadStream(path.join(dir, ...k.split("/"))),
              size,
            };
          },
        }),
      });
      const d = await make("a.md", "v1");
      await expect(services.documents.openFile(d.id)).rejects.toThrow(/closed/);
    },
    2000,
  );

  it("openFile still reports a genuinely missing file", async () => {
    const { make, services, dir } = await setup();
    const d = await make("a.md", "v1");
    const key = services.documents.getRecord(d.id).storageKey;
    await rm(path.join(dir, ...key.split("/")));
    await expect(services.documents.openFile(d.id)).rejects.toThrow(
      StorageNotFoundError,
    );
  });

  it("a failed transaction keeps the old file and row and drops the new upload", async () => {
    const { make, services, files, dir, db } = await setup();
    const d = await make("a.md", "v1");
    const before = services.documents.getRecord(d.id);
    db.run(
      sql`CREATE TRIGGER fail_doc_update BEFORE UPDATE ON documents BEGIN SELECT RAISE(ABORT, 'boom'); END`,
    );
    await expect(
      services.documents.update(d.id, { content: "v2" }),
    ).rejects.toThrow(/boom/);
    expect(services.documents.getRecord(d.id)).toEqual(before);
    expect(files()).toHaveLength(1);
    expect(read(dir, before.storageKey)).toBe("v1");
  });
});

describe("documents: search index", () => {
  it("indexes filename + description, never file contents", async () => {
    const { make, find, services } = await setup();
    const d = await make("roadmap.md", "secretcontent", {
      description: "plans for q3",
    });
    expect(find("roadmap").map((r) => r.ref_id)).toEqual([d.id]);
    expect(find("plans")).toHaveLength(1);
    expect(find("secretcontent")).toEqual([]);
    expect(services.search.search({ q: "roadmap" }).items).toEqual([]);
  });

  it("delete removes the row, restore re-adds it", async () => {
    const { make, find, services } = await setup();
    const d = await make("roadmap.md", "x");
    services.documents.delete("you", d.id);
    expect(find("roadmap")).toEqual([]);
    services.documents.restore("you", d.id);
    expect(find("roadmap")).toHaveLength(1);
  });
});

describe("documents: delete, restore, purge", () => {
  it("soft delete keeps the file; restore revives; deleted is not_found", async () => {
    const { make, services, files } = await setup();
    const d = await make("a.md", "x");
    const r = services.documents.delete("agent", d.id);
    expect(r).toMatchObject({
      type: "document",
      title: "a.md",
      counts: { documents: 1 },
    });
    expect(() => services.documents.get(d.id)).toThrowError(
      expect.objectContaining({ code: "not_found" }),
    );
    expect(() => services.documents.getRecord(d.id)).toThrowError(
      expect.objectContaining({ code: "not_found" }),
    );
    expect(files()).toHaveLength(1);
    expect(services.trash.list({ type: "document" }).items).toHaveLength(1);
    services.documents.restore("you", d.id);
    expect(services.documents.get(d.id).deletedAt).toBeNull();
  });

  it("purge deletes the row and the file after commit; agents may (ADR 0015)", async () => {
    const { make, services, files, db } = await setup();
    const d = await make("a.md", "x");
    await expect(services.documents.purge("agent", d.id)).rejects.toMatchObject(
      {
        code: "conflict",
      },
    );
    services.documents.delete("agent", d.id);
    const r = await services.documents.purge("agent", d.id);
    expect(r).toMatchObject({ counts: { documents: 1 }, failedFiles: [] });
    expect(files()).toEqual([]);
    expect(
      db.select().from(documents).where(eq(documents.id, d.id)).all(),
    ).toEqual([]);
  });

  it("a shared object survives until the last document referencing it is purged", async () => {
    const { make, services, files } = await setup();
    const a = await make("a.md", "dup");
    const b = await make("b.md", "dup");
    services.documents.delete("you", a.id);
    await services.documents.purge("you", a.id);
    expect(files()).toHaveLength(1);
    services.documents.delete("you", b.id);
    await services.documents.purge("you", b.id);
    expect(files()).toEqual([]);
  });

  it("follows a project delete and purge, including the files", async () => {
    const { make, services, files, project, find } = await setup();
    const d = await make("a.md", "x");
    const del = services.trash.softDelete("you", "project", project.id);
    expect(del.counts).toMatchObject({ projects: 1, documents: 1 });
    expect(find("a")).toEqual([]);
    expect(() => services.documents.get(d.id)).toThrowError(
      expect.objectContaining({ code: "not_found" }),
    );
    expect(() => services.documents.restore("you", d.id)).toThrowError(
      expect.objectContaining({ code: "conflict" }),
    );
    services.trash.restore("you", "project", project.id);
    expect(services.documents.get(d.id).filename).toBe("a.md");
    services.trash.softDelete("you", "project", project.id);
    await services.trash.purge("you", "project", project.id);
    expect(files()).toEqual([]);
  });
});
