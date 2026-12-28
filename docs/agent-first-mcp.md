# Agent-First MCP: spec

Traccia's primary users are AI coding agents connecting over MCP. This spec defines milestone **P13 Agent-First MCP**: a backwards-compatible upgrade to the MCP server and supporting service layer that cuts round-trips, eliminates full-replace footguns, surfaces dependency readiness in list calls, adds static tool profiles, and turns project memories and documents into a fast 1-call briefing.

- Terms: [`GLOSSARY.md`](../GLOSSARY.md).
- Related ADRs: [ADR 0003](adr/0003-two-actors-plain-column.md) (two actors kept), [ADR 0006](adr/0006-one-service-layer-stateless-mcp-on-hono.md) (thin MCP over one service layer), [ADR 0014](adr/0014-project-documentation-memories-and-documents.md) (amended for in-place text document updates).
- Build order: milestone **P13 Agent-First MCP**, issues numbered `01` to `08` (§8).
- Status: implemented. [mcp-tools.md](mcp-tools.md) is generated from the shipped tools and is the reference for their current behavior.

## 1. Scope

In scope:

- MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) on every tool.
- Concise MCP server `instructions` returned on `initialize`.
- Opt-in static MCP profiles via query parameter (`/mcp?profile=full|worker|readonly`).
- Decision-ready `list_issues`: unresolved `blockedBy` identifiers, `status: "open"`, `unblockedOnly`, `order`, case-insensitive milestone filter, no null `nextCursor`.
- Atomic `comment` and safe delta edits (`addLabels`/`removeLabels`, `addBlockedBy`/`removeBlockedBy`, `addBlocks`/`removeBlocks`, `addRelated`/`removeRelated`) on `save_issue`.
- Batch operations: `batch_create_issues` (with local symbolic refs) and `get_issues`.
- Knowledge layer upgrades: FTS5 search on memories and documents, `supersededBy` on memories (migration `0006_memory_superseded.sql`), chunked reads + inline images on `get_document`, in-place UTF-8 text updates on `update_document`, and 1-call project briefings on `get_project`.
- Small MCP papercuts: `list_milestones` descriptions, `list_comments` ordering, and `save_project` duplicate-key hint.
- Regenerated `docs/mcp-tools.md`, updated `docs/agent-snippet.md`, updated snapshots and size budgets.

Out of scope:

- Dashboard web UI changes (no new UI for superseded memories or documents).
- Desktop app changes.
- Changing the two-actor attribution model (`you` / `agent`, ADR 0003).
- Workspace-global memories (memories stay project-scoped per ADR 0014).
- MCP tools for Personal Space To-dos (ADR 0017).

## 2. Protocol foundation

### 2.1 MCP tool annotations

Every registered tool declares explicit MCP `annotations` (`ToolAnnotations` from `@modelcontextprotocol/sdk`). All Traccia operations are confined to the private tracker, so every tool sets `openWorldHint: false`.

| Tools | `readOnlyHint` | `destructiveHint` | `idempotentHint` | `openWorldHint` |
| --- | --- | --- | --- | --- |
| `whoami`, `list_issues`, `get_issue`, `get_issues`, `list_comments`, `get_attachment`, `list_memories`, `get_memory`, `list_documents`, `get_document`, `list_projects`, `get_project`, `list_milestones`, `list_issue_labels` | `true` | `false` | `true` | `false` |
| `save_issue`, `save_comment`, `create_attachment`, `save_memory`, `create_document`, `batch_create_issues`, `save_project`, `save_milestone`, `save_issue_label` | `false` | `false` | `false` | `false` |
| `update_document`, `restore` | `false` | `false` | `true` | `false` |
| `delete_issue`, `delete_comment`, `delete_attachment`, `delete_memory`, `delete_document`, `delete_project`, `delete_milestone` | `false` | `true` | `false` | `false` |

Rules:

- Update `defineTool` in `apps/api/src/mcp/tools/helpers.ts` to accept `annotations` (required, not optional, so future tools cannot omit them) and pass them through to `server.registerTool(name, { description, inputSchema, annotations }, handler)`.
- Tools registered directly via `server.registerTool` (`whoami`, `issues.ts`, `comments.ts`, `attachments.ts`, `issues-batch.ts`) must also pass `annotations`.
- Never mark create-capable tools (`save_*`, `create_*`, `batch_create_issues`) as `idempotentHint: true`, because retrying a create without an `id` creates a duplicate row.

### 2.2 Server instructions

Pass `instructions` to `new McpServer({ name: "traccia", version: pkg.version }, { instructions })` in `apps/api/src/mcp/server.ts`.

Requirements:

- Total length at most **700 characters**, the opening paragraph at most **300** and self-contained (some clients copy it into every tool's description), for every profile. Originally 1,500 and 512; see [Leaner reads](#leaner-reads).
- Only what helps choose the right call and what no tool description says:
  - given an issue key, `get_issue` directly; starting on a project, `get_project`; ready work, `list_issues` with `status: "open"` and `unblockedOnly: true`;
  - several issues at once: `get_issue` with `ids`, `batch_create_issues`, `batch_update_issues`;
  - never invent labels; pass `expectedUpdatedAt` on issues others may be changing; durable knowledge goes in `save_memory`; deletes are soft (`full` only); the actor line.
- Keep `instructions` in a named exported constant `MCP_SERVER_INSTRUCTIONS` so tests assert its length and presence on `initialize`.

### 2.3 Static MCP profiles

`POST /mcp` accepts an optional query parameter `profile`:

- `full` (default when `profile` is omitted): all 32 tools.
- `readonly`: read-only tools only (**14 tools**, every tool with `readOnlyHint: true`): `whoami`, `list_projects`, `get_project`, `list_milestones`, `list_issues`, `get_issue`, `get_issues`, `list_comments`, `list_issue_labels`, `get_attachment`, `list_memories`, `get_memory`, `list_documents`, `get_document`.
- `worker`: everyday execution set (**21 tools**): all 14 `readonly` tools plus `save_issue`, `batch_create_issues`, `save_comment`, `create_attachment`, `save_memory`, `create_document`, `update_document`. Excludes all `delete_*`, `restore`, `save_project`, `save_milestone`, and `save_issue_label`.

Rules:

- Profile selection is purely static per request URL (independent of connection state or prior calls) and preserves deterministic tool registration order.
- An unknown `profile` query value returns HTTP `400` with the standard error body `{ error: { code: "validation_error", message: "Unknown MCP profile '...'. Valid profiles: full, worker, readonly." } }` before constructing the MCP server.
- Calling a tool not included in the active profile is rejected by the MCP SDK as an unknown tool, enforcing the boundary server-side.
- `createMcpServer(ctx, deps)` takes an optional `profile?: McpProfile` (default `"full"`).
- Note on `tools/list` size: `mcp-tool-list.test.ts` checks exact tool membership and byte-size budgets for `full`, `worker`, and `readonly`.

## 3. Decision-ready reads and papercuts

### 3.1 `list_issues`

Service (`apps/api/src/service/issue-list.ts`, `packages/shared/src/issue-list-schemas.ts`) and MCP (`apps/api/src/mcp/tools/issues.ts`, `apps/api/src/mcp/tools/present.ts`):

1. **Expose `blockedBy` on compact list items:**
   - `services.issues.list(...)` already computes `unresolvedBlockers: RelatedIssue[]` in one batched SQL query.
   - `compactIssue` accepts optional `unresolvedBlockers` (or `compactIssues` reads it from `IssueListItem`) and emits `blockedBy: string[]` containing only the unresolved blocker identifiers (e.g. `["TRC-151", "TRC-152"]`), omitted when empty (via `compactObject`).
   - Full `get_issue` keeps its existing `relations: { blockedBy, blocks, related }` object and does **not** duplicate a top-level `blockedBy` field.
2. **Status alias `"open"`:**
   - In `listIssuesInputSchema`, accept `"open"` (case-insensitive) alongside the six issue statuses, alone (`status: "open"`) or in an array (`status: ["open", "done"]`).
   - Expand `"open"` to `["backlog", "todo", "in_progress", "in_review"]` and deduplicate the resulting status array.
   - Do **not** accept `"open"` in `save_issue` / `createIssueInputSchema` / `updateIssueInputSchema` (it is a filter alias, not a real status).
3. **`unblockedOnly?: boolean` filter:**
   - Add `unblockedOnly: z.boolean().optional()` to `listIssuesInputSchema` and the `list_issues` MCP input schema.
   - When `true`, add a SQL `NOT EXISTS` condition excluding issues that have any row in `issue_relations` where `blocked_id = issues.id` and the blocker issue is live (`deleted_at IS NULL`) and not in `RESOLVED_ISSUE_STATUSES` (`done`, `canceled`).
   - Works in combination with all other filters (including `status: "open"`, `project`, `milestone`, `label`, `assignee`).
4. **Expose `order?: "asc" | "desc"` in MCP `list_issues`:**
   - Already supported by `listIssuesInputSchema` (default `"desc"`). Pass it through in `apps/api/src/mcp/tools/issues.ts`.
5. **Case-insensitive milestone filter:**
   - In `resolveMilestoneIds` (`apps/api/src/service/issue-list.ts`), match `sql\`lower(${milestones.name}) = ${ref.toLowerCase()}\`` alongside `eq(milestones.id, ref)` so `list_issues` matches `save_issue`'s case-insensitivity.
6. **Omit null `nextCursor`:**
   - Wrap the `list_issues` return object with `compactObject` (keeping `items` even when empty, like `withItems` in `helpers.ts`), so `nextCursor` is omitted when there is no next page.

### 3.2 `list_milestones`

- In `apps/api/src/mcp/tools/milestones.ts`, pass `{ withDescription: true }` to `milestoneView(...)` so `list_milestones` returns each milestone's full `description`, matching `get_project`.

### 3.3 `list_comments`

- Add `order: z.enum(["asc", "desc"]).optional()` to `list_comments` (default `"asc"` for full backwards compatibility).
- When `order === "desc"`, reverse the top-level comment threads (newest thread first) while keeping each thread's `replies` oldest-first immediately after their parent.
- Omit `nextCursor` when null (matching `docs/mcp-tools.md`).

### 3.4 `save_project` duplicate-key hint

- In `apps/api/src/mcp/tools/projects.ts`, when `id` is omitted and `fields.key` matches an existing live project, throw `ServiceError("conflict", ...)` with a message that names the existing project and tells the caller how to update it:
  `Project with key '${existing.key}' already exists ('${existing.name}'). Pass id: '${existing.key}' to update it.`

## 4. Atomic transition + comment and delta edits on `save_issue`

### 4.1 Optional `comment` on `save_issue`

- Extract a transaction helper `createCommentTx(tx, actor, issueId, input)` in `apps/api/src/service/comments.ts` (used by both `comments.create` and `save_issue`).
- Add optional `comment: z.string().trim().min(1).optional().describe("Optional markdown comment added atomically with this save.")` to `save_issue`.
- **On create (no `id`):** create the issue, attach labels/relations, and call `createCommentTx(tx, actor, created.id, { body: comment })` inside a **single `ctx.write` transaction** (refactor `createIssue` so issue creation + labels + relations + comment are one atomic transaction, never two separate writes).
- **On update (with `id`):** pass the comment creation into the `services.issues.update` transaction hook so `expectedUpdatedAt` is checked first and field updates + labels + relations + comment commit or roll back together. Updating an issue with *only* `id` and `comment` (plus optional `expectedUpdatedAt`) succeeds and bumps `updatedAt`.
- **Return value:** when `comment` was provided, include `commentId: string` on the returned object from `save_issue`.

### 4.2 Delta labels and relations on `save_issue`

Add optional array fields to `save_issue`:

- `addLabels?: string[]`, `removeLabels?: string[]`
- `addBlockedBy?: string[]`, `removeBlockedBy?: string[]`
- `addBlocks?: string[]`, `removeBlocks?: string[]`
- `addRelated?: string[]`, `removeRelated?: string[]`

Rules:

1. **No mixing replace and delta on the same dimension:**
   - Reject with `validation_error` if `labels` is passed together with `addLabels` or `removeLabels`.
   - Same for `blockedBy` vs `addBlockedBy`/`removeBlockedBy`, `blocks` vs `addBlocks`/`removeBlocks`, and `related` vs `addRelated`/`removeRelated`.
   - Combining `add*` and `remove*` on the same dimension (e.g. `addLabels: ["in-review"], removeLabels: ["needs-triage"]`) **is** allowed.
2. **Create vs update:**
   - On create (no `id`), `remove*` fields are rejected with `validation_error` ("`removeLabels`/`removeBlockedBy`/... only apply when updating an existing issue"). `addLabels` / `addBlockedBy` / `addBlocks` / `addRelated` behave identically to `labels` / `blockedBy` / `blocks` / `related` on create.
3. **Transaction semantics:**
   - Labels: call existing `detachLabels` then `attachLabels` (`apps/api/src/service/labels.ts`) inside the `issues.update` transaction. Unknown label names fail before writing and list valid labels.
   - Relations: add `patchBlockersTx` and `patchRelatedTx` in `apps/api/src/service/relations.ts`. Always execute removals before additions so replacing/inverting a blocker direction does not falsely trip cycle detection. Self-blocks and cycles throw `validation_error` and roll back the entire update.
   - `presentSaved` returns `relations` whenever any relation replace or delta parameter was supplied.

## 5. Batch operations

Implement in a dedicated module `apps/api/src/mcp/tools/issues-batch.ts`, registered in `server.ts`.

### 5.1 `batch_create_issues`

- **Purpose:** Create up to **25 issues** (including parent/child hierarchy, labels, blocker/related DAGs, and optional initial comments) in **one atomic SQLite transaction**.
- **Input schema:**
  - `items`: non-empty array (min 1, max 25) of objects with:
    - `ref?: string` — optional caller-chosen key unique within this batch (trimmed, non-empty).
    - `project: string` (required) — key, name or id.
    - `title: string` (required).
    - `description?: string`, `status?: string`, `priority?: number | string`, `estimate?: number | null`, `assignee?: "agent" | "you" | null`, `milestone?: string | null`, `labels?: string[]`, `parentId?: string`, `blockedBy?: string[]`, `blocks?: string[]`, `related?: string[]`, `comment?: string`.
- **Resolution & validation rules (all-or-nothing):**
  1. Reject duplicate `ref` values within the batch with `validation_error`.
  2. Resolve every `project`, `milestone`, and `labels` before inserting any row.
  3. Any reference in `parentId`, `blockedBy`, `blocks`, or `related` checks the batch's `ref` map first; if not a batch `ref`, it must resolve to an existing live issue via `resolveIssue`. Unknown refs fail the entire batch with a message naming the offending item index/`ref`.
  4. **Parent ordering:** topologically sort items by intra-batch `parentId` references so every parent exists before its children are inserted. Reject parent cycles with `validation_error` and enforce the existing 3-level nesting + same-project rule (`assertValidParent`).
  5. **Relations & comments:** after all issues in the batch are inserted, attach labels (`setIssueLabels`), wire blockers (`addBlockerTx`, enforcing cycle detection across both new and existing issues) and related links (`addRelatedTx`), and insert any initial `comment` (`createCommentTx`).
- **Return shape:** `{ items }` in the **original input order**. Each item is the compact saved issue, plus `ref` (when given in input), `commentId` (when `comment` was given), and `relations` (when any relation was given on that item).

### 5.2 `get_issues`

- **Purpose:** Fetch up to **20 issues** in one round-trip without N sequential `get_issue` calls.
- **Input schema:**
  - `ids`: array of issue identifiers or ULIDs (min 1, max 20). Deduplicated case-insensitively while preserving first-seen order.
  - `include`: optional array of `ISSUE_INCLUDES` (`comments`, `attachments`, `activity`, `children`, `relations`). **Default: `["relations", "children"]`** (deliberately leaner than `get_issue`'s default so bulk fetches do not dump 20 full comment threads into context unless requested).
- **Behavior:**
  - Resolves each identifier; missing or soft-deleted identifiers do **not** abort the call — they are collected in `notFound: string[]` (omitted when empty).
  - Loads refs (`labels`, `milestones`, `parents`, `projects`) in one batched `loadRefs` call across all found issues and their children.
- **Return shape:** `{ items, notFound? }`, where each item has the same shape as `get_issue` for the requested `include` sections.

## 6. Knowledge layer upgrade

Memories remain strictly **project-scoped** (ADR 0014).

### 6.1 Memory staleness hygiene (`0006_memory_superseded.sql`)

- **Migration (`apps/api/src/db/migrations/0006_memory_superseded.sql` + Drizzle schema & meta snapshot):**
  ```sql
  ALTER TABLE memories ADD COLUMN superseded_by TEXT REFERENCES memories(id);
  ```
  *(Update `apps/api/src/db/schema.ts` with `supersededBy: text("superseded_by").references((): AnySQLiteColumn => memories.id)` and a `CHECK (superseded_by IS NULL OR superseded_by <> id)` constraint where supported or enforced in service; note SQLite `ALTER TABLE ADD COLUMN` cannot add a table-level `CHECK` referencing another column cleanly in all versions, so enforce `superseded_by !== memory.id` in the service and add a column-level or table check only if Drizzle generates clean SQLite SQL — verify migration runs cleanly against an existing migrated DB in tests.)*
- **Service (`apps/api/src/service/memories.ts`):**
  - `saveMemoryInputSchema` adds `supersededBy: z.string().min(1).nullable().optional()`.
  - Validation: `supersededBy` cannot equal `memory.id` (`validation_error`); if non-null, must reference a live, non-deleted memory in the **same project** (`validation_error` if another project, `not_found` if missing/deleted). A `supersededBy` that would close a cycle (the target is already superseded, directly or through others, by this memory) is a `validation_error`. `null` clears it.
  - `listMemoriesInputSchema` adds `includeSuperseded: z.boolean().optional()`.
  - Default behavior:
    - **MCP `list_memories`:** defaults to `includeSuperseded: false`, hiding superseded entries. A memory counts as superseded only while its replacement is live (`superseded_by IS NULL` or the replacement is soft-deleted keeps it visible), so trashing the replacement brings the old memory back. Hidden unless the caller passes `includeSuperseded: true`.
    - **REST `GET /v1/projects/:idOrKey/memories`:** defaults to `includeSuperseded: true` so the existing web dashboard continues showing every non-deleted memory with zero UI changes (and accepts `?includeSuperseded=false` if desired).
  - MCP `presentMemory` adds `project` (the project's uppercase key, e.g. `"TRC"`) and `supersededBy` (omitted when null) while keeping `projectId` for backwards compatibility.

### 6.2 FTS5 search for memories and documents

- In `apps/api/src/service/search.ts`, export two helpers alongside `issueMatchesCondition`:
  - `memoryMatchesCondition(q: string)` -> `memories.id IN (SELECT ref_id FROM search_index WHERE kind = 'memory' AND search_index MATCH ${match})`
  - `documentMatchesCondition(q: string)` -> `documents.id IN (SELECT ref_id FROM search_index WHERE kind = 'document' AND search_index MATCH ${match})`
  - Both reuse `buildMatchExpression(q)` so punctuation is safe, words are AND-ed regardless of order/distance, and the last word is prefix-matched.
- Update `service/memories.ts` (`list`) and `service/documents.ts` (`list`) to use these FTS5 helpers instead of SQL `LIKE` (`containsEither`) when `query` is given.
- Note: if `includeDeleted: true` is combined with `query`, fall back to `containsEither` because soft-deleted rows are removed from `search_index` (preserving existing `includeDeleted` search behavior).

### 6.3 Document ergonomics (`get_document`, `update_document`, `list_documents`)

- **`list_documents`:** include `project` (the project's uppercase key) alongside `projectId` in MCP presentation.
- **`get_document`:**
  - Input schema adds:
    - `offset: z.number().int().min(0).optional().describe("Character offset for text content (default 0).")`
    - `limit: z.number().int().min(1).max(100_000).optional().describe("Max characters of text content to return (default 24000).")`
    - `includeContent: z.boolean().optional().describe("Return text/image content inline (default true).")`
  - For inline text types (`text/markdown`, `text/plain`, `application/json`) when `includeContent !== false`:
    - Slice UTF-8 text: `content = full.slice(offset, offset + limit)`.
    - If `offset + content.length < full.length`, include `truncated: true`, `totalChars: full.length`, `nextOffset: offset + content.length`.
    - If not truncated and `offset > 0`, still include `totalChars: full.length`.
  - For image types (`image/png`, `image/jpeg`, `image/webp`, `image/gif`) when `includeContent !== false` and `sizeBytes <= MAX_INLINE_IMAGE_BYTES` (2 MB):
    - Return metadata plus an MCP `{ type: "image", data: base64, mimeType }` content block (matching `get_attachment`).
- **`update_document` (in-place text content update, amending ADR 0014):**
  - Input schema adds `content: z.string().optional().describe("Replace UTF-8 text content in place (text/markdown, text/plain, application/json only). Keeps id and URL stable.")`.
  - Service `documents.update` becomes `async` (or adds `updateContent` called by `update` when `content !== undefined`):
    - Reject with `validation_error` if `content !== undefined` and the document's `mimeType` is not in `INLINE_TEXT_TYPES`.
    - Validate byte length `<= DOCUMENT_MAX_BYTES` (10 MiB).
    - Write new bytes via `storeUpload` (with the document's existing `mimeType`), deduplicate `storageKey` by `(projectId, sha256)` inside `ctx.write`, update `storageKey`, `sha256`, `sizeBytes`, `updatedAt`, and re-index FTS (`indexDocument`).
    - After commit, if the previous `storageKey` changed and is no longer referenced by any row in `documents` (live or soft-deleted), delete the orphaned file from storage (best-effort, logging errors without failing the update).
    - Document `id` and `/files/doc/<id>` URL stay unchanged.

### 6.4 1-call project briefing on `get_project`

- Input schema (`packages/shared/src/mcp-tool-schemas.ts` & `apps/api/src/mcp/tools/projects.ts`):
  - Add `include: z.array(z.enum(["milestones", "memories", "documents"])).optional().describe("Default: milestones, memories, documents.")`.
  - Keep `includeMilestones: z.boolean().optional()` for backwards compatibility (later removed from MCP; see "Polish pass" below):
    - When `include` is provided, it wins.
    - When `include` is omitted, default is `["milestones", "memories", "documents"]`, minus `"milestones"` if `includeMilestones === false`.
- Output:
  - `milestones`: unchanged (with progress and full `description`).
  - `memories`: up to 50 most recently updated **active (non-superseded, non-deleted)** project memories as compact index items `{ id, title, tags, updatedAt }` (omitted when empty).
  - `documents`: up to 50 most recently updated live project documents as compact index items `{ id, filename, mimeType, sizeBytes, description, updatedAt }` (omitted when empty).

## 7. Documentation, snapshots, and verification

- Update `RETURNS` in `apps/api/scripts/mcp-tools-doc.ts` for every changed and added tool, then run `pnpm docs:tools` to regenerate `docs/mcp-tools.md`.
- Update `docs/agent-snippet.md` to reflect:
  - 1-call project orientation (`get_project`),
  - ready-queue filtering (`list_issues` with `status: "open"`, `unblockedOnly: true`),
  - atomic status + comment (`save_issue` with `comment`),
  - safe delta edits (`addLabels`/`removeLabels`, `addBlockedBy`/`removeBlockedBy`),
  - batch operations (`batch_create_issues`, `get_issues`),
  - memory `supersededBy` hygiene and chunked/in-place document updates.
- Update `apps/api/test/mcp-tool-list.test.ts` and `apps/api/test/__snapshots__/mcp-tools.json`:
  - Update `SPEC_TOOLS` with `batch_create_issues` and `get_issues`.
  - Deliberately update `SIZE_BASELINE_BYTES` for `full` profile and add explicit byte-size + tool-list assertions for `worker` and `readonly` profiles.
  - Assert every registered tool carries explicit `annotations` (`openWorldHint: false`, accurate `readOnlyHint`/`destructiveHint`/`idempotentHint`) and `initialize` returns `MCP_SERVER_INSTRUCTIONS` with a self-contained opening <= 300 chars and total <= 700 chars.
- Verification: `pnpm check` (lint + format check + typecheck + full Vitest suites across `api`, `web`, and `desktop`) must exit `0` with zero skipped new tests.

## 8. Build order

Milestone **P13 Agent-First MCP**, eight repo steps in dependency order. Steps with disjoint file ownership can run in parallel once their blockers merge to `main`:

1. **01 — MCP protocol foundation** (`annotations`, `instructions`, static `profile=full|worker|readonly`).
2. **02 — Decision-ready `list_issues` and read papercuts** *(blocked by 01)*.
3. **03 — Atomic `comment` and delta labels/relations on `save_issue`** *(blocked by 02)*.
4. **04 — Batch tools: `batch_create_issues` and `get_issues`** *(blocked by 03)*.
5. **05 — Memory `supersededBy` migration and FTS5 search helpers** *(blocked by 01; parallel with 02–04)*.
6. **06 — Document ergonomics: FTS5, chunked reads, inline images, in-place text edits** *(blocked by 05; parallel with 02–04)*.
7. **07 — 1-call project briefing on `get_project`** *(blocked by 02, 05, 06)*.
8. **08 — Docs, snapshots, size budgets, and full verification** *(blocked by 04, 07)*.

## Addendum: Lean MCP

Usage data after P13 showed that a handful of tools carry almost all calls, several were never called, and most response bytes went to reading comments and to write tools echoing what the agent had just sent. The lean pass changes the MCP surface only; REST, the dashboard and the desktop app keep their behavior (the dashboard still shows every comment).

- **One `delete` tool** replaces `delete_issue`, `delete_comment`, `delete_attachment`, `delete_memory`, `delete_document`, `delete_milestone` and `delete_project`: `{ type, id, purge? }`, the same soft-delete and purge rules per type, `full` profile only. `restore` is unchanged.
- **No `whoami`.** The `initialize` instructions end with the actor the token writes as. `GET /v1/me` still reports a token's actor and name.
- **`get_issue` returns the 3 newest comments** (listed oldest first) with `commentCount`; `commentsLimit` (up to 50) and `commentsCursor` (from `commentsNextCursor`) page back. `list_comments` is gone.
- **`get_issue` reads many**: `ids` (up to 20) replaces `get_issues`, with the same `{ items, notFound }` answer and comment paging; exactly one of `id` or `ids`.
- **Write tools answer with compact acks**: `save_issue` and `batch_create_issues` items `{ identifier, status, updatedAt, commentId? }`; `save_comment`, `save_memory`, `update_document`, `save_milestone` `{ id, updatedAt }`; `save_project` `{ id, key, updatedAt }`. Read tools show what was stored.
- **`get_project` gives rules only for unfinished milestones**: a milestone with at least one non-canceled issue, all of them done, appears as name and progress, without `description` or `targetDate`; `list_milestones` still returns every milestone in full. On 15 finished and 2 open milestones with long rules, the briefing went from about 21 KB to about 4 KB.

Result: 32 → 23 tools. `tools/list` bytes per profile: `full` 25,058 → 21,092 (23 tools), `worker` 18,838 → 17,746 (18), `readonly` 10,017 → 8,925 (11), including 27 bytes per profile for the `get_project` milestone rule. On an issue with 172 comments, a default `get_issue` answer went from about 75 KB to under 3 KB. The tool-list snapshot and per-profile budgets in `apps/api/test/mcp-tool-list.test.ts` record each step.

### Polish pass

A later audit found tools silently dropping misnamed arguments and bytes spent on fields that carry nothing. Again MCP only, except compression:

- **Unknown arguments are refused.** Every tool input is strict: `save_issue` with `parent` or `state`, or `save_comment` with `issue`, fails and names the field to use (`parentId`, `status`, `issueId`); any other unknown key fails with the tool's argument list, as does one inside a `descriptionEdits` or `batch_create_issues` item. Nothing changes on a refusal. `tools/list` does not advertise it (no `additionalProperties`).
- **Leaner `tools/list`**: no per-tool `$schema`, no `±9007199254740991` integer bounds, no deprecated `get_project.includeMilestones` (now refused; use `include`), a shorter status help.
- **Per-profile instructions**: `readonly` hears about no write tool and gets no actor line; `worker` hears nothing of `delete`, `restore` or purging. An unknown label names `save_issue_label` only on `full`.
- **Leaner reads**: `get_issue` drops empty relation lists (and `relations` when all are empty), a comment's `updatedAt` while it equals `createdAt`, and `priority` 0 (also in `list_issues`); `children` are `{ identifier, title, status, priority? }`. `get_project` milestones no longer repeat the project. Memories and documents drop the legacy `projectId`; `list_memories` omits an empty `bodySnippet`. `delete` and `restore` `counts` keep only non-zero kinds.
- **`list_issues` pages 25 by default** (REST stays 50), with 100-character snippets (was 160).
- **`get_memory` reads many**: `ids` (up to 20) with `get_issue`'s `{ items, notFound? }` rules.
- **HTTP compression** for the whole API: JSON and text responses over 1 KB are gzip-compressed when the client sends `Accept-Encoding` (event streams and range responses are not).

Result: `tools/list` bytes per profile: `full` 21,092 → 19,748, `worker` 17,746 → 16,662, `readonly` 8,925 → 8,371 (gzip on the wire: `full` 4,164). On a parent issue with 4 children, 5 comments and one blocker, a default `get_issue` answer went from 3,019 to 1,835 bytes; a default `list_issues` page on realistic issues from 17,880 bytes (50 items) to 7,819 (25 items).

### Speed pass

Server time only: every MCP answer stays byte for byte the same, with no migration and no new index.

- **Servers are reused.** `/mcp` keeps a small pool of built servers per actor and profile (at most 4 idle each). A request takes one for itself alone and returns it when its answer is sent, so a server never serves two requests at once. Before it goes back, the client info and capabilities the SDK keeps from an `initialize` are cleared, so nothing from a request outlives it (ADR 0006). Services are built once per route, and each server converts its `tools/list` once.
- **`get_issue` pages comments in SQL**: the requested page and a `COUNT(*)`, instead of loading every comment; comment and issue attachments come from one query. A `commentsCursor` not in the form answers hand out (for example a lower-case id) still pages in memory, exactly as before. REST and the dashboard still read every comment.
- **`get_issue` with `ids` batches its reads**: one query resolves all refs, and for the whole batch relations load in four queries (blocked by, blocks, and one for each side of related), children and activity in one query each.
- **Saves answer from the saved row**: `save_issue` and `batch_create_issues` no longer read the issue again after the write; `list_issue_labels` looks a project name up once per call.

`pnpm --filter api bench:mcp` times the hot calls through the real route on an in-memory fixture (`--dump <file>` writes normalized answers to diff two versions). Medians of 3 runs on one Windows laptop, 200 calls each: `save_comment` 2.3 → 1.1 ms, `tools/list` 3.2 → 0.5 ms, `get_issue` with 20 `ids` 12.7 → 2.2 ms, `get_issue` on an issue with 172 comments 3.1 → 1.8 ms.

### Usage pass

A month of real calls showed where agents still spend text and turns. MCP only; REST, the dashboard and the desktop app keep their behavior.

- **Partial edits for documents and memories**: `update_document` takes `contentEdits` and `save_memory` takes `bodyEdits`, with the rules of `descriptionEdits` (1 to 20 `{ oldText, newText }`, in order, each matching exactly once, never with the full text). They apply to the text stored at the moment of the write, so two edits close together both survive. `update_document` is no longer annotated idempotent: repeating an edit can apply it twice.
- **`batch_update_issues`** (`full` and `worker`): `items` (1 to 50), each an `id` plus the fields `save_issue` accepts on an update, all or none in one transaction, answered with `save_issue`'s ack per item. An error names the item; the same issue twice is refused. Staleness is checked for every item before the first write, because one item can re-stamp another (a project move takes the sub-issues along). Its item fields carry no descriptions: `save_issue` already explains them.
- **`get_issue` takes `brief`**: fields, relations and children as usual, the description cut to about 500 characters and, with `comments` included, only the newest comment, cut the same way (an explicit `commentsLimit` or `commentsCursor` keeps its meaning). A cut text ends in `…` and is flagged `descriptionTruncated` or `bodyTruncated`. It is the default above 5 `ids`; `brief: false` gives the full text.
- **`list_issues` leaves out `descriptionSnippet`** when `limit` is above 50.

Result: 23 → 24 tools. `tools/list` bytes per profile: `full` 19,748 → 22,585, `worker` 16,662 → 19,499, `readonly` 8,371 → 8,581. Of the 2,837 bytes on `full`, the partial edits cost 624, `batch_update_issues` 2,003 and `brief` 210.

### Leaner reads

A review of about 5,800 real calls: the API answers in about 1 ms, so what costs agents is the text they read. MCP only; REST, the dashboard and the desktop app keep their answers.

- **`list_issues` with `query` shows the hit**: when `query` has a searchable word, items carry `match: { in: "issue" | "comment", text }` instead of `descriptionSnippet`. `text` is the full-text fragment around the hit from the issue's best-ranked row, the one REST `/v1/search` shows, without markers and at most about 120 characters. The fragments of a page come from one query; filters, order and paging are unchanged. As before, a query of only spaces counts as none (items keep `descriptionSnippet`) and one of only punctuation matches nothing.
- **Shorter server instructions**: what the tool descriptions already say (replace and delta semantics, `descriptionEdits`, comment paging, purging) is gone, and an agent given an issue key is sent to `get_issue`, not `get_project`; the `get_project` description says the same.
- **Leaner `brief` reads**: `get_issue` with `brief` leaves out `createdBy`, `createdAt`, `startedAt`, `completedAt` and `canceledAt`, and lists `relations` as identifiers. Since those no longer carry a status, the open blockers are named in a top-level `blockedBy`, as in `list_issues`. Full reads don't change.
- **Large `list_issues` pages** drop `descriptionSnippet` and `match` only when more than 50 items come back, not whenever `limit` is above 50.

Result: instructions in characters (total / opening): `full` 1,269 / 509 → 537 / 248, `worker` 1,120 / 469 → 495 / 248, `readonly` 466 / 160 → 206 / 206. `tools/list` bytes per profile, +129 each: `full` 22,585 → 22,714, `worker` 19,499 → 19,628, `readonly` 8,581 → 8,710.
