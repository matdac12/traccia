import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { call, startMcp } from "./helpers/mcp-client.js";

// update_document `contentEdits` and save_memory `bodyEdits` (TRC-220): the
// same rules as save_issue `descriptionEdits`.

let app: Awaited<ReturnType<typeof startMcp>>;
let dataDir: string;
afterEach(async () => {
  await app.close();
  await rm(dataDir, { recursive: true, force: true });
});

const TEXT = "# Notes\n\none\ntwo\nsame\nsame\n";

async function setup() {
  dataDir = await mkdtemp(path.join(tmpdir(), "mcp-edits-"));
  app = await startMcp({ DATA_DIR: dataDir });
  app.services.projects.create("you", { name: "Alpha" });
  return app.connect("agent");
}
type Agent = Awaited<ReturnType<typeof setup>>;

/** The two tools under one interface: same rules, different names. */
const KINDS = [
  {
    kind: "document",
    save: "update_document",
    get: "get_document",
    text: "content",
    edits: "contentEdits",
    make: (agent: Agent) =>
      call(agent, "create_document", {
        project: "Alpha",
        filename: "notes.md",
        content: TEXT,
      }),
  },
  {
    kind: "memory",
    save: "save_memory",
    get: "get_memory",
    text: "body",
    edits: "bodyEdits",
    make: (agent: Agent) =>
      call(agent, "save_memory", {
        project: "Alpha",
        title: "Notes",
        body: TEXT,
      }),
  },
];

describe.each(KINDS)(
  "$save $edits",
  ({ kind, save, get, text, edits, make }) => {
    async function start() {
      const agent = await setup();
      const { id, updatedAt } = (await make(agent)).data;
      return {
        agent,
        id: id as string,
        updatedAt: updatedAt as string,
        read: async () => (await call(agent, get, { id })).data,
        edit: (list: unknown, extra: Record<string, unknown> = {}) =>
          call(agent, save, { id, [edits]: list, ...extra }),
      };
    }

    it("applies the edits in order and answers with the usual ack", async () => {
      const { id, read, edit } = await start();
      const res = await edit([
        { oldText: "one", newText: "1 $& é🙂" },
        { oldText: "1 $&", newText: "uno" },
        { oldText: "two\n", newText: "" },
      ]);
      expect(res.isError, res.text).toBe(false);
      const after = await read();
      expect(after[text]).toBe("# Notes\n\nuno é🙂\nsame\nsame\n");
      expect(res.data).toEqual({ id, updatedAt: after.updatedAt });
    });

    it("no match or two matches: nothing saved, the edit and its count named", async () => {
      const { read, edit } = await start();
      const before = await read();
      const missing = await edit([
        { oldText: "one", newText: "1" },
        { oldText: "absent", newText: "x" },
      ]);
      expect(missing.isError).toBe(true);
      expect(missing.text).toContain(`${edits}[1]: oldText has 0 matches`);
      expect(missing.text).toContain(`re-read the ${kind} with ${get}`);
      const twice = await edit([{ oldText: "same", newText: "x" }]);
      expect(twice.isError).toBe(true);
      expect(twice.text).toContain(`${edits}[0]: oldText has 2 matches`);
      expect(await read()).toEqual(before);
    });

    it("refuses the edits together with the full text", async () => {
      const { read, edit } = await start();
      const res = await edit([{ oldText: "one", newText: "1" }], {
        [text]: "new",
      });
      expect(res.isError).toBe(true);
      expect(res.text).toContain(`Pass either '${text}'`);
      expect(res.text).toContain(`'${edits}'`);
      expect((await read())[text]).toBe(TEXT);
    });

    it("takes 1 to 20 edits, with a non-empty oldText and no other key", async () => {
      const { read, edit } = await start();
      const one = { oldText: "one", newText: "1" };
      for (const bad of [
        [],
        Array.from({ length: 21 }, () => one),
        [{ oldText: "", newText: "x" }],
        [{ ...one, all: true }],
      ]) {
        expect((await edit(bad)).isError).toBe(true);
      }
      expect((await read())[text]).toBe(TEXT);
    });

    it("edits the current stored text, not the one the agent read", async () => {
      const { read, edit } = await start();
      await edit([{ oldText: "one", newText: "1" }]);
      expect((await edit([{ oldText: "two", newText: "2" }])).isError).toBe(
        false,
      );
      expect((await read())[text]).toBe("# Notes\n\n1\n2\nsame\nsame\n");
    });

    it("loses no edit when several arrive at once", async () => {
      const { read, edit } = await start();
      const results = await Promise.all([
        edit([{ oldText: "# Notes", newText: "# N" }]),
        edit([{ oldText: "one", newText: "1" }]),
        edit([{ oldText: "two", newText: "2" }]),
      ]);
      expect(results.map((r) => r.text).join()).not.toContain("rror");
      expect((await read())[text]).toBe("# N\n\n1\n2\nsame\nsame\n");
    });

    it("a stale expectedUpdatedAt fails and changes nothing", async () => {
      const { read, edit, updatedAt } = await start();
      const stale = await edit([{ oldText: "one", newText: "1" }], {
        expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
      });
      expect(stale.isError).toBe(true);
      expect(stale.text).toMatch(/modified/);
      expect((await read())[text]).toBe(TEXT);
      const fresh = await edit([{ oldText: "one", newText: "1" }], {
        expectedUpdatedAt: updatedAt,
      });
      expect(fresh.isError).toBe(false);
    });
  },
);

it("contentEdits is refused on a type that is not text", async () => {
  const agent = await setup();
  const pdf = await call(agent, "create_document", {
    project: "Alpha",
    filename: "spec.pdf",
    contentBase64: Buffer.from("%PDF-1.4\n%%EOF\n").toString("base64"),
  });
  const res = await call(agent, "update_document", {
    id: pdf.data.id,
    contentEdits: [{ oldText: "EOF", newText: "x" }],
  });
  expect(res.isError).toBe(true);
  expect(res.text).toContain("can be edited in place");
});

it("bodyEdits is refused without id, and past the body cap", async () => {
  const agent = await setup();
  const create = await call(agent, "save_memory", {
    project: "Alpha",
    title: "T",
    bodyEdits: [{ oldText: "a", newText: "b" }],
  });
  expect(create.isError).toBe(true);
  expect(create.text).toContain("bodyEdits only applies when updating");

  const memory = await call(agent, "save_memory", {
    project: "Alpha",
    title: "T",
    body: "a",
  });
  const big = await call(agent, "save_memory", {
    id: memory.data.id,
    bodyEdits: [{ oldText: "a", newText: "x".repeat(64 * 1024 + 1) }],
  });
  expect(big.isError).toBe(true);
  expect(big.text).toContain("body: Must be at most 65536 bytes");
  const got = await call(agent, "get_memory", { id: memory.data.id });
  expect(got.data.body).toBe("a");
});
