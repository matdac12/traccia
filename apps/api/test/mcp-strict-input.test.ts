import { afterEach, describe, expect, it } from "vitest";
import { call, startMcp } from "./helpers/mcp-client.js";

// Every MCP tool refuses argument names it does not know instead of
// silently dropping them (zod's default strip), and hints the usual
// mix-ups (TRC-212). A refusal changes nothing.

let app: Awaited<ReturnType<typeof startMcp>>;
afterEach(async () => {
  await app.close();
});

async function setup() {
  app = await startMcp();
  app.services.projects.create("you", { name: "Alpha", key: "ALP" });
  const agent = await app.connect("agent");
  await call(agent, "save_issue", { project: "ALP", title: "Parent" });
  await call(agent, "save_issue", { project: "ALP", title: "Child" });
  return agent;
}

describe("strict tool input", () => {
  it("save_issue refuses `parent`, points at parentId, and changes nothing", async () => {
    const agent = await setup();
    const before = await call(agent, "get_issue", { id: "ALP-2" });
    const res = await call(agent, "save_issue", {
      id: "ALP-2",
      parent: "ALP-1",
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("'parent'");
    expect(res.text).toContain("parentId");
    const after = await call(agent, "get_issue", { id: "ALP-2" });
    expect(after.data).toEqual(before.data);
  });

  it("save_issue refuses `state`, points at status, and changes nothing", async () => {
    const agent = await setup();
    const res = await call(agent, "save_issue", {
      id: "ALP-1",
      state: "Done",
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("'state'");
    expect(res.text).toContain("status");
    const after = await call(agent, "get_issue", { id: "ALP-1" });
    expect(after.data.status).toBe("backlog");
  });

  it("save_comment refuses `issue`, points at issueId, and adds no comment", async () => {
    const agent = await setup();
    const res = await call(agent, "save_comment", {
      issue: "ALP-1",
      body: "hello",
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("'issue'");
    expect(res.text).toContain("issueId");
    const after = await call(agent, "get_issue", { id: "ALP-1" });
    expect(after.data.commentCount ?? 0).toBe(0);
  });

  it("names the tool's real fields for a key with no hint", async () => {
    const agent = await setup();
    const res = await call(agent, "get_issue", {
      id: "ALP-1",
      bogusField: 1,
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("'bogusField'");
    expect(res.text).toContain("commentsLimit");
  });

  it("does not hint a field the tool lacks (get_memory has no status)", async () => {
    const agent = await setup();
    const res = await call(agent, "get_memory", { id: "x", state: "x" });
    expect(res.isError).toBe(true);
    expect(res.text).not.toContain("use 'status'");
  });

  it("refuses an unknown key inside a descriptionEdits item", async () => {
    const agent = await setup();
    await call(agent, "save_issue", { id: "ALP-1", description: "a a" });
    const res = await call(agent, "save_issue", {
      id: "ALP-1",
      descriptionEdits: [{ oldText: "a", newText: "b", replaceAll: true }],
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("replaceAll");
    const after = await call(agent, "get_issue", { id: "ALP-1" });
    expect(after.data.description).toBe("a a");
  });

  it("hints the field inside a batch_create_issues item too", async () => {
    const agent = await setup();
    const res = await call(agent, "batch_create_issues", {
      items: [{ project: "ALP", title: "C", parent: "ALP-1" }],
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("'parent' (use 'parentId')");
    expect(res.text).toContain("at items[0]");
  });

  it("lists a descriptionEdits item's fields for an unknown key", async () => {
    const agent = await setup();
    const res = await call(agent, "save_issue", {
      id: "ALP-1",
      descriptionEdits: [{ old: "a", newText: "b" }],
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Unknown field 'old'");
    expect(res.text).toContain("Fields: oldText, newText.");
  });

  // Names every object inherits must not pass for a special refusal (TRC-217).
  it.each(["toString", "constructor"])(
    "lists the fields for an unknown key named `%s`",
    async (name) => {
      const agent = await setup();
      const res = await call(agent, "get_issue", { id: "ALP-1", [name]: 1 });
      expect(res.isError).toBe(true);
      expect(res.text).toContain(
        `Unknown field '${name}'; nothing was changed. Fields: `,
      );
      expect(res.text).toContain("commentsLimit");
    },
  );

  it("every tool refuses an unknown field", async () => {
    const agent = await setup();
    const { tools } = await agent.listTools();
    expect(tools).toHaveLength(23);
    for (const tool of tools) {
      const res = await call(agent, tool.name, { bogusField: true });
      expect(res.isError, tool.name).toBe(true);
      expect(res.text, tool.name).toContain("'bogusField'");
    }
  });

  it("keeps tools/list free of a top-level additionalProperties", async () => {
    const agent = await setup();
    const { tools } = await agent.listTools();
    for (const tool of tools) {
      expect(tool.inputSchema, tool.name).not.toHaveProperty(
        "additionalProperties",
      );
    }
  });
});
