import { afterEach, describe, expect, it } from "vitest";
import { call, startMcp } from "./helpers/mcp-client.js";

// get_issue `brief` (TRC-220, TRC-223).

let app: Awaited<ReturnType<typeof startMcp>>;
afterEach(() => app.close());

const LONG = `# Title\n\n${"word ".repeat(400)}end`;

async function setup() {
  app = await startMcp();
  const { projects, issues, comments } = app.services;
  projects.create("you", { name: "Alpha", key: "ALP" });
  for (let i = 1; i <= 7; i++) {
    issues.create("you", {
      project: "ALP",
      title: `T${i}`,
      description: i === 2 ? "short\n\ntext" : LONG,
      parentId: i === 7 ? "ALP-1" : undefined,
    });
  }
  app.services.relations.addBlocker("you", "ALP-2", "ALP-1");
  for (const body of ["first", "second", "third", `newest ${LONG}`]) {
    comments.create("you", "ALP-1", { body });
  }
  comments.create("you", "ALP-2", { body: "tiny" });
  const agent = await app.connect("agent");
  return (args: Record<string, unknown>) => call(agent, "get_issue", args);
}
const ids = (n: number) => Array.from({ length: n }, (_, i) => `ALP-${i + 1}`);

/** `text` is the start of `full`, about 500 characters, ending in the mark. */
function expectCut(text: string, full: string) {
  expect(text.endsWith("…")).toBe(true);
  expect(text.length).toBeGreaterThan(450);
  expect(text.length).toBeLessThanOrEqual(501);
  expect(full.startsWith(text.slice(0, -1))).toBe(true);
}

describe("get_issue brief", () => {
  it("is the default above 5 ids: descriptions cut and marked", async () => {
    const get = await setup();
    const brief = await get({ ids: ids(6) });
    const full = await get({ ids: ids(6), brief: false });
    expect(full.data.items[0].description).toBe(LONG);
    expect(full.text).not.toContain("Truncated");
    brief.data.items.forEach((item: any, i: number) => {
      const { description, descriptionTruncated, ...rest } = item;
      // Leaner than full (TRC-223): checked on their own below.
      const {
        description: whole,
        createdBy: _by,
        createdAt: _at,
        relations: _relations,
        ...fullRest
      } = full.data.items[i];
      const { relations: _identifiers, blockedBy: _open, ...same } = rest;
      expect(same).toEqual(fullRest);
      if (i === 1) {
        // Short text comes whole and unmarked.
        expect(description).toBe("short\n\ntext");
        expect(item).not.toHaveProperty("descriptionTruncated");
      } else {
        expectCut(description, whole);
        expect(descriptionTruncated).toBe(true);
      }
    });
    expect(brief.data.items[0]).toMatchObject({
      children: [{ identifier: "ALP-7" }],
      relations: { blockedBy: ["ALP-2"] },
    });
    expect(brief.data.items[0]).not.toHaveProperty("comments");
    expect(brief.data.items[0]).not.toHaveProperty("commentCount");
  });

  it("leaves out who and when, and lists relations as identifiers", async () => {
    const get = await setup();
    const { issues, relations } = app.services;
    relations.addBlocker("you", "ALP-3", "ALP-1");
    relations.addBlocker("you", "ALP-1", "ALP-4");
    relations.addRelated("you", "ALP-1", "ALP-5");
    issues.update("you", "ALP-1", { status: "in_progress" });
    issues.update("you", "ALP-3", { status: "done" });
    const dropped = ["createdBy", "createdAt", "startedAt", "completedAt"];

    const brief = (await get({ id: "ALP-1", brief: true })).data;
    const { data } = await get({ ids: ["ALP-3"], brief: true });
    for (const field of [...dropped, "canceledAt"]) {
      expect(brief, field).not.toHaveProperty(field);
      expect(data.items[0], field).not.toHaveProperty(field);
    }
    expect(brief.updatedAt).toEqual(expect.any(String));
    expect(brief.children).toEqual([
      { identifier: "ALP-7", title: "T7", status: "backlog" },
    ]);
    expect(brief.relations).toEqual({
      blockedBy: ["ALP-2", "ALP-3"],
      blocks: ["ALP-4"],
      related: ["ALP-5"],
    });
    // The statuses are gone, so the open blockers are named on their own.
    expect(brief.blockedBy).toEqual(["ALP-2"]);

    const full = (await get({ id: "ALP-1" })).data;
    expect(full).toMatchObject({
      createdBy: "you",
      createdAt: expect.any(String),
      startedAt: expect.any(String),
    });
    expect(full.relations.blockedBy).toEqual([
      { identifier: "ALP-2", title: "T2", status: "backlog" },
      { identifier: "ALP-3", title: "T3", status: "done" },
    ]);
    expect(full).not.toHaveProperty("blockedBy");
    expect((await get({ id: "ALP-1", brief: false })).data).toEqual(full);
  });

  it("stays full for id and up to 5 ids, unless brief: true", async () => {
    const get = await setup();
    expect((await get({ id: "ALP-1" })).data.description).toBe(LONG);
    expect((await get({ id: "ALP-1" })).data.comments).toHaveLength(3);
    const five = await get({ ids: ids(5) });
    expect(five.data.items[0].description).toBe(LONG);
    const two = await get({ ids: ids(2), brief: true });
    expect(two.data.items[0].descriptionTruncated).toBe(true);
    const one = await get({ id: "ALP-1", brief: true });
    expectCut(one.data.description, LONG);
  });

  it("with comments: only the newest, cut and marked the same way, plus commentCount", async () => {
    const get = await setup();
    const { data } = await get({ ids: ids(6), include: ["comments"] });
    const [first, second] = data.items;
    expect(first.commentCount).toBe(4);
    expect(first.comments).toHaveLength(1);
    expectCut(first.comments[0].body, `newest ${LONG}`);
    expect(first.comments[0].bodyTruncated).toBe(true);
    expect(first.commentsNextCursor).toEqual(expect.any(String));
    expect(second.comments[0].body).toBe("tiny");
    expect(second.comments[0]).not.toHaveProperty("bodyTruncated");
  });

  it("an explicit commentsLimit or commentsCursor keeps its meaning", async () => {
    const get = await setup();
    const args = { id: "ALP-1", brief: true, include: ["comments"] };
    const bodies = (res: any) => res.data.comments.map((c: any) => c.body);
    const two = await get({ ...args, commentsLimit: 2 });
    expect(bodies(two)).toEqual(["third", expect.stringContaining("newest")]);
    const newest = await get(args);
    const older = await get({
      ...args,
      commentsCursor: newest.data.commentsNextCursor,
    });
    expect(bodies(older)).toEqual(["first", "second", "third"]);
  });

  it("never splits an emoji at the cut", async () => {
    const get = await setup();
    app.services.issues.update("you", "ALP-2", {
      description: `${"x".repeat(499)}🙂 tail`,
    });
    const { data } = await get({ id: "ALP-2", brief: true });
    expect(data.description).toBe(`${"x".repeat(499)}…`);
  });
});

it("list_issues leaves out descriptionSnippet when limit is above 50", async () => {
  await setup();
  const agent = await app.connect("agent");
  const list = async (limit?: number) =>
    (await call(agent, "list_issues", { project: "ALP", limit })).data.items;
  expect((await list())[0].descriptionSnippet).toContain("Title");
  const at50 = await list(50);
  expect(at50[0]).toHaveProperty("descriptionSnippet");
  expect(await list(51)).toEqual(
    at50.map(({ descriptionSnippet: _s, ...item }: any) => item),
  );
});
