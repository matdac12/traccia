import {
  type Actor,
  type IssueInclude,
  mcpPaginationShape,
  ServiceError,
} from "@traccia/shared";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/connection.js";
import type { DbHandle } from "../../service/context.js";
import { milestones } from "../../db/schema.js";
import { createCommentTx } from "../../service/comments.js";
import {
  type IssueDetail,
  type IssueUpdateHook,
  resolveIssue,
} from "../../service/issues.js";
import { attachLabels, detachLabels } from "../../service/labels.js";
import { resolveProject } from "../../service/projects.js";
import {
  loadRelations,
  patchBlockersTx,
  patchRelatedTx,
  type RelationPatch,
} from "../../service/relations.js";
import { decodeCursor, encodeCursor } from "../../rest/pagination.js";
import { resolveUpdatedAfter } from "../duration.js";
import { toolError, toolResult } from "../errors.js";
import { CREATE_OR_UPDATE, READ_ONLY } from "./helpers.js";
import type { McpContext } from "../server.js";
import {
  attachmentsByComment,
  compactIssue,
  compactIssues,
  compactObject,
  loadRefs,
  presentAttachment,
  presentComment,
} from "./present.js";
import { runLogged } from "./run.js";
import { mcpServices } from "./services.js";

export const STATUS_HELP =
  "Backlog, Todo, In Progress, In Review, Done or Canceled (case-insensitive; in_progress style ok).";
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

/** Most issues one `get_issue` call reads with `ids`. */
export const MAX_BATCH_GET = 20;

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
          .describe("Full-text search (titles, descriptions, comments)."),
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
      },
    },
    (args) =>
      runLogged(ctx, "list_issues", () => {
        const { query, parentId, updatedAfter, ...rest } = args;
        const page = services.issues.list({
          ...rest,
          q: query,
          parent: parentId,
          updatedAfter: updatedAfter
            ? resolveUpdatedAfter(updatedAfter)
            : undefined,
        });
        return toolResult({
          items: compactIssues(db, page.items),
          ...compactObject({ nextCursor: page.nextCursor }),
        });
      }),
  );

  server.registerTool(
    "get_issue",
    {
      annotations: READ_ONLY,
      description: `Get one issue (id) with its full markdown description, or up to ${MAX_BATCH_GET} (ids) as { items, notFound }. \`include\` defaults to comments, attachments, children, relations for id and to children, relations for ids; add 'activity' for the change log. Comments: the 3 newest (oldest first) plus commentCount; pass commentsNextCursor as commentsCursor for older ones.`,
      inputSchema: {
        id: z.string().optional().describe("Issue identifier (ABC-123)."),
        ids: z
          .array(z.string())
          .min(1)
          .max(MAX_BATCH_GET)
          .optional()
          .describe("Several identifiers or ids; unknown ones go to notFound."),
        include: z.array(z.enum(INCLUDES)).optional(),
        ...commentsPageShape,
      },
    },
    ({ id, ids, include, commentsLimit, commentsCursor }) =>
      runLogged(ctx, "get_issue", () => {
        if ((id === undefined) === (ids === undefined)) {
          return toolError(
            "Pass exactly one of 'id' or 'ids': id reads one issue, ids up to 20.",
          );
        }
        const page = { limit: commentsLimit, cursor: commentsCursor };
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
        const issue = services.issues.get(id as string, sections);
        const refs = loadRefs(db, [issue, ...issue.children]);
        return toolResult(presentIssueDetail(db, issue, sections, refs, page));
      }),
  );

  server.registerTool(
    "save_issue",
    {
      annotations: CREATE_OR_UPDATE,
      description:
        "Create (no id; needs title + project) or update (with id; only given fields change). `labels`, `blockedBy`, `blocks`, `related` REPLACE the whole set; `add*`/`remove*` (e.g. addLabels, removeBlockedBy) edit it instead, never both on one set. Labels must exist (save_issue_label). `comment` is added in the same atomic write. Prefer descriptionEdits over description for small changes on long issues. `project` on update moves the issue (identifier kept; parent/milestone reset). expectedUpdatedAt fails on concurrent edits.",
      inputSchema: {
        id: z.string().optional(),
        title: z.string().optional(),
        project: z.string().optional().describe("Project key, name or id."),
        description: z
          .string()
          .optional()
          .describe("Markdown; replaces the whole text."),
        descriptionEdits: z
          .array(z.object({ oldText: z.string().min(1), newText: z.string() }))
          .min(1)
          .max(20)
          .optional()
          .describe(
            "Update only, not with description: exact replacements applied in order; each oldText must match once.",
          ),
        status: status.optional().describe(`${STATUS_HELP} Default: Backlog.`),
        priority: priority.optional(),
        estimate: z.number().int().min(0).nullable().optional(),
        assignee: z
          .enum(["agent", "you"])
          .nullable()
          .optional()
          .describe("null unassigns."),
        labels: z.array(z.string()).optional(),
        milestone: z
          .string()
          .nullable()
          .optional()
          .describe("Milestone name or id; null clears."),
        parentId: z
          .string()
          .nullable()
          .optional()
          .describe("Parent issue (same project); null detaches."),
        blockedBy: z
          .array(z.string())
          .optional()
          .describe("Issues blocking this one."),
        blocks: z
          .array(z.string())
          .optional()
          .describe("Issues this one blocks."),
        related: z
          .array(z.string())
          .optional()
          .describe("Loosely related issues (symmetric, non-blocking)."),
        addLabels: refs,
        removeLabels: refs,
        addBlockedBy: refs,
        removeBlockedBy: refs,
        addBlocks: refs,
        removeBlocks: refs,
        addRelated: refs,
        removeRelated: refs,
        comment: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            "Optional markdown comment added atomically with this save.",
          ),
        expectedUpdatedAt: z.string().optional(),
      },
    },
    (args) =>
      runLogged(ctx, "save_issue", () => {
        const { id, milestone, comment, ...input } = args;
        const { edits, fields } = splitEdits(input);
        assertEdits(edits, !id);
        try {
          return id
            ? updateIssue(id, fields, milestone, edits, comment)
            : createIssue(fields, milestone, edits, comment);
        } catch (err) {
          return explainConflict(err);
        }
      }),
  );

  /**
   * The `ids` form of `get_issue`: found issues in first-seen order, each
   * once, and the refs that name no live issue in `notFound`.
   */
  function readIssues(
    ids: string[],
    include: IssueInclude[],
    page: CommentsPage,
  ) {
    /** The issue, or undefined if `ref` names no live issue. */
    const find = (ref: string): IssueDetail | undefined => {
      try {
        return services.issues.get(ref, include);
      } catch (err) {
        if (err instanceof ServiceError && err.code === "not_found") {
          return undefined;
        }
        throw err;
      }
    };
    const seenKeys = new Set<string>();
    const seenIds = new Set<string>();
    const found: IssueDetail[] = [];
    const notFound: string[] = [];
    for (const ref of ids) {
      // Case-insensitive: identifiers are, and stored ULIDs are upper
      // case, so a lower-case ULID is retried upper-cased.
      const key = ref.toUpperCase();
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const issue = find(ref) ?? (key === ref ? undefined : find(key));
      if (!issue) {
        notFound.push(ref);
        continue;
      }
      // An identifier and the ULID of the same issue count once.
      if (seenIds.has(issue.id)) continue;
      seenIds.add(issue.id);
      found.push(issue);
    }
    const refs = loadRefs(
      db,
      found.flatMap((issue) => [issue, ...issue.children]),
    );
    return {
      items: found.map((issue) =>
        presentIssueDetail(db, issue, include, refs, page),
      ),
      ...compactObject({ notFound }),
    };
  }

  type Fields = {
    title?: string;
    project?: string;
    description?: string;
    descriptionEdits?: Array<{ oldText: string; newText: string }>;
    status?: string;
    priority?: string | number;
    estimate?: number | null;
    assignee?: "agent" | "you" | null;
    parentId?: string | null;
    expectedUpdatedAt?: string;
  };

  function createIssue(
    fields: Fields,
    milestone: string | null | undefined,
    edits: SetEdits,
    comment: string | undefined,
  ) {
    const {
      title,
      project: projectRef,
      expectedUpdatedAt,
      descriptionEdits,
      ...rest
    } = fields;
    if (descriptionEdits) {
      return toolError(
        "descriptionEdits only applies when updating (with 'id'); pass 'description' to create.",
      );
    }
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
    return presentSaved(
      created.identifier,
      hasRelations(edits),
      saved.commentId(),
    );
  }

  function updateIssue(
    id: string,
    fields: Fields,
    milestone: string | null | undefined,
    edits: SetEdits,
    comment: string | undefined,
  ) {
    const issue = resolveIssue(db, id);
    const project = fields.project
      ? resolveProject(db, fields.project)
      : undefined;
    const milestoneId =
      milestone === undefined || milestone === null
        ? milestone
        : resolveMilestoneRef(db, project?.id ?? issue.projectId, milestone);
    // The optimistic-concurrency check runs first; then fields, labels,
    // relation sets and deltas, project move and the comment commit
    // atomically: any failure leaves the issue untouched.
    const { labels, ...deltas } = edits;
    const saved = saveHook(deltas, comment);
    services.issues.update(
      actor,
      issue.identifier,
      { ...fields, labels, milestoneId },
      saved.hook,
    );
    return presentSaved(
      issue.identifier,
      hasRelations(edits),
      saved.commentId(),
    );
  }

  function hasRelations(edits: SetEdits): boolean {
    return SET_DIMENSIONS.slice(1)
      .flat()
      .some((key) => edits[key] !== undefined);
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

  function presentSaved(
    identifier: string,
    withRelations: boolean,
    commentId?: string,
  ) {
    const fresh = resolveIssue(db, identifier);
    const relations = withRelations
      ? (() => {
          const r = loadRelations(db, fresh.id);
          return {
            blockedBy: r.blockedBy.map(relationItem),
            blocks: r.blocks.map(relationItem),
            related: r.related.map(relationItem),
          };
        })()
      : undefined;
    return toolResult(
      compactObject({
        ...compactIssue(fresh, loadRefs(db, [fresh])),
        relations,
        commentId,
      }),
    );
  }
}

export function relationItem(r: {
  identifier: string;
  title: string;
  status: string;
}) {
  return { identifier: r.identifier, title: r.title, status: r.status };
}

/** Which page of comments `get_issue` returns: `cursor` is a previous `commentsNextCursor`. */
export type CommentsPage = { limit?: number; cursor?: string };

/**
 * One page of an issue's comments, counted back from the newest (by
 * `createdAt`, then id) and returned oldest first. Replies carry `parentId`.
 */
function pageComments<T extends { id: string; createdAt: string }>(
  all: T[],
  page: CommentsPage,
): { comments: T[]; nextCursor?: string } {
  const limit = page.limit ?? DEFAULT_COMMENTS;
  let offset = 0;
  if (page.cursor) {
    const c = decodeCursor(page.cursor) as { c?: unknown };
    if (typeof c.c !== "number" || !Number.isInteger(c.c) || c.c < 0) {
      throw new ServiceError("validation_error", "Invalid cursor");
    }
    offset = c.c;
  }
  const oldestFirst = [...all].sort((a, b) =>
    a.createdAt === b.createdAt
      ? a.id.localeCompare(b.id)
      : a.createdAt.localeCompare(b.createdAt),
  );
  const end = Math.max(oldestFirst.length - offset, 0);
  const next = offset + limit;
  return {
    comments: oldestFirst.slice(Math.max(end - limit, 0), end),
    ...(next < all.length ? { nextCursor: encodeCursor({ c: next }) } : {}),
  };
}

/**
 * The `get_issue` item: the compact issue with the full description, plus
 * the requested `include` sections. `refs` must cover the issue and its
 * children (the `ids` form loads them once for the whole batch). Comments are
 * one page (`commentsPage`, default the 3 newest) plus the total and a
 * cursor to older ones; REST and the dashboard still get every comment.
 */
export function presentIssueDetail(
  db: Db,
  issue: IssueDetail,
  include: readonly IssueInclude[],
  refs: ReturnType<typeof loadRefs>,
  commentsPage: CommentsPage = {},
) {
  const withComments = include.includes("comments");
  const withAttachments = withComments
    ? attachmentsByComment(db, issue.id)
    : new Map();
  const flat = issue.comments.flatMap(({ replies, ...top }) => [
    top,
    ...replies,
  ]);
  const page = withComments ? pageComments(flat, commentsPage) : undefined;
  // Full text replaces the list snippet.
  const { descriptionSnippet: _s, ...item } = compactIssue(issue, refs);
  return compactObject({
    ...item,
    description: issue.description,
    createdBy: issue.createdBy,
    createdAt: issue.createdAt,
    startedAt: issue.startedAt,
    completedAt: issue.completedAt,
    canceledAt: issue.canceledAt,
    commentCount: withComments ? flat.length : undefined,
    comments: page?.comments.map((c) =>
      presentComment(c, withAttachments.get(c.id) ?? []),
    ),
    commentsNextCursor: page?.nextCursor,
    attachments: include.includes("attachments")
      ? issue.attachments.map(presentAttachment)
      : undefined,
    children: include.includes("children")
      ? issue.children.map((c) => compactIssue(c, refs))
      : undefined,
    relations: include.includes("relations")
      ? {
          blockedBy: issue.relations.blockedBy.map(relationItem),
          blocks: issue.relations.blocks.map(relationItem),
          related: issue.relations.related.map(relationItem),
        }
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
