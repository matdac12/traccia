# Traccia agent snippet

Paste everything below the line into the `AGENTS.md` (or `CLAUDE.md`) of any repo whose agents should use Traccia. It is not for this repo's own `AGENTS.md`, which configures agents working on the Traccia codebase. The tool names refer to the MCP tools in [mcp-tools.md](mcp-tools.md); connect first with [agent-setup.md](agent-setup.md).

---

## Issue tracker: Traccia

Issues for this project live in Traccia, reached through the `traccia` MCP server. Your writes are recorded as the `agent` actor.

- **Start with `get_project`.** One call returns the project's description and rules, its milestones with progress and rules, and an index of its active memories and documents. Open the ones that bear on the task with `get_memory` and `get_document`. Memories hold durable facts and lessons other agents recorded; do not re-learn them. The index stops at 50 entries per section, so for an older note, search with `list_memories` or `list_documents` (`query`, `tags`).
- **Pick ready work.** `list_issues` with `status: "open"` and `unblockedOnly: true` returns open issues with no unresolved blocker. An item that is still blocked lists its blockers in `blockedBy`.
- **Search before you create.** Call `list_issues` with `query` and `project` before filing, so you do not file a duplicate. If a matching issue exists, comment on it instead.
- **Read an issue with `get_issue`.** It returns the full description, the 3 newest comments (oldest first) and `commentCount`. When older comments matter, pass the returned `commentsNextCursor` as `commentsCursor` (or raise `commentsLimit`, up to 50).
- **File related issues in one call.** `batch_create_issues` creates up to 25 issues at once, all or none. Give items a `ref` and point `parentId`, `blockedBy`, `blocks` or `related` at it to link them in the same call. Read several issues in one call with `get_issue` and `ids` (up to 20). With more than 5 `ids` you get the `brief` form: long descriptions are cut and marked `descriptionTruncated: true`. Read that issue with `id`, or pass `brief: false`, before you rely on or rewrite its text.
- **Change status and say why in one call.** `save_issue` with `status` and `comment` saves both together. Set `In Progress` when you start, `In Review` when a pull request or diff is ready, and `Done` only once the work is verified (tests pass, behaviour checked). Use `Canceled` only when asked.
- **Update many issues in one call.** `batch_update_issues` takes up to 50 items, each an `id` plus the `save_issue` fields to change, all or none. If one fails, the error names it (`items[3] (TRC-12)`): fix that item and resend the call.
- **Edit sets with deltas.** On an existing issue use `addLabels`/`removeLabels`, `addBlockedBy`/`removeBlockedBy` (and `addBlocks`, `addRelated` and their `remove*`). `labels`, `blockedBy`, `blocks` and `related` replace the whole set and drop anything you left out. On an issue others also edit, pass the `updatedAt` you read as `expectedUpdatedAt`.
- **Edit long texts in place.** Pass `descriptionEdits: [{ oldText, newText }]` to `save_issue` instead of resending the whole `description`; each `oldText` must match exactly once. `update_document` takes `contentEdits` and `save_memory` takes `bodyEdits` the same way.
- **Use labels that already exist.** Check `list_issue_labels` first and never invent a new label.
- **Reference issues by identifier** (`TRC-123`) in commit messages, pull request titles and comments.
- **Comment with progress and decisions, not noise.** Record what you chose and why, what is blocked, and what you verified. Do not narrate every step.
- **Attach a screenshot for UI bugs.** Use `create_attachment` and paste the returned `markdown` into the issue or comment.
- **Record what the next agent should know.** Save a durable fact or lesson with `save_memory` (a short title, a markdown body, a few tags). Edit an existing memory rather than adding a near-duplicate. When a new memory replaces an old one, set the old one's `supersededBy` to the new id. The old one then drops out of `get_project` and `list_memories` but stays readable. Delete a memory that has gone stale with nothing to replace it. Memories are project-scoped and are not linked to issues.
- **Keep documents current in place.** Add a file with `create_document` (markdown, text, JSON, PDF or an image) and paste the `markdown` it returns into an issue. To revise a text document, call `update_document` with `contentEdits`, or `content` for a full rewrite. The id and URL stay the same, so links keep working. `get_document` returns long text in chunks; follow `nextOffset` until `truncated` is gone.
- **Never delete unless asked.** Deletes are soft and restorable with `restore`. Do not try to purge issues, comments, projects or milestones; agents cannot, by default. The exception is memories and documents: you may purge a stale memory or document, but only after soft-deleting it.
- **Hand over when you need a person.** When you need human input or a decision, comment with the question and assign the issue to `you`.
