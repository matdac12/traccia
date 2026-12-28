import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import {
  createMcpServer,
  MCP_PROFILES,
  type McpProfile,
} from "../src/mcp/server.js";
import { createTestDb } from "../test/helpers/test-db.js";

/** What a successful call returns. Tools declare no output schema, so this is written by hand. */
export const RETURNS: Record<string, string> = {
  list_issues:
    "`{ items, nextCursor? }`; `nextCursor` appears only while more pages remain. Each item is a compact issue: `identifier`, `title`, `status`, `priority`, `assignee`, `labels`, `project`, `milestone`, `parent`, `estimate`, `updatedAt`, `descriptionSnippet`, `deleted`, `blockedBy` (identifiers of live, unresolved blockers). Empty fields are omitted, so an item without `blockedBy` has no open blocker and one without `priority` has none (0). With a `query` that has a searchable word, each item carries `match` instead of `descriptionSnippet`: `{ in, text }`, where `in` is `issue` (title or description) or `comment` and `text` is the fragment around the hit in the best-ranked of the issue's texts (at most about 120 characters). A `query` of only spaces counts as none, so items keep `descriptionSnippet`; one of only punctuation matches nothing. When more than 50 items come back, no item carries `descriptionSnippet` or `match`.",
  get_issue:
    "Pass exactly one of `id` or `ids`. With `id`: a compact issue with the full `description` (no snippet), plus `createdBy`, `createdAt`, `startedAt`, `completedAt`, `canceledAt` and the requested `include` sections, each omitted when empty: `comments`, `attachments`, `children` (each `{ identifier, title, status, priority? }`; `get_issue` a child for the rest), `relations` (`{ blockedBy?, blocks?, related? }`, only the non-empty lists, each item `{ identifier, title, status }`), `activity`. With `comments`: `commentCount` (all live comments) and one page of `comments`, by default the 3 newest, listed oldest first; each comment is `id`, `body`, `actor`, `parentId` (set on replies), `createdAt`, `updatedAt` (only when it differs from `createdAt`: after an edit, or a delete and restore of the issue), `attachments`. `commentsNextCursor` appears while older comments remain: pass it as `commentsCursor` for the comments before that page (any `commentsLimit`; comments added meanwhile never shift it). Deleted comments are not returned. With `ids` (up to 20): `{ items, notFound? }`, each item in that shape for the requested `include` sections (default `relations` and `children` only), the comment page applying to each item. Ids match case-insensitively; a repeated id, or an identifier and the id of the same issue, comes back once. `notFound` lists the unknown or deleted ids as given. `brief` (default with more than 5 `ids`; `brief: false` turns it off) cuts the description to about 500 characters and, when `comments` is included, returns only the newest comment, cut the same way; an explicit `commentsLimit` or `commentsCursor` still picks the comments. It also leaves out `createdBy`, `createdAt`, `startedAt`, `completedAt` and `canceledAt`, lists each of `relations` as plain identifiers and, with `relations` included, names the unresolved blockers in a top-level `blockedBy`. A cut text ends in `…` and comes with `descriptionTruncated: true` (`bodyTruncated: true` on a comment): read that issue with `id` for the whole text.",
  save_issue:
    "A compact ack: `{ identifier, status, updatedAt, commentId? }` (`commentId` when `comment` was given). It does not echo what you sent; read the issue back with `get_issue`. The fields, sets, deltas and comment of one call commit together or not at all. Every successful update moves `updatedAt` forward (by at least 1 ms), so the returned value is the `expectedUpdatedAt` for your next edit.",
  batch_update_issues:
    "`{ items }` in input order, each the compact ack of `save_issue`: `{ identifier, status, updatedAt, commentId? }`. An item takes `id` (required) and every field `save_issue` accepts on an update, with the same meaning; items are applied in input order, so a later one sees the earlier ones. All items commit together or not at all. A failure tied to one item starts with `items[i] (ABC-123)`; an input-schema error gives the field path. The same issue twice in one call is refused. Every `expectedUpdatedAt` is compared with the issue as it was before the call.",
  batch_create_issues:
    "`{ items }` in input order (identifiers are allocated parents first, otherwise in input order). Each item is a compact ack: `{ ref?, identifier, status, updatedAt, commentId? }` (`ref` when given, `commentId` when `comment` was given). Each item takes at most 50 entries in each of `labels`, `blockedBy`, `blocks` and `related`, repeats included; a repeated entry is applied once. A non-ref reference must name an issue that existed before the call. On any failure nothing is created and no identifier is used up. A failure tied to one item starts with `items[i]` (plus `(ref '...')` when it has one). Failures that span items do not: a duplicate ref names both indexes, a parent cycle names the refs in the loop, and an input-schema error gives the field path.",
  save_comment:
    "`{ id, updatedAt }`. The comment itself is read through `get_issue`.",
  create_attachment:
    "`{ id, filename, mimeType, sizeBytes, url, markdown }`. Paste `markdown` into a comment or description.",
  get_attachment:
    "Metadata `{ id, issueId, commentId, filename, mimeType, sizeBytes, url, createdAt }` (`commentId` is null for an attachment on the issue itself), plus the image itself as image content when `includeContent` is true and the file is an image under 2 MB.",
  list_projects:
    "`{ items, nextCursor? }`. Each project: `id`, `key`, `name`, `status`, `issueCounts` (per status), `deleted`.",
  get_project:
    "A project (as in `list_projects`) plus `description`, `createdAt`, `updatedAt`, and the `include` sections (default all three, each omitted when empty): `milestones` (as in `list_milestones` but without `project`) with progress, and `description` only for milestones with open issues or none yet (canceled issues do not count; a finished one, with all its other issues done, shows no `description` or `targetDate`: read them with `list_milestones`); `memories`, the 50 most recently updated active ones (not deleted, not superseded by a live memory) as `{ id, title, tags, updatedAt }`; `documents`, the 50 most recently updated live ones as `{ id, filename, mimeType, sizeBytes, description, updatedAt }`. Nothing flags a section cut at 50. Page `list_memories` or `list_documents` to see the rest.",
  save_project:
    "`{ id, key, updatedAt }`. Read the project with `get_project`.",
  list_milestones:
    "`{ items, nextCursor? }`. Each milestone: `id`, `project` (name), `name`, `description`, `targetDate`, `progress` (`{ done, total }`), `deleted`.",
  save_milestone:
    "`{ id, updatedAt }`. Read milestones with `list_milestones`.",
  list_issue_labels:
    "`{ items }`. Each label: `id`, `name`, `color`, `project` (name, absent for global labels).",
  save_issue_label: "The saved label (as in `list_issue_labels`).",
  list_memories:
    "`{ items, nextCursor? }`. Each memory: `id`, `project` (key), `title`, `bodySnippet` (absent for an empty body), `tags`, `supersededBy`, `createdBy`, `createdAt`, `updatedAt`, `deleted`. A memory counts as superseded only while its replacement is live: if the replacement is deleted, the old memory shows again. `query` matches words (any order, last word a prefix); with `includeDeleted` it is a plain substring match instead.",
  get_memory:
    "Pass exactly one of `id` or `ids`. With `id`: a memory with the full markdown `body` (fields as in `list_memories`), returned even when superseded. With `ids` (up to 20): `{ items, notFound? }`, each item in that shape, in first-seen order. Ids match case-insensitively and a repeated id comes back once; `notFound` lists the unknown or deleted ids as given.",
  save_memory:
    "`{ id, updatedAt }`; `updatedAt` is the `expectedUpdatedAt` for your next edit. `bodyEdits` follow the rules of `save_issue`'s `descriptionEdits` (1 to 20, applied in order to the stored body, each `oldText` matching exactly once, or nothing is saved). Read the memory with `get_memory`.",
  list_documents:
    "`{ items, nextCursor? }`. Each document: `id`, `project` (key), `filename`, `mimeType`, `sizeBytes`, `description`, `url`, `createdBy`, `createdAt`, `updatedAt`, `deleted`. `query` matches words in the filename or description; with `includeDeleted` it is a plain substring match instead.",
  get_document:
    "The document metadata (as in `list_documents`). Text types (text/markdown, text/plain, application/json) add `content`: up to `limit` chars from `offset`, with `truncated`, `totalChars` and `nextOffset` while more remains (`totalChars` alone on a final chunk past offset 0). Offsets count UTF-16 code units, and a chunk never splits a surrogate pair, so following `nextOffset` keeps emoji whole. Images under 2 MB add an MCP image content block. `includeContent: false` returns metadata only.",
  create_document:
    "`{ id, filename, url, markdown, updatedAt }`: `filename` as stored, and `markdown` a snippet to paste into an issue or comment. Read the rest with `get_document`.",
  update_document:
    "`{ id, updatedAt }`; the `id` and `url` stay the same. `content` and `contentEdits` are refused for binary types. `contentEdits` follow the rules of `save_issue`'s `descriptionEdits` (1 to 20, applied in order to the stored text, each `oldText` matching exactly once, or nothing is saved). Every successful update moves `updatedAt` forward (by at least 1 ms), so the returned value is the `expectedUpdatedAt` for your next edit.",
  restore:
    "`{ type, id, batch, counts }`: everything deleted in the same action comes back. `counts` has only the non-zero kinds, e.g. `{ issues: 1, comments: 2 }`.",
  delete:
    "Soft delete: `{ type, id, batch, counts, title, identifier? }`. Purge: `{ type, id, counts, failedFiles? }`. `counts` has only the non-zero kinds. A purge must follow a soft delete; a refused purge changes nothing.",
};

export const DOC_COMMAND = "pnpm docs:tools";

/** Lists the tools exactly as an agent on `profile` sees them, from a server over an empty in-memory database. */
export async function listTools(profile: McpProfile = "full"): Promise<Tool[]> {
  const config = loadConfig({ BASE_URL: "http://localhost:8787" });
  const { db } = createTestDb();
  const logger = createLogger(config.logLevel, () => {});
  const server = createMcpServer(
    { container: { config, db, logger }, actor: "agent" },
    { attachments: {} as never },
    profile,
  );
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "docs", version: "0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
    await server.close();
  }
}

type Schema = {
  type?: string;
  enum?: unknown[];
  anyOf?: Schema[];
  items?: Schema;
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
};

function typeOf(s: Schema): string {
  if (s.enum) return s.enum.map((v) => `\`${String(v)}\``).join(" \\| ");
  if (s.anyOf) return [...new Set(s.anyOf.map(typeOf))].join(" \\| ");
  if (s.type === "array") return `${s.items ? typeOf(s.items) : "any"}[]`;
  return s.type ?? "any";
}

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");

function describeArgs(tool: Tool): string {
  const schema = tool.inputSchema as Schema;
  const props = Object.entries(schema.properties ?? {});
  if (props.length === 0) return "No arguments.\n";
  const required = new Set(schema.required);
  const rows = props.map(([name, s]) => {
    const desc =
      s.description ?? s.anyOf?.find((a) => a.description)?.description;
    return `| \`${name}\` | ${typeOf(s)} | ${required.has(name) ? "yes" : "no"} | ${cell(desc ?? "")} |`;
  });
  return [
    "| Argument | Type | Required | Description |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

/** Tool names served by each profile. */
export type ProfileTools = Record<McpProfile, string[]>;

export function renderToolDocs(tools: Tool[], profiles: ProfileTools): string {
  const names = tools.map((t) => t.name);
  const missing = names.filter((n) => !(n in RETURNS));
  const extra = Object.keys(RETURNS).filter((n) => !names.includes(n));
  if (missing.length || extra.length) {
    throw new Error(
      `RETURNS in apps/api/scripts/mcp-tools-doc.ts is out of sync with the tools. Missing: ${missing.join(", ") || "none"}. Unknown: ${extra.join(", ") || "none"}.`,
    );
  }
  const lines = [
    "# MCP tools",
    "",
    `<!-- Generated by \`${DOC_COMMAND}\` from the tool definitions. Do not edit by hand. -->`,
    "",
    `Traccia exposes ${tools.length} tools over MCP. Every tool call is attributed to the actor of the token that made it; the actor is never a tool argument. See [agent-setup.md](agent-setup.md) to connect and [agent-snippet.md](agent-snippet.md) for the workflow agents should follow.`,
    "",
    "Failures come back as an `isError` result with a message you can act on. Successful results are compact JSON (text content plus identical `structuredContent`); null, empty and empty-array fields are omitted. An argument a tool does not take is refused and nothing changes; the message names the field to use for common mix-ups (`parent` for `parentId`, `state` for `status`, `issue` for `issueId`) or lists the tool's arguments.",
    "",
    "## Profiles",
    "",
    "A profile in the MCP URL narrows the tool list, so an agent pays for fewer tool definitions in its context. Tools outside the profile are unknown to that connection, and calling one fails like any unknown tool. An unknown profile is refused with `400 validation_error`. The server instructions sent on `initialize` mention only the tools the profile serves.",
    "",
    `- \`/mcp\` or \`/mcp?profile=full\`: all ${profiles.full.length} tools.`,
    `- \`/mcp?profile=worker\`: \`worker\` (${profiles.worker.length} tools), the read-only tools plus the everyday writes: ${inlineList(profiles.worker.filter((n) => !profiles.readonly.includes(n)))}. Not served: ${inlineList(profiles.full.filter((n) => !profiles.worker.includes(n)))}.`,
    `- \`/mcp?profile=readonly\`: \`readonly\` (${profiles.readonly.length} tools), only the tools that change nothing.`,
    "",
    "Each tool below names the profiles that serve it.",
    "",
    "## Index",
    "",
    ...tools.map((t) => `- [\`${t.name}\`](#${t.name})`),
    "",
  ];
  for (const tool of tools) {
    lines.push(
      `## ${tool.name}`,
      "",
      tool.description ?? "",
      "",
      describeArgs(tool),
      `**Returns:** ${RETURNS[tool.name]}`,
      "",
      `**Profiles:** ${MCP_PROFILES.filter((p) => profiles[p].includes(tool.name)).join(", ")}`,
      "",
    );
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

const inlineList = (names: string[]) => names.map((n) => `\`${n}\``).join(", ");

export async function generateToolDocs(): Promise<string> {
  const names = async (p: McpProfile) =>
    (await listTools(p)).map((t) => t.name);
  const tools = await listTools();
  return renderToolDocs(tools, {
    full: tools.map((t) => t.name),
    worker: await names("worker"),
    readonly: await names("readonly"),
  });
}
