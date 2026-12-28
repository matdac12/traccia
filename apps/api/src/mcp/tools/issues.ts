import {
  type Actor,
  type IssueInclude,
  isUnresolvedIssueStatus,
  mcpPaginationShape,
  ServiceError,
} from "@traccia/shared";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/connection.js";
import type { DbHandle, Tx } from "../../service/context.js";
import { milestones } from "../../db/schema.js";
import {
  type Attachment,
  listIssueAttachments,
} from "../../service/attachments.js";
import {
  type Comment,
  createCommentTx,
  listIssueComments,
  pageIssueComments,
} from "../../service/comments.js";
import {
  type Issue,
  type IssueDetail,
  type IssueUpdateHook,
  type UpdateInBatch,
  assertFresh,
  findIssues,
  resolveIssue,
} from "../../service/issues.js";
import { attachLabels, detachLabels } from "../../service/labels.js";
import { resolveProject } from "../../service/projects.js";
import {
  patchBlockersTx,
  patchRelatedTx,
  type RelatedIssue,
  type RelationPatch,
} from "../../service/relations.js";
import { findMatches } from "../../service/search.js";
import { decodeCursor, encodeCursor } from "../../rest/pagination.js";
import { resolveUpdatedAfter } from "../duration.js";
import { toolError, toolResult } from "../errors.js";
import { strictObject, textEdits } from "../schema.js";
import { CREATE_OR_UPDATE, READ_ONLY } from "./helpers.js";
import type { McpContext } from "../server.js";
import {
  briefText,
  compactIssue,
  compactIssues,
  compactObject,
  issueAck,
  loadRefs,
  presentAttachment,
  presentComment,
  presentMatch,
} from "./present.js";
import { runLogged } from "./run.js";
import { mcpServices } from "./services.js";

export const STATUS_HELP =
  "Backlog, Todo, In Progress, In Review, Done, Canceled (any case; in_progress ok).";
const PRIORITY_HELP = "0/none, 1/urgent, 2/high, 3/medium, 4/low.";

const status = z.string();
export const priority = z
  .union([z.number().int(), z.string()])
  .describe(PRIORITY_HELP);
const oneOrMany = <T extends z.ZodType>(t: T) => z.union([t, z.array(t)]);
const refs = z.array(z.string()).optional();

export const INCLUDES = [
  "comments",
  "attachments",
  "activity",
  "children",
  "relations",
] as const;

/** The refusal for `descriptionEdits` on a create (save_issue or a batch item). */
export const DESCRIPTION_EDITS_ON_CREATE =
  "descriptionEdits only applies when updating (save_issue with 'id'); pass 'description' to create.";

/** `list_issues` page size when the agent gives none (REST keeps 50). */
export const LIST_ISSUES_LIMIT = 25;

/** Most issues one `get_issue` call reads with `ids`. */
export const MAX_BATCH_GET = 20;

/** Above this many `ids`, `get_issue` answers `brief` unless told otherwise. */
const BRIEF_ABOVE_IDS = 5;

/** With more items than this returned, `list_issues` items carry no `descriptionSnippet` or `match`. */
const SNIPPETS_UP_TO = 50;

/** Comments `get_issue` returns when the caller does not ask for more. */
export const DEFAULT_COMMENTS = 3;
export const MAX_COMMENTS = 50;

/** `get_issue`'s comment paging arguments. */
const commentsPageShape = {
  commentsLimit: z
    .number()
    .int()
    .min(1)
    .max(MAX_COMMENTS)
    .optional()
    .describe("Default 3."),
  commentsCursor: z
    .string()
    .optional()
    .describe("Previous commentsNextCursor: the page before it."),
};

/** Most issues one `batch_update_issues` call updates. */
export const MAX_BATCH_UPDATE = 50;

/**
 * What `save_issue` and a `batch_update_issues` item take besides `id`. Bare:
 * only `save_issue` adds the descriptions, so `tools/list` carries them once.
 */
const issueFields = {
  title: z.string().optional(),
  project: z.string().optional(),
  description: z.string().optional(),
  descriptionEdits: textEdits,
  status: status.optional(),
  priority: priority.optional(),
  estimate: z.number().int().min(0).nullable().optional(),
  assignee: z.enum(["agent", "you"]).nullable().optional(),
  labels: refs,
  milestone: z.string().nullable().optional(),
  parentId: z.string().nullable().optional(),
  blockedBy: refs,
  blocks: refs,
  related: refs,
  addLabels: refs,
  removeLabels: refs,
  addBlockedBy: refs,
  removeBlockedBy: refs,
  addBlocks: refs,
  removeBlocks: refs,
  addRelated: refs,
  removeRelated: refs,
  comment: z.string().trim().min(1).optional(),
  expectedUpdatedAt: z.string().optional(),
};
const updateItem = strictObject({ id: z.string(), ...issueFields });
type UpdateItem = z.infer<typeof updateItem>;

/** Runs `fn` for one batch item; a failure starts with `where` (`items[i]`...). */
export function atItem<T>(where: string, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (!(err instanceof ServiceError)) throw err;
    throw new ServiceError(err.code, `${where}: ${err.message}`, err.details);
  }
}

/** Milestone by name or id inside one project; the error lists what exists. */
export function resolveMilestoneRef(
  db: DbHandle,
  projectId: string,
  ref: string,
): string {
  const rows = db
    .select()
    .from(milestones)
    .where(
      and(eq(milestones.projectId, projectId), isNull(milestones.deletedAt)),
    )
    .all();
  const hit =
    rows.find((m) => m.id === ref) ??
    rows.find((m) => m.name.toLowerCase() === ref.toLowerCase());
  if (!hit) {
    throw new ServiceError(
      "not_found",
      `Unknown milestone '${ref}' in this project. ${
        rows.length
          ? `Existing milestones: ${rows.map((m) => m.name).join(", ")}.`
          : "The project has no milestones."
      }`,
    );
  }
  return hit.id;
}

/** Each set `save_issue` edits: its replace field, then its delta pair. */
const SET_DIMENSIONS = [
  ["labels", "addLabels", "removeLabels"],
  ["blockedBy", "addBlockedBy", "removeBlockedBy"],
  ["blocks", "addBlocks", "removeBlocks"],
  ["related", "addRelated", "removeRelated"],
] as const;

type SetEditKey = (typeof SET_DIMENSIONS)[number][number];
type SetEdits = Partial<Record<SetEditKey, string[]>>;

/** Splits the set fields (replace and delta) from the plain issue fields. */
function splitEdits<T extends SetEdits>(input: T) {
  const edits: SetEdits = {};
  const fields: Record<string, unknown> = { ...input };
  for (const key of SET_DIMENSIONS.flat()) {
    if (input[key] !== undefined) edits[key] = input[key];
    delete fields[key];
  }
  return { edits, fields: fields as Omit<T, SetEditKey> };
}

/** A set is either replaced or edited, never both; removals need an existing issue. */
function assertEdits(edits: SetEdits, creating: boolean): void {
  for (const [replace, add, remove] of SET_DIMENSIONS) {
    if (
      edits[replace] !== undefined &&
      (edits[add] !== undefined || edits[remove] !== undefined)
    ) {
      throw new ServiceError(
        "validation_error",
        `Pass either '${replace}' (replaces the whole set) or '${add}'/'${remove}' (edits it), not both.`,
      );
    }
  }
  const removals = SET_DIMENSIONS.map(([, , remove]) => remove).filter(
    (key) => edits[key] !== undefined,
  );
  if (creating && removals.length) {
    throw new ServiceError(
      "validation_error",
      `${removals.map((k) => `'${k}'`).join(", ")} only apply when updating an existing issue (pass 'id').`,
    );
  }
}

/** Re-throws a stale-write conflict with the timestamp the caller needs. */
function explainConflict(err: unknown): never {
  if (err instanceof ServiceError && err.code === "conflict") {
    const current = (err.details as { currentUpdatedAt?: string } | undefined)
      ?.currentUpdatedAt;
    if (current) {
      throw new ServiceError(
        "conflict",
        `${err.message} (current updatedAt: ${current}). Re-read it with get_issue and retry with that expectedUpdatedAt.`,
        err.details,
      );
    }
  }
  throw err;
}

export function registerIssueTools(server: McpServer, ctx: McpContext) {
  const { db } = ctx.container;
  const actor: Actor = ctx.actor;
  const services = mcpServices(ctx);

  server.registerTool(
    "list_issues",
    {
      annotations: READ_ONLY,
      description:
        "List issues, newest update first, as compact items (get_issue for full text). Filters AND together; status values OR; a label array needs ALL labels. Page with nextCursor.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe(
            "Full-text search (titles, descriptions, comments); items show the hit in match, not descriptionSnippet.",
          ),
        project: z.string().optional().describe("Project key, name or id."),
        status: oneOrMany(status)
          .optional()
          .describe(`${STATUS_HELP} "open" = all four unresolved.`),
        assignee: z.enum(["agent", "you", "none"]).optional(),
        label: oneOrMany(z.string())
          .optional()
          .describe("Label name(s); all required."),
        milestone: z.string().optional().describe("Milestone name or id."),
        parentId: z.string().optional().describe("Sub-issues of this issue."),
        priority: priority.optional(),
        createdBy: z.enum(["agent", "you"]).optional(),
        updatedAfter: z
          .string()
          .optional()
          .describe("ISO 8601 timestamp or duration like -P1D."),
        includeDeleted: z.boolean().optional(),
        orderBy: z
          .enum(["updatedAt", "createdAt", "priority", "sortOrder", "title"])
          .optional()
          .describe("Default updatedAt."),
        order: z.enum(["asc", "desc"]).optional().describe("Default desc."),
        unblockedOnly: z
          .boolean()
          .optional()
          .describe("Only issues with no unresolved blocker."),
        ...mcpPaginationShape,
        limit: mcpPaginationShape.limit.describe(
          `Default ${LIST_ISSUES_LIMIT}. Over ${SNIPPETS_UP_TO} items returned: no descriptionSnippet or match.`,
        ),
      },
    },
    (args) =>
      runLogged(ctx, "list_issues", () => {
        const { query, parentId, updatedAfter, limit, ...rest } = args;
        const page = services.issues.list({
          ...rest,
          limit: limit ?? LIST_ISSUES_LIMIT,
          q: query,
          parent: parentId,
          updatedAfter: updatedAfter
            ? resolveUpdatedAfter(updatedAfter)
            : undefined,
        });
        const items = compactIssues(db, page.items);
        const withText = items.length <= SNIPPETS_UP_TO;
        const matches =
          withText && query
            ? findMatches(
                db,
                query,
                page.items.map((issue) => issue.id),
              )
            : undefined;
        items.forEach((item, i) => {
          if (withText && !matches) return;
          delete item.descriptionSnippet;
          const hit = matches?.get(page.items[i]?.id ?? "");
          if (hit) item.match = presentMatch(hit);
        });
        return toolResult({
          items,
          ...compactObject({ nextCursor: page.nextCursor }),
        });
      }),
  );

  server.registerTool(
    "get_issue",
    {
      annotations: READ_ONLY,
      description: `Get one issue (id) with its full markdown description, or up to ${MAX_BATCH_GET} (ids) as { items, notFound }. \`include\` defaults to comments, attachments, children, relations for id and to children, relations for ids; add 'activity' for the change log. Comments: the 3 newest (oldest first) plus commentCount; pass commentsNextCursor as commentsCursor for older ones. More than ${BRIEF_ABOVE_IDS} ids default to brief.`,
      inputSchema: {
        id: z.string().optional().describe("Issue identifier (ABC-123)."),
        ids: z
          .array(z.string())
          .min(1)
          .max(MAX_BATCH_GET)
          .optional()
          .describe("Several identifiers or ids; unknown ones go to notFound."),
        include: z.array(z.enum(INCLUDES)).optional(),
        brief: z
          .boolean()
          .optional()
          .describe(
            "Cut the description, and only the newest comment, to ~500 chars (cut text is marked); relations as identifiers; false = full.",
          ),
        ...commentsPageShape,
      },
    },
    ({ id, ids, include, brief, commentsLimit, commentsCursor }) =>
      runLogged(ctx, "get_issue", () => {
        if ((id === undefined) === (ids === undefined)) {
          return toolError(
            "Pass exactly one of 'id' or 'ids': id reads one issue, ids up to 20.",
          );
        }
        const page = {
          limit: commentsLimit,
          cursor: commentsCursor,
          brief: brief ?? (ids !== undefined && ids.length > BRIEF_ABOVE_IDS),
        };
        if (ids) {
          return toolResult(
            readIssues(ids, include ?? ["relations", "children"], page),
          );
        }
        const sections = include ?? [
          "comments",
          "attachments",
          "children",
          "relations",
        ];
        const issue = services.issues.get(
          id as string,
          detailSections(sections),
        );
        const refs = loadRefs(db, [issue]);
        return toolResult(presentIssueDetail(db, issue, sections, refs, page));
      }),
  );

  server.registerTool(
    "save_issue",
    {
      annotations: CREATE_OR_UPDATE,
      description:
        "Create (no id; needs title + project) or update (with id; only given fields change). `labels`, `blockedBy`, `blocks`, `related` REPLACE the whole set; `add*`/`remove*` (e.g. addLabels, removeBlockedBy) edit it instead, never both on one set. Labels must exist (list_issue_labels). `comment` is added in the same atomic write. Prefer descriptionEdits over description for small changes on long issues. `project` on update moves the issue (identifier kept; parent/milestone reset). expectedUpdatedAt fails on concurrent edits.",
      inputSchema: {
        id: z.string().optional(),
        ...issueFields,
        project: issueFields.project.describe("Project key, name or id."),
        description: issueFields.description.describe(
          "Markdown; replaces the whole text.",
        ),
        descriptionEdits: issueFields.descriptionEdits.describe(
          "Update only, not with description: exact replacements applied in order; each oldText must match once.",
        ),
        status: issueFields.status.describe(`${STATUS_HELP} Default: Backlog.`),
        assignee: issueFields.assignee.describe("null unassigns."),
        milestone: issueFields.milestone.describe(
          "Milestone name or id; null clears.",
        ),
        parentId: issueFields.parentId.describe(
          "Parent issue (same project); null detaches.",
        ),
        blockedBy: issueFields.blockedBy.describe("Issues blocking this one."),
        blocks: issueFields.blocks.describe("Issues this one blocks."),
        related: issueFields.related.describe(
          "Loosely related issues (symmetric, non-blocking).",
        ),
        comment: issueFields.comment.describe(
          "Optional markdown comment added atomically with this save.",
        ),
      },
    },
    (args) =>
      runLogged(ctx, "save_issue", () => {
        const { id, ...input } = args;
        if (!id) return createIssue(input);
        try {
          const saved = services.issues.updateMany(actor, (tx, update) =>
            updateIssue(tx, update, { id, ...input }),
          );
          return toolResult(issueAck(saved.issue, saved.commentId));
        } catch (err) {
          return explainConflict(err);
        }
      }),
  );

  server.registerTool(
    "batch_update_issues",
    {
      annotations: CREATE_OR_UPDATE,
      description: `Update up to ${MAX_BATCH_UPDATE} issues atomically (all or none). Each item: id plus save_issue's update fields, same meaning. An error names the item to fix. Returns items in input order.`,
      inputSchema: {
        items: z.array(updateItem).min(1).max(MAX_BATCH_UPDATE),
      },
    },
    ({ items }) =>
      runLogged(ctx, "batch_update_issues", () => {
        const acks = services.issues.updateMany(actor, (tx, update) => {
          // Every item is resolved and checked for staleness before the first
          // write: an item can re-stamp another one (a project move takes the
          // sub-issues along), and that is not a concurrent edit.
          const seen = new Map<string, number>();
          const found = items.map(({ id, expectedUpdatedAt }, i) =>
            atItem(`items[${i}] (${id})`, () => {
              const issue = resolveIssue(tx, id);
              const first = seen.get(issue.id);
              if (first !== undefined) {
                throw new ServiceError(
                  "validation_error",
                  `items[${first}] and items[${i}] are the same issue (${issue.identifier}). Merge them into one item. Nothing was saved.`,
                );
              }
              seen.set(issue.id, i);
              try {
                assertFresh(issue, expectedUpdatedAt);
              } catch (err) {
                explainConflict(err);
              }
              return issue;
            }),
          );
          const saved = items.map(
            ({ expectedUpdatedAt: _checked, ...item }, i) =>
              atItem(`items[${i}] (${found[i]?.identifier})`, () =>
                updateIssue(tx, update, item),
              ),
          );
          // Read again for the same reason: the acks carry the final stamps.
          return saved.map(({ issue, commentId }) =>
            issueAck(resolveIssue(tx, issue.id), commentId),
          );
        });
        return toolResult({ items: acks });
      }),
  );

  /**
   * The `ids` form of `get_issue`: found issues in first-seen order, each
   * once, and the refs that name no live issue in `notFound`.
   */
  function readIssues(
    ids: string[],
    include: IssueInclude[],
    page: DetailOptions,
  ) {
    // Case-insensitive: identifiers are, and stored ULIDs are upper case,
    // so a lower-case ULID matches upper-cased (see `findIssues`).
    const live = findIssues(db, ids);
    const seenKeys = new Set<string>();
    const seenIds = new Set<string>();
    const rows: Issue[] = [];
    const notFound: string[] = [];
    for (const ref of ids) {
      const key = ref.toUpperCase();
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const issue = live.get(ref);
      if (!issue) {
        notFound.push(ref);
        continue;
      }
      // An identifier and the ULID of the same issue count once.
      if (seenIds.has(issue.id)) continue;
      seenIds.add(issue.id);
      rows.push(issue);
    }
    const found = services.issues.getMany(rows, detailSections(include));
    const refs = loadRefs(db, found);
    return {
      items: found.map((issue) =>
        presentIssueDetail(db, issue, include, refs, page),
      ),
      ...compactObject({ notFound }),
    };
  }

  function createIssue(args: Omit<UpdateItem, "id">) {
    const { milestone, comment, ...input } = args;
    const { edits, fields } = splitEdits(input);
    assertEdits(edits, true);
    const {
      title,
      project: projectRef,
      expectedUpdatedAt,
      descriptionEdits,
      ...rest
    } = fields;
    if (descriptionEdits) return toolError(DESCRIPTION_EDITS_ON_CREATE);
    if (!title || !projectRef) {
      return toolError(
        "Creating an issue requires 'title' and 'project' (key, name, or id). To update an existing issue pass its 'id'.",
      );
    }
    if (expectedUpdatedAt) {
      return toolError(
        "expectedUpdatedAt only applies when updating (with 'id').",
      );
    }
    const project = resolveProject(db, projectRef);
    const milestoneId = milestone
      ? resolveMilestoneRef(db, project.id, milestone)
      : undefined;
    // On a new issue a replace is an add; `assertEdits` ruled out mixing.
    const adds: SetEdits = {
      addLabels: edits.labels ?? edits.addLabels,
      addBlockedBy: edits.blockedBy ?? edits.addBlockedBy,
      addBlocks: edits.blocks ?? edits.addBlocks,
      addRelated: edits.related ?? edits.addRelated,
    };
    // Issue, labels, relations and comment commit in one transaction: any
    // failure (unknown label or issue, cycle) leaves no half-created issue.
    const saved = saveHook(adds, comment);
    const created = services.issues.create(
      actor,
      { ...rest, title, project: projectRef, milestoneId },
      saved.hook,
    );
    return toolResult(issueAck(created, saved.commentId()));
  }

  /** One `save_issue` update or batch item, inside `updateMany`'s transaction. */
  function updateIssue(tx: Tx, update: UpdateInBatch, item: UpdateItem) {
    const { id, milestone, comment, ...input } = item;
    const { edits, fields } = splitEdits(input);
    assertEdits(edits, false);
    const issue = resolveIssue(tx, id);
    const project = fields.project
      ? resolveProject(tx, fields.project)
      : undefined;
    const milestoneId =
      milestone === undefined || milestone === null
        ? milestone
        : resolveMilestoneRef(tx, project?.id ?? issue.projectId, milestone);
    // The optimistic-concurrency check runs first; then fields, labels,
    // relation sets and deltas, project move and the comment commit
    // atomically: any failure leaves the issue untouched.
    const { labels, ...deltas } = edits;
    const saved = saveHook(deltas, comment);
    const updated = update(
      issue.identifier,
      { ...fields, labels, milestoneId },
      saved.hook,
    );
    // The row the save returned is the stored one: labels, relations and
    // comments never touch the issue row.
    return { issue: updated, commentId: saved.commentId() };
  }

  /**
   * Hook for the save transaction: label deltas, relation sets and deltas
   * (removals before additions), then the comment. `labels` (a replace) is
   * not handled here: `issues.update` applies it itself.
   */
  function saveHook(edits: SetEdits, comment: string | undefined) {
    let commentId: string | undefined;
    const patch = (
      set?: string[],
      add?: string[],
      remove?: string[],
    ): RelationPatch | undefined =>
      set || add || remove ? { set, add, remove } : undefined;
    const hook: IssueUpdateHook = (tx, issue, by) => {
      let changed = false;
      if (edits.removeLabels?.length) {
        changed =
          detachLabels(tx, by, issue.id, edits.removeLabels).length > 0 ||
          changed;
      }
      if (edits.addLabels?.length) {
        changed =
          attachLabels(tx, by, issue.id, edits.addLabels).length > 0 || changed;
      }
      const blockers = {
        blockedBy: patch(
          edits.blockedBy,
          edits.addBlockedBy,
          edits.removeBlockedBy,
        ),
        blocks: patch(edits.blocks, edits.addBlocks, edits.removeBlocks),
      };
      if (blockers.blockedBy || blockers.blocks) {
        changed = patchBlockersTx(tx, by, issue.id, blockers) || changed;
      }
      const related = patch(
        edits.related,
        edits.addRelated,
        edits.removeRelated,
      );
      if (related)
        changed = patchRelatedTx(tx, by, issue.id, related) || changed;
      if (comment !== undefined) {
        commentId = createCommentTx(tx, by, issue.id, { body: comment }).id;
        changed = true;
      }
      return changed;
    };
    return { hook, commentId: () => commentId };
  }
}

export function relationItem(r: {
  identifier: string;
  title: string;
  status: string;
}) {
  return { identifier: r.identifier, title: r.title, status: r.status };
}

/**
 * The blockers still open, as `list_issues` names them: a `brief` read lists
 * relations without their status. Empty unless relations were loaded.
 */
const openBlockers = (issue: IssueDetail) =>
  issue.relations.blockedBy
    .filter((b) => isUnresolvedIssueStatus(b.status))
    .map((b) => b.identifier);

/** A sub-issue in `get_issue`: enough to pick one; get_issue it for the rest. */
function childItem(c: Issue) {
  return compactObject({
    identifier: c.identifier,
    title: c.title,
    status: c.status,
    priority: c.priority || undefined,
  });
}

const nonEmpty = <T extends Record<string, unknown>>(obj: T) =>
  Object.keys(obj).length ? obj : undefined;

/** Which page of comments `get_issue` returns: `cursor` is a previous `commentsNextCursor`. */
export type CommentsPage = { limit?: number; cursor?: string };

/** `brief`: see `presentIssueDetail`. */
type DetailOptions = CommentsPage & { brief?: boolean };

/**
 * One page of an issue's comments, counted back from the newest (by
 * `createdAt`, then id) and returned oldest first, with the total. Replies
 * carry `parentId`. The cursor holds the oldest comment returned, so the
 * next page is everything strictly older: new comments or another limit
 * never repeat or skip one.
 *
 * Read in SQL, whose byte order matches the original `localeCompare` order
 * for the stamps and ids comments are stored with. A cursor in any other
 * form (we never hand one out, but it was accepted) keeps the original
 * in-memory paging, so it answers exactly as before.
 */
function pageComments(db: Db, issueId: string, page: CommentsPage) {
  const limit = page.limit ?? DEFAULT_COMMENTS;
  let before: { createdAt: string; id: string } | undefined;
  if (page.cursor) {
    const c = decodeCursor(page.cursor) as { t?: unknown; i?: unknown };
    if (typeof c.t !== "string" || typeof c.i !== "string") {
      throw new ServiceError("validation_error", "Invalid cursor");
    }
    before = { createdAt: c.t, id: c.i };
  }
  const { comments, total, more } =
    !before || isCanonicalCursor(before)
      ? pageIssueComments(db, issueId, { limit, before })
      : pageCommentsInMemory(db, issueId, limit, before);
  const first = comments[0];
  return {
    comments,
    total,
    ...(first && more
      ? { nextCursor: encodeCursor({ t: first.createdAt, i: first.id }) }
      : {}),
  };
}

/** A stamp as `nowIso` writes it and an upper-case ULID: what our cursors hold. */
function isCanonicalCursor(c: { createdAt: string; id: string }): boolean {
  return (
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(c.createdAt) &&
    /^[0-9A-HJKMNP-TV-Z]{26}$/.test(c.id)
  );
}

/** The original paging, for cursors not in canonical form. */
function pageCommentsInMemory(
  db: Db,
  issueId: string,
  limit: number,
  before: { createdAt: string; id: string },
) {
  const key = (c: { createdAt: string; id: string }) =>
    `${c.createdAt} ${c.id}`;
  const all = listIssueComments(db, issueId).flatMap(
    ({ replies, ...top }): Comment[] => [top, ...replies],
  );
  const oldestFirst = all.sort((a, b) => key(a).localeCompare(key(b)));
  const cut = key(before);
  const older = oldestFirst.filter((x) => key(x).localeCompare(cut) < 0);
  const comments = older.slice(Math.max(older.length - limit, 0));
  return { comments, total: all.length, more: older.length > comments.length };
}

/**
 * The sections `services.issues.get` loads for a `get_issue` include:
 * `presentIssueDetail` reads comments and attachments itself.
 */
function detailSections(include: readonly IssueInclude[]): IssueInclude[] {
  return include.filter((s) => s !== "comments" && s !== "attachments");
}

/**
 * The `get_issue` item: the compact issue with the full description, plus
 * the requested `include` sections, empty ones (and empty relation lists)
 * omitted. `refs` must cover the issue (the `ids` form loads them once for
 * the whole batch). `issue` comes from `services.issues.get` with
 * `detailSections(include)`: comments and attachments are read here, the
 * attachments once for both sections. Comments are one page
 * (`limit` and `cursor`, default the 3 newest) plus the total and a cursor to
 * older ones; REST and the dashboard still get every comment. `brief` cuts
 * the texts, defaults to the newest comment alone, leaves out who created the
 * issue and its dates except `updatedAt`, and lists relations as identifiers.
 */
export function presentIssueDetail(
  db: Db,
  issue: IssueDetail,
  include: readonly IssueInclude[],
  refs: ReturnType<typeof loadRefs>,
  { brief, limit, cursor }: DetailOptions = {},
) {
  const withComments = include.includes("comments");
  const withAttachments = include.includes("attachments");
  const files =
    withComments || withAttachments ? listIssueAttachments(db, issue.id) : [];
  const filesByComment = new Map<string, Attachment[]>();
  if (withComments) {
    for (const a of files) {
      if (!a.commentId) continue;
      const list = filesByComment.get(a.commentId);
      if (list) list.push(a);
      else filesByComment.set(a.commentId, [a]);
    }
  }
  const page = withComments
    ? pageComments(db, issue.id, {
        cursor,
        limit: limit ?? (brief && !cursor ? 1 : DEFAULT_COMMENTS),
      })
    : undefined;
  const relation = (r: RelatedIssue) =>
    brief ? r.identifier : relationItem(r);
  // Full text replaces the list snippet.
  const { descriptionSnippet: _s, ...item } = compactIssue(issue, refs);
  return compactObject({
    ...item,
    ...(brief
      ? briefText({ description: issue.description }, "description")
      : { description: issue.description }),
    ...(brief
      ? { blockedBy: openBlockers(issue) }
      : {
          createdBy: issue.createdBy,
          createdAt: issue.createdAt,
          startedAt: issue.startedAt,
          completedAt: issue.completedAt,
          canceledAt: issue.canceledAt,
        }),
    commentCount: page?.total,
    comments: page?.comments.map((c) => {
      const comment = presentComment(c, filesByComment.get(c.id) ?? []);
      return brief ? briefText(comment, "body") : comment;
    }),
    commentsNextCursor: page?.nextCursor,
    attachments: withAttachments ? files.map(presentAttachment) : undefined,
    children: include.includes("children")
      ? issue.children.map(childItem)
      : undefined,
    relations: include.includes("relations")
      ? nonEmpty(
          compactObject({
            blockedBy: issue.relations.blockedBy.map(relation),
            blocks: issue.relations.blocks.map(relation),
            related: issue.relations.related.map(relation),
          }),
        )
      : undefined,
    activity: include.includes("activity")
      ? issue.activity.map((a) => ({
          type: a.type,
          actor: a.actor,
          data: JSON.parse(a.data) as unknown,
          createdAt: a.createdAt,
        }))
      : undefined,
  });
}
