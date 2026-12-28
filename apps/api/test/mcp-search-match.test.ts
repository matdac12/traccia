import { afterEach, describe, expect, it, vi } from "vitest";
import { call, startMcp } from "./helpers/mcp-client.js";

// list_issues with `query` shows the matching text, not the first characters
// of the description (TRC-223).

let app: Awaited<ReturnType<typeof startMcp>>;
afterEach(() => app.close());

const FILLER = "filler words before the interesting part. ".repeat(20);

async function setup() {
  app = await startMcp();
  app.services.projects.create("you", { name: "Alpha", key: "ALP" });
  app.services.projects.create("you", { name: "Beta", key: "BET" });
  const agent = await app.connect("agent");
  const list = async (args: Record<string, unknown>) =>
    (await call(agent, "list_issues", args)).data;
  return { ...app.services, list };
}

describe("list_issues query match", () => {
  it("shows a hit late in the description, without markers or line breaks", async () => {
    const { issues, list } = await setup();
    issues.create("you", {
      project: "ALP",
      title: "Plain title",
      description: `${FILLER}\n\nthe zebra\ncrossed   the road ${FILLER}`,
    });
    const [item] = (await list({ query: "zebra" })).items;
    expect(item).not.toHaveProperty("descriptionSnippet");
    expect(item.match.in).toBe("issue");
    expect(item.match.text).toContain("the zebra crossed the road");
    expect(item.match.text).not.toMatch(/[\uE000\uE001\n]/);
    expect(item.match.text.length).toBeLessThanOrEqual(121);
  });

  it("shows a hit that is only in a comment", async () => {
    const { issues, comments, list } = await setup();
    issues.create("you", {
      project: "ALP",
      title: "Plain title",
      description: FILLER,
    });
    comments.create("you", "ALP-1", { body: `${FILLER} saw a zebra today` });
    const { items } = await list({ query: "zebra" });
    expect(items).toHaveLength(1);
    expect(items[0].match).toEqual({
      in: "comment",
      text: expect.stringContaining("saw a zebra today"),
    });
  });

  it("takes the best-ranked row of the issue, the one REST search shows", async () => {
    const { issues, comments, search, list } = await setup();
    issues.create("you", {
      project: "ALP",
      title: "Zebra title",
      description: FILLER,
    });
    comments.create("you", "ALP-1", { body: "a zebra in a comment" });
    const [hit] = search.search({ q: "zebra" }).items;
    const [item] = (await list({ query: "zebra" })).items;
    expect(hit?.source).toBe("issue");
    expect(item.match).toEqual({
      in: "issue",
      text: hit?.snippet.map((s) => s.text).join(""),
    });
  });

  it("keeps the hit in a short text when the words around it are very long", async () => {
    const { issues, list } = await setup();
    issues.create("you", {
      project: "ALP",
      title: "Plain title",
      description: `${"x".repeat(3000)} zebra ${"y".repeat(3000)}`,
    });
    const [item] = (await list({ query: "zebra" })).items;
    expect(item.match.text).toContain("zebra");
    expect(item.match.text.length).toBeLessThanOrEqual(121);
  });

  it("keeps filters, sort order and paging, reading the fragments once per page", async () => {
    const { issues, list } = await setup();
    for (let i = 1; i <= 5; i++) {
      issues.create("you", {
        project: "ALP",
        title: `T${i}`,
        description: `${FILLER} zebra number${i}`,
        priority: i === 3 ? 1 : 2,
      });
    }
    issues.create("you", { project: "BET", title: "Zebra elsewhere" });
    const args = {
      query: "zebra",
      project: "ALP",
      priority: 2,
      orderBy: "title",
      order: "asc",
      limit: 2,
    };
    const all = vi.spyOn(app.db, "all");
    const first = await list(args);
    const fragmentReads = all.mock.calls.filter(([query]) =>
      JSON.stringify(query).includes("snippet(search_index"),
    );
    all.mockRestore();
    expect(fragmentReads).toHaveLength(1);
    const second = await list({ ...args, cursor: first.nextCursor });
    expect(second.nextCursor).toBeUndefined();
    const items = [...first.items, ...second.items];
    expect(items.map((i: any) => i.identifier)).toEqual([
      "ALP-1",
      "ALP-2",
      "ALP-4",
      "ALP-5",
    ]);
    for (const { title, match } of items) {
      expect(match.text).toContain(`zebra number${title.slice(1)}`);
    }
  });

  it("answers a query with no searchable word as before", async () => {
    const { issues, list } = await setup();
    issues.create("you", {
      project: "ALP",
      title: "T",
      description: "Some text",
    });
    expect(await list({ query: "***" })).toEqual({ items: [] });
    const blank = await list({ query: "  " });
    expect(blank).toEqual(await list({}));
    expect(blank.items[0].descriptionSnippet).toBe("Some text");
    expect(blank.items[0]).not.toHaveProperty("match");
  });
});

describe("large list_issues pages", () => {
  async function many(n: number) {
    const s = await setup();
    for (let i = 1; i <= n; i++) {
      s.issues.create("you", {
        project: "ALP",
        title: `T${i}`,
        description: "a zebra",
      });
    }
    return s.list;
  }

  it("keep the snippet or match when a limit of 100 returns up to 50 items", async () => {
    const list = await many(50);
    const plain = await list({ limit: 100 });
    expect(plain.items).toHaveLength(50);
    expect(plain.items[0].descriptionSnippet).toBe("a zebra");
    const found = await list({ limit: 100, query: "zebra" });
    expect(found.items[0].match).toEqual({ in: "issue", text: "a zebra" });
  });

  it("drop the snippet and match when more than 50 items come back", async () => {
    const list = await many(51);
    for (const query of [undefined, "zebra"]) {
      const { items } = await list({ limit: 100, query });
      expect(items).toHaveLength(51);
      for (const item of items) {
        expect(item).not.toHaveProperty("descriptionSnippet");
        expect(item).not.toHaveProperty("match");
      }
    }
  });
});
