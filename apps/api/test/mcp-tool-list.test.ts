import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { createToken } from "../src/service/tokens.js";
import { createTestApp } from "./helpers/test-app.js";

/**
 * Spec Appendix A.8 plus `batch_create_issues` (agent-first MCP §5), after
 * the lean pass (TRC-209): one `delete` replaces the seven `delete_*` tools,
 * `get_issue` pages comments (no `list_comments`) and reads many with `ids`
 * (no `get_issues`), and `whoami` is gone.
 */
const SPEC_TOOLS = [
  "batch_create_issues",
  "batch_update_issues",
  "list_projects",
  "get_project",
  "save_project",
  "list_milestones",
  "save_milestone",
  "list_issues",
  "get_issue",
  "save_issue",
  "save_comment",
  "list_issue_labels",
  "save_issue_label",
  "create_attachment",
  "get_attachment",
  "list_memories",
  "get_memory",
  "save_memory",
  "list_documents",
  "get_document",
  "create_document",
  "update_document",
  "delete",
  "restore",
];

/**
 * Size of the `tools/list` HTTP response in bytes, paid in every agent's
 * context. Measured by POSTing initialize then tools/list to /mcp. The
 * budget is the measured size plus ~3% margin; raise it deliberately in the
 * PR that adds tools or text (TRC-123 cut it from 15454; TRC-129 added the nine memory/document tools, 11964 -> 16814;
 * TRC-197 added explicit annotations on every tool, 16814 -> 19959;
 * TRC-199 added memory supersededBy/includeSuperseded, 20279 -> 20535;
 * TRC-200 added save_issue `comment` and the eight add/remove set fields, 20535 -> 21248;
 * TRC-201 added get_document offset/limit/includeContent and update_document content, 21248 -> 21890;
 * TRC-202 added batch_create_issues and get_issues, 21890 -> 24371;
 * TRC-203 added get_project `include` and the briefing description, 24371 -> 24658;
 * TRC-207 added save_issue `descriptionEdits`, 24658 -> 25058;
 * TRC-209 lowered it: one `delete` replaced the seven `delete_*` tools, 25058 -> 22184;
 * `whoami` removed, 22184 -> 21927; `list_comments` folded into get_issue
 * comment paging, 21927 -> 21530; `get_issues` merged into get_issue `ids`,
 * 21530 -> 21065; TRC-211 get_project names its milestone rule, 21065 -> 21092;
 * TRC-212 lowered it: no per-tool `$schema` or safe-integer bounds, no
 * get_project `includeMilestones`, a shorter status help, 21092 -> 19502;
 * then list_issues' "Default 25.", get_memory `ids` and strict
 * descriptionEdits items, 19502 -> 19748;
 * TRC-220 added update_document `contentEdits` and save_memory `bodyEdits`, 19748 -> 20372;
 * then `batch_update_issues`, whose item fields carry no descriptions, 20372 -> 22375;
 * then get_issue `brief` and list_issues' snippet limit, 22375 -> 22585).
 *
 * `worker` and `readonly` (`/mcp?profile=`) get their own budgets, measured
 * the same way (TRC-204). They catch description growth within a profile;
 * the exact tool sets are pinned in mcp-profiles.test.ts. TRC-207: worker
 * 18438 -> 18838. TRC-209 (`whoami` removed): worker 18838 -> 18581,
 * readonly 10017 -> 9760; `list_comments` removed: worker 18581 -> 18184,
 * readonly 9760 -> 9363; `get_issues` merged: worker 18184 -> 17719,
 * readonly 9363 -> 8898. TRC-211: worker 17719 -> 17746, readonly 8898 -> 8925.
 * TRC-212 (same steps as full): worker 17746 -> 16416 -> 16662, readonly
 * 8925 -> 8155 -> 8371. TRC-220: partial edits, worker 16662 -> 17286;
 * `batch_update_issues`, worker 17286 -> 19289; `brief`, worker 19289 -> 19499,
 * readonly 8371 -> 8581. TRC-223 (`match`, brief relations, when to call
 * get_project): +129 in every profile, full 22585 -> 22714, worker 19499 ->
 * 19628, readonly 8581 -> 8710.
 */
const SIZE_BASELINE_BYTES = {
  full: 22714,
  worker: 19628,
  readonly: 8710,
} as const;
const maxBytes = (baseline: number) => Math.ceil(baseline * 1.03);

let server: ReturnType<typeof serve> | undefined;
let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  server?.close();
});

async function listTools() {
  const t = createTestApp();
  const port = await new Promise<number>((resolve) => {
    server = serve(
      { fetch: t.app.fetch, port: 0, hostname: "127.0.0.1" },
      (info: AddressInfo) => resolve(info.port),
    );
  });
  const { token } = createToken(t.db, { name: "agent", actor: "agent" });
  client = new Client({ name: "snapshot", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  const { tools } = await client.listTools();
  return [...tools].sort((a, b) => a.name.localeCompare(b.name));
}

describe("MCP tool list", () => {
  it("registers exactly the lean A.8 tools (no whoami)", async () => {
    const names = (await listTools()).map((t) => t.name);
    expect(names).toEqual([...SPEC_TOOLS].sort());
    // Deliberately absent: Linear's teams/users/cycles tools and any label delete.
    expect(names.filter((n) => /team|user|cycle/.test(n))).toEqual([]);
    expect(names).not.toContain("delete_issue_label");
  });

  it("matches the checked-in snapshot of names, descriptions and schemas", async () => {
    const tools = await listTools();
    await expect(JSON.stringify(tools, null, 2) + "\n").toMatchFileSnapshot(
      "./__snapshots__/mcp-tools.json",
    );
  });

  it("sends no per-tool $schema and no JS safe-integer bounds", async () => {
    const json = JSON.stringify(await listTools());
    expect(json).not.toContain('"$schema"');
    expect(json).not.toContain("9007199254740991");
  });

  it("registers 24 tools in total", async () => {
    expect(await listTools()).toHaveLength(24);
  });

  it.each(Object.entries(SIZE_BASELINE_BYTES))(
    "stays within the context size budget for profile=%s",
    async (profile, baseline) => {
      const t = createTestApp();
      const { token } = createToken(t.db, { name: "agent", actor: "agent" });
      const query = profile === "full" ? "" : `?profile=${profile}`;
      const post = (body: unknown) =>
        t.app.request(`/mcp${query}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(body),
        });
      await post({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "size", version: "0" },
        },
      });
      const text = await (
        await post({ jsonrpc: "2.0", id: 2, method: "tools/list" })
      ).text();
      const size = Buffer.byteLength(text);
      expect(
        size,
        `tools/list (profile=${profile}) is ${size} bytes; baseline ${baseline}. Trim descriptions or bump SIZE_BASELINE_BYTES.${profile} deliberately.`,
      ).toBeLessThanOrEqual(maxBytes(baseline));
    },
  );
});
