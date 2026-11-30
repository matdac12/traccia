# Issue tracker: Traccia

Issues and specs for this repo live in Traccia (this project's own tracker, self-hosted on a private tailnet), not in the repo and not on GitHub. Use the `traccia` MCP tools (`mcp__traccia__*`, see `docs/mcp-tools.md`); connect with `docs/agent-setup.md`. Writes are recorded as the `agent` actor.

- Server: `https://<your-tailnet-host>` (MCP at `/mcp`, tailnet only). The real URL lives in your local MCP configuration, not in the repo.
- Project: `Traccia`, key `TRC`. File every issue in it.

## Conventions

- **Start with the briefing**: `get_project TRC` returns the project rules, milestones (with their rules and progress), and an index of active memories and documents.
- **Ready work**: `list_issues` with `project: TRC`, `status: "open"`, `unblockedOnly: true`.
- **Search before you create**: `list_issues` with `query` and `project: TRC`; comment on an existing issue instead of filing a duplicate.
- **Create an issue**: `save_issue` with `project: TRC`, a title and a markdown description (real newlines, no escaped `\n`).
- **Create linked issues**: `batch_create_issues` (up to 25, all or none); `ref` keys let items point at each other as parent, blocker or related.
- **Read an issue**: `get_issue` by identifier (e.g. `TRC-123`) returns the description, the 3 newest comments and `commentCount`; pass the returned `commentsNextCursor` as `commentsCursor` for older ones. With `ids` it reads up to 20 issues at once.
- **List/search issues**: `list_issues`, filtered by project, label or status.
- **Comment**: `save_comment`, or `comment` on `save_issue` to change status and explain it in one call.
- **Apply / remove labels**: `save_issue` with `addLabels` / `removeLabels` (`labels` replaces the whole set); labels must already exist (`list_issue_labels`; see `docs/agents/triage-labels.md`). Blockers work the same way: `addBlockedBy` / `removeBlockedBy`.
- **Status**: `In Progress` when you start, `In Review` when a PR is ready, `Done` only once verified, `Canceled` for `wontfix`.
- Reference issues by identifier (`TRC-123`) in commits, PR titles and comments.

## Knowledge (memories and documents)

The project also has a knowledge layer: **memories** (titled markdown notes with tags) and **documents** (files). Consult it, and contribute to it.

- **Review before starting.** The `get_project` index names the active memories and documents; read the ones that matter with `get_memory` and `get_document`. Search older ones with `list_memories` (`tags`, `query`) and `list_documents`. Do not re-learn what another agent already recorded.
- **Record what the next agent should know.** `save_memory` (short title, markdown body, a few tags). Update an existing memory rather than adding a near-duplicate. When a new memory replaces an old one, set `supersededBy` on the old one; delete a memory that is stale with nothing to replace it. `create_document` for a file, and paste the `markdown` it returns into an issue; revise a text document in place with `update_document` `content` (same id and URL). Agents may purge memories and documents ([ADR 0015](../adr/0015-agents-may-purge-memories-and-documents.md)).

## Linear archive

Until the cutover this project's issues lived in Linear (identifiers `MAT-nnn`). All 91 were imported once into `TRC`; each imported description starts with `Migrated from Linear MAT-nnn`, and `MAT-nnn` mentions in text read `TRC-m (was MAT-nnn)`. Linear is now a **read-only archive**: do not create or edit issues there. To look up an old identifier, search Traccia for `MAT-nnn`.

## When a skill says "publish to the issue tracker"

Create a Traccia issue in project `TRC`.

## When a skill says "fetch the relevant ticket"

Call `get_issue` with the identifier.
