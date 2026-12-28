import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  MCP_SERVER_INSTRUCTIONS,
  mcpServerInstructions,
} from "../src/mcp/server.js";
import { createToken } from "../src/service/tokens.js";
import { createTestApp } from "./helpers/test-app.js";

const READ = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const CREATE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
const IDEMPOTENT_WRITE = { ...CREATE, idempotentHint: true };
const DELETE = { ...CREATE, destructiveHint: true };

/** Spec §2.1: every registered tool. */
const EXPECTED_ANNOTATIONS: Record<string, typeof READ> = {
  list_issues: READ,
  get_issue: READ,
  get_attachment: READ,
  list_memories: READ,
  get_memory: READ,
  list_documents: READ,
  get_document: READ,
  list_projects: READ,
  get_project: READ,
  list_milestones: READ,
  list_issue_labels: READ,
  save_issue: CREATE,
  batch_create_issues: CREATE,
  batch_update_issues: CREATE,
  save_comment: CREATE,
  create_attachment: CREATE,
  save_memory: CREATE,
  create_document: CREATE,
  // Not idempotent since contentEdits: a repeat can apply the edit twice.
  update_document: CREATE,
  save_project: CREATE,
  save_milestone: CREATE,
  save_issue_label: CREATE,
  restore: IDEMPOTENT_WRITE,
  delete: DELETE,
};

/**
 * Spec §2.3 `readonly`: the 11 tools with `readOnlyHint: true`. The server
 * admits every such tool on its own; spelling the list out makes a new read
 * tool fail these tests until it is added here on purpose.
 */
const READONLY_TOOLS = [
  "get_attachment",
  "get_document",
  "get_issue",
  "get_memory",
  "get_project",
  "list_documents",
  "list_issue_labels",
  "list_issues",
  "list_memories",
  "list_milestones",
  "list_projects",
];

/** Spec §2.3 `worker`: the 11 readonly tools plus the 8 everyday writes. */
const WORKER_TOOLS = [
  ...READONLY_TOOLS,
  "batch_create_issues",
  "batch_update_issues",
  "create_attachment",
  "create_document",
  "save_comment",
  "save_issue",
  "save_memory",
  "update_document",
].sort();

let server: ReturnType<typeof serve> | undefined;
let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  client = undefined;
  server?.close();
  server = undefined;
});

/** Connects an MCP client to a real HTTP server on `/mcp` plus `query`. */
async function connect(query = "") {
  const t = createTestApp();
  const port = await new Promise<number>((resolve) => {
    server = serve(
      { fetch: t.app.fetch, port: 0, hostname: "127.0.0.1" },
      (info: AddressInfo) => resolve(info.port),
    );
  });
  const { token } = createToken(t.db, { name: "agent", actor: "agent" });
  const c = new Client({ name: "profiles", version: "0" });
  await c.connect(
    new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/mcp${query}`),
      { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
    ),
  );
  client = c;
  return c;
}

async function toolNames(c: Client) {
  return (await c.listTools()).tools.map((t) => t.name);
}

describe("MCP tool annotations", () => {
  it("declares explicit annotations matching the spec table on every tool", async () => {
    const { tools } = await (await connect()).listTools();
    const actual = Object.fromEntries(
      tools.map((t) => [t.name, t.annotations]),
    );
    expect(actual).toEqual(EXPECTED_ANNOTATIONS);
  });
});

describe("MCP server instructions", () => {
  it("returns the instructions on initialize, naming the token's actor", async () => {
    const c = await connect();
    expect(c.getInstructions()).toBe(mcpServerInstructions("agent"));
    expect(c.getInstructions()).toContain("Writes are attributed to: agent.");
  });

  it("readonly instructions describe no write tool and no actor line", async () => {
    const c = await connect("?profile=readonly");
    const text = c.getInstructions() ?? "";
    expect(text).toBe(mcpServerInstructions("agent", "readonly"));
    for (const word of [
      "save_",
      "batch_create_issues",
      "create_",
      "update_document",
      "restore",
      "delete",
      "purge",
      "Writes are attributed",
    ]) {
      expect(text, word).not.toContain(word);
    }
    expect(text).toContain("get_project");
    expect(text).toContain("get_issue with ids");
  });

  it("worker instructions keep the everyday writes, not delete or restore", async () => {
    const c = await connect("?profile=worker");
    const text = c.getInstructions() ?? "";
    expect(text).toBe(mcpServerInstructions("agent", "worker"));
    expect(text).toContain("batch_create_issues");
    expect(text).toContain("batch_update_issues");
    expect(text).not.toContain("restore");
    expect(text).not.toContain("purge");
    expect(text.split("\n").at(-1)).toBe("- Writes are attributed to: agent.");
  });

  it.each(["full", "worker", "readonly"] as const)(
    "profile=%s: at most 700 characters, 300 for the opening, naming only served tools",
    async (profile) => {
      const c = await connect(`?profile=${profile}`);
      const text = c.getInstructions() ?? "";
      const opening = text.split("\n\n")[0] ?? "";
      expect(text.length).toBeLessThanOrEqual(700);
      expect(opening.length).toBeLessThanOrEqual(300);
      // The opening stands on its own: clients may copy or cut there.
      expect(opening).toMatch(/\.$/);
      expect(opening).toContain("issue key: get_issue");
      expect(opening).toContain("project: get_project");
      expect(opening).toContain('status: "open", unblockedOnly: true');
      const served = await toolNames(c);
      const named = Object.keys(EXPECTED_ANNOTATIONS).filter(
        // `delete` is also a plain word; the readonly test covers it.
        (tool) => tool !== "delete" && new RegExp(`\\b${tool}\\b`).test(text),
      );
      expect(served).toEqual(expect.arrayContaining(named));
    },
  );

  it("ends with the actor line", () => {
    const lines = mcpServerInstructions("you").split("\n");
    expect(lines.at(-1)).toBe("- Writes are attributed to: you.");
  });

  it("no longer points at whoami or get_issues", () => {
    expect(mcpServerInstructions("agent")).not.toContain("whoami");
    expect(mcpServerInstructions("agent")).not.toContain("get_issues");
  });

  it("leaves to the tool descriptions what they already say", async () => {
    const { tools } = await (await connect()).listTools();
    const save = tools.find((t) => t.name === "save_issue")?.description;
    for (const rule of ["REPLACE", "addLabels", "descriptionEdits"]) {
      expect(save, rule).toContain(rule);
      expect(MCP_SERVER_INSTRUCTIONS, rule).not.toContain(rule);
    }
  });

  it("tells profiles that write, below the opening, to guard against stale writes", () => {
    for (const profile of ["full", "worker"] as const) {
      const [opening, rest] = mcpServerInstructions("agent", profile).split(
        "\n\n",
      );
      expect(opening).not.toContain("expectedUpdatedAt");
      expect(rest).toMatch(/^- .*updatedAt.* as expectedUpdatedAt\.$/m);
    }
    expect(mcpServerInstructions("agent", "readonly")).not.toContain(
      "expectedUpdatedAt",
    );
  });

  it("keeps the label and soft-delete rules", () => {
    expect(MCP_SERVER_INSTRUCTIONS).toContain("Never invent labels");
    expect(MCP_SERVER_INSTRUCTIONS).toContain("Deletes are soft");
  });
});

describe("MCP profiles", () => {
  it("defaults to full when no profile is given", async () => {
    const all = await toolNames(await connect());
    expect([...all].sort()).toEqual(Object.keys(EXPECTED_ANNOTATIONS).sort());
  });

  it("serves the same tools in the same order for profile=full", async () => {
    const byDefault = await toolNames(await connect());
    await client?.close();
    server?.close();
    expect(await toolNames(await connect("?profile=full"))).toEqual(byDefault);
  });

  it("serves only read-only tools for profile=readonly", async () => {
    const names = await toolNames(await connect("?profile=readonly"));
    expect([...names].sort()).toEqual(READONLY_TOOLS);
    expect(names).toHaveLength(11);
  });

  it("serves exactly the tools annotated read-only for profile=readonly", () => {
    const annotatedReadOnly = Object.keys(EXPECTED_ANNOTATIONS)
      .filter((n) => EXPECTED_ANNOTATIONS[n] === READ)
      .sort();
    expect(READONLY_TOOLS).toEqual(annotatedReadOnly);
  });

  it("serves the everyday execution set for profile=worker", async () => {
    const names = await toolNames(await connect("?profile=worker"));
    expect([...names].sort()).toEqual(WORKER_TOOLS);
    expect(names).toHaveLength(19);
  });

  it("keeps the full registration order within a profile", async () => {
    const full = await toolNames(await connect());
    await client?.close();
    server?.close();
    const worker = await toolNames(await connect("?profile=worker"));
    expect(worker).toEqual(full.filter((n) => worker.includes(n)));
  });

  it.each([
    ["readonly", "save_issue"],
    ["readonly", "batch_update_issues"],
    ["readonly", "delete"],
    ["worker", "delete"],
    ["worker", "restore"],
    ["worker", "save_project"],
    ["worker", "save_milestone"],
    ["worker", "save_issue_label"],
  ])("profile=%s rejects %s as an unknown tool", async (profile, tool) => {
    const c = await connect(`?profile=${profile}`);
    const result = await c.callTool({ name: tool, arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(`Tool ${tool} not found`);
  });

  it("rejects an unknown profile with 400 validation_error", async () => {
    const t = createTestApp();
    const { token } = createToken(t.db, { name: "agent", actor: "agent" });
    const res = await t.app.request("/mcp?profile=admin", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: {
        code: "validation_error",
        message:
          "Unknown MCP profile 'admin'. Valid profiles: full, worker, readonly.",
      },
    });
  });
});
