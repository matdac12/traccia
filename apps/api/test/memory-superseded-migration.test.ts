import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { applyPragmas } from "../src/db/connection.js";
import { migrationsFolder } from "../src/db/migrate.js";
import { createTestDb } from "./helpers/test-db.js";

const T = "2026-10-10T10:00:00.000Z";
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

type Column = {
  name: string;
  type: string;
  notnull: number;
  dflt_value: unknown;
};
type ForeignKey = { table: string; from: string; to: string };

const columns = (sqlite: Database.Database) =>
  sqlite.prepare("PRAGMA table_info(memories)").all() as Column[];

function seedProject(sqlite: Database.Database) {
  sqlite.prepare("INSERT INTO issue_keys (key) VALUES ('MAT')").run();
  sqlite
    .prepare(
      "INSERT INTO projects (id, key, name, created_by, created_at, updated_at) VALUES ('p1','MAT','P','you',?,?)",
    )
    .run(T, T);
}

function insertMemory(sqlite: Database.Database, id: string, extra = {}) {
  const row = {
    id,
    project_id: "p1",
    title: `title ${id}`,
    body: `body ${id}`,
    tags: '["ops"]',
    created_by: "agent",
    created_at: T,
    updated_at: T,
    ...extra,
  };
  const cols = Object.keys(row);
  sqlite
    .prepare(
      `INSERT INTO memories (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
    )
    .run(...Object.values(row));
}

describe("migration 0006 (memories.superseded_by)", () => {
  it("is one additive ALTER TABLE ... ADD statement", () => {
    const sqlText = readFileSync(
      join(migrationsFolder, "0006_memory_superseded.sql"),
      "utf8",
    ).trim();
    expect(sqlText).toBe(
      "ALTER TABLE `memories` ADD `superseded_by` text REFERENCES memories(id);",
    );
  });

  it("on a fresh database: a nullable column with a self foreign key", () => {
    const { sqlite } = createTestDb();
    cleanups.push(() => sqlite.close());
    expect(columns(sqlite).find((c) => c.name === "superseded_by")).toEqual(
      expect.objectContaining({ type: "TEXT", notnull: 0, dflt_value: null }),
    );
    const fks = sqlite
      .prepare("PRAGMA foreign_key_list(memories)")
      .all() as ForeignKey[];
    expect(fks).toContainEqual(
      expect.objectContaining({
        table: "memories",
        from: "superseded_by",
        to: "id",
      }),
    );
    seedProject(sqlite);
    insertMemory(sqlite, "m1");
    insertMemory(sqlite, "m2", { superseded_by: "m1" });
    expect(() =>
      insertMemory(sqlite, "m3", { superseded_by: "missing" }),
    ).toThrow(/FOREIGN KEY/);
  });

  it("upgrades a database migrated to 0005 in place, keeping every memory and its search row", () => {
    const dir = mkdtempSync(join(tmpdir(), "traccia-mig-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    cpSync(migrationsFolder, dir, { recursive: true });
    const journalPath = join(dir, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8"));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx < 6);
    writeFileSync(journalPath, JSON.stringify(journal));

    const sqlite = new Database(":memory:");
    cleanups.push(() => sqlite.close());
    applyPragmas(sqlite);
    const db = drizzle(sqlite);
    migrate(db, { migrationsFolder: dir });
    expect(columns(sqlite).map((c) => c.name)).not.toContain("superseded_by");

    seedProject(sqlite);
    insertMemory(sqlite, "m1");
    insertMemory(sqlite, "m2", { deleted_at: T, deleted_batch: "b1" });
    sqlite
      .prepare(
        "INSERT INTO search_index (kind, ref_id, issue_id, title, body) VALUES ('memory','m1','','title m1','body m1')",
      )
      .run();
    const before = sqlite.prepare("SELECT * FROM memories ORDER BY id").all();
    const rootpage = () =>
      sqlite
        .prepare("SELECT rootpage FROM sqlite_master WHERE name = 'memories'")
        .get();
    const pageBefore = rootpage();

    migrate(db, { migrationsFolder });

    // Same b-tree: the table was altered, not rebuilt.
    expect(rootpage()).toEqual(pageBefore);
    expect(sqlite.prepare("SELECT * FROM memories ORDER BY id").all()).toEqual(
      (before as Record<string, unknown>[]).map((r) => ({
        ...r,
        superseded_by: null,
      })),
    );
    expect(
      sqlite
        .prepare(
          "SELECT ref_id FROM search_index WHERE kind = 'memory' AND search_index MATCH 'title'",
        )
        .all(),
    ).toEqual([{ ref_id: "m1" }]);
    expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    sqlite
      .prepare("UPDATE memories SET superseded_by = 'm1' WHERE id = 'm2'")
      .run();
  });
});
