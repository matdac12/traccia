# Changelog

All notable changes to Traccia are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added

- Orange unresolved-blocker badges in the issues list and an editable right-side issue peek that preserves the list context.
- Optional metadata columns and quieter, compact labels in the issues list.

- Personal dashboard backgrounds, with the original image bytes preserved and raster effects rendered at the element size and device pixel ratio.
- A Documentation tab on the project page, listing the project's memories and documents.
- CI image builds published to GHCR and pulled when the build host is unavailable.
- Agent-first MCP. Every tool declares MCP annotations, and the server sends usage instructions on `initialize`. `/mcp?profile=worker` and `?profile=readonly` serve smaller tool sets.
- MCP `list_issues` returns each item's unresolved `blockedBy` and takes `status: "open"`, `unblockedOnly` (REST: `?unblockedOnly=true`) and `order`; `list_comments` takes `order`.
- MCP `save_issue` takes a `comment` saved in the same write, and `add*`/`remove*` fields that edit labels, blockers and related issues without replacing the set.
- MCP `batch_create_issues` (up to 25 issues, all or none, linked through local `ref` keys) and `get_issues` (up to 20 at once).
- Memories take `supersededBy`; superseded memories are hidden from MCP `list_memories` unless `includeSuperseded`. Memory and document search use full-text search.
- MCP `get_document` reads text in chunks (`offset`, `limit`) and returns small images inline; `update_document` replaces a text document's content in place, keeping its id and URL.

### Changed

- The issues list gained nested sub-issues and a phone layout.
- The MCP `get_project` tool now returns each milestone's full description, so agents can read milestone rules.
- MCP `get_project` is a one-call briefing: milestones plus an index of up to 50 active memories and 50 documents (`include` picks sections). `list_milestones` returns descriptions.
- MCP `save_project` refuses an explicit `key` that a live project already uses.
- Saving an issue or document always moves `updatedAt` forward, so two saves in the same millisecond can no longer both pass the same `expectedUpdatedAt`.
- Leaner MCP (23 tools, down from 32). One `delete` tool (`type`, `id`, `purge`) replaces the seven `delete_*` tools. `whoami` is gone, and the `initialize` instructions name the token's actor. `get_issue` returns the 3 newest comments with `commentCount` and pages back with `commentsCursor`, and it reads up to 20 issues with `ids`, so `list_comments` and `get_issues` are gone. Write tools answer with a compact ack (ids, status, `updatedAt`) instead of echoing what was sent. REST and the dashboard are unchanged.
- MCP `list_issues` with a `query` that has a searchable word returns `match` (`in`: `issue` or `comment`, and the `text` around the hit) instead of `descriptionSnippet`.
- Shorter MCP server instructions: at most 700 characters, 300 for the opening, without what the tool descriptions already say.
- MCP `get_issue` with `brief` leaves out `createdBy` and every date but `updatedAt`, lists relations as identifiers, and names the open blockers in `blockedBy`.
- MCP `list_issues` drops `descriptionSnippet` and `match` only when more than 50 items come back, not whenever `limit` is above 50.
