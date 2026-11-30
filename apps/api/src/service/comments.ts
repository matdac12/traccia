import {
  type Actor,
  type CreateCommentInput,
  createCommentInputSchema,
  type ListCommentsInput,
  listCommentsInputSchema,
  ServiceError,
  type UpdateCommentInput,
  updateCommentInputSchema,
} from "@traccia/shared";
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNull,
  lt,
  or,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { comments, issues } from "../db/schema.js";
import { newId } from "../ids.js";
import { nowIso } from "../time.js";
import {
  type DbHandle,
  flagDeleted,
  parseInput,
  type ServiceContext,
  type Tx,
} from "./context.js";
import { recordActivity, resolveIssue } from "./issues.js";
import { indexComment } from "./search-index.js";

export type Comment = typeof comments.$inferSelect;
/** A top-level comment with its replies (oldest first). Replies never have replies. */
type Flagged<T> = T & { deleted?: boolean };
export type CommentThread = Flagged<Comment> & { replies: Flagged<Comment>[] };

/**
 * Threading is one level deep. Replying to a reply is REJECTED with
 * `validation_error` (not flattened to the root), so a caller never has a
 * comment silently attached somewhere other than where it asked.
 */
function assertReplyable(
  db: DbHandle,
  parentRef: string,
  issueId: string,
): Comment {
  const parent = db
    .select()
    .from(comments)
    .where(and(eq(comments.id, parentRef), isNull(comments.deletedAt)))
    .get();
  if (!parent || parent.issueId !== issueId) {
    throw new ServiceError("not_found", `Comment "${parentRef}" not found`);
  }
  if (parent.parentId !== null) {
    throw new ServiceError(
      "validation_error",
      "Cannot reply to a reply; reply to the top-level comment instead",
      { parentId: parent.id, rootId: parent.parentId },
    );
  }
  return parent;
}

/**
 * Comments of an issue as threads, ordered by `created_at` (id breaks ties).
 * Deleted comments are hidden unless `includeDeleted`; replies of a hidden
 * parent are hidden with it.
 */
export function listIssueComments(
  db: DbHandle,
  issueId: string,
  includeDeleted = false,
): CommentThread[] {
  const plain = db
    .select()
    .from(comments)
    .where(
      includeDeleted
        ? eq(comments.issueId, issueId)
        : and(eq(comments.issueId, issueId), isNull(comments.deletedAt)),
    )
    .orderBy(asc(comments.createdAt), asc(comments.id))
    .all();
  const rows = flagDeleted(plain, includeDeleted);
  const threads = new Map<string, CommentThread>();
  for (const c of rows) {
    if (c.parentId === null) threads.set(c.id, { ...c, replies: [] });
  }
  for (const c of rows) {
    if (c.parentId !== null) threads.get(c.parentId)?.replies.push(c);
  }
  return [...threads.values()];
}

/**
 * One page of an issue's live comments, flat (replies carry `parentId`),
 * read in SQL: the `limit` newest strictly before `before` (by `createdAt`,
 * then id), returned oldest first. A reply of a hidden parent is hidden, as
 * in `listIssueComments`. `total` counts every live comment of the issue and
 * `more` says whether older ones remain before this page.
 */
export function pageIssueComments(
  db: DbHandle,
  issueId: string,
  page: { limit: number; before?: { createdAt: string; id: string } },
): { comments: Comment[]; total: number; more: boolean } {
  const parent = alias(comments, "parent");
  const liveParents = db
    .select({ id: parent.id })
    .from(parent)
    .where(
      and(
        eq(parent.issueId, issueId),
        isNull(parent.deletedAt),
        isNull(parent.parentId),
      ),
    );
  const visible = and(
    eq(comments.issueId, issueId),
    isNull(comments.deletedAt),
    or(isNull(comments.parentId), inArray(comments.parentId, liveParents)),
  );
  const { before } = page;
  const rows = db
    .select()
    .from(comments)
    .where(
      and(
        visible,
        before
          ? or(
              lt(comments.createdAt, before.createdAt),
              and(
                eq(comments.createdAt, before.createdAt),
                lt(comments.id, before.id),
              ),
            )
          : undefined,
      ),
    )
    .orderBy(desc(comments.createdAt), desc(comments.id))
    .limit(page.limit + 1)
    .all();
  const total =
    db.select({ n: count() }).from(comments).where(visible).get()?.n ?? 0;
  return {
    comments: rows.slice(0, page.limit).reverse(),
    total,
    more: rows.length > page.limit,
  };
}

/**
 * Adds a comment (with its search row and `comment_added` activity) inside
 * the caller's transaction, so it commits or rolls back with that write.
 * `issueRef` is an identifier or ULID; a missing or deleted issue is `not_found`.
 */
export function createCommentTx(
  tx: Tx,
  actor: Actor,
  issueRef: string,
  input: CreateCommentInput,
): Comment {
  const data = parseInput(createCommentInputSchema, input);
  const issue = resolveIssue(tx, issueRef);
  const parent = data.parentId
    ? assertReplyable(tx, data.parentId, issue.id)
    : null;
  const now = nowIso();
  const comment = tx
    .insert(comments)
    .values({
      id: newId(),
      issueId: issue.id,
      parentId: parent?.id ?? null,
      body: data.body,
      actor,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();
  indexComment(tx, comment);
  recordActivity(
    tx,
    issue.id,
    actor,
    "comment_added",
    { commentId: comment.id, parentId: comment.parentId },
    now,
  );
  return comment;
}

export function createCommentsService(ctx: ServiceContext) {
  return {
    /** `issueRef` is an identifier or ULID; a missing or deleted issue is `not_found`. */
    create(actor: Actor, issueRef: string, input: CreateCommentInput): Comment {
      return ctx.write((tx) => createCommentTx(tx, actor, issueRef, input));
    },

    /**
     * Replaces the body and bumps `updated_at`. Deleted comments are
     * `not_found`; editing another actor's comment is `forbidden`.
     */
    update(
      actor: Actor,
      commentId: string,
      input: UpdateCommentInput,
    ): Comment {
      const data = parseInput(updateCommentInputSchema, input);
      return ctx.write((tx) => {
        const existing = tx
          .select()
          .from(comments)
          .where(and(eq(comments.id, commentId), isNull(comments.deletedAt)))
          .get();
        if (!existing) {
          throw new ServiceError(
            "not_found",
            `Comment "${commentId}" not found`,
          );
        }
        if (existing.actor !== actor) {
          throw new ServiceError(
            "forbidden",
            "Only the actor who wrote a comment may edit it",
          );
        }
        const updated = tx
          .update(comments)
          .set({ body: data.body, updatedAt: nowIso() })
          .where(eq(comments.id, commentId))
          .returning()
          .get();
        // A comment of a soft-deleted issue stays out of the index until restore.
        const owner = tx
          .select({ deletedAt: issues.deletedAt })
          .from(issues)
          .where(eq(issues.id, updated.issueId))
          .get();
        if (owner?.deletedAt === null) indexComment(tx, updated);
        return updated;
      });
    },

    list(issueRef: string, input: ListCommentsInput = {}): CommentThread[] {
      const data = parseInput(listCommentsInputSchema, input);
      const issue = resolveIssue(ctx.db, issueRef);
      return listIssueComments(ctx.db, issue.id, data.includeDeleted);
    },
  };
}

export type CommentsService = ReturnType<typeof createCommentsService>;
