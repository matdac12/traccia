import { type Actor, ServiceError } from "@traccia/shared";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { canPurge } from "../auth/permissions.js";
import {
  activity,
  attachments,
  comments,
  documents,
  issueLabels,
  issueRelations,
  issues,
  labels,
  memories,
  milestones,
  projects,
  todoReferences,
  todos,
} from "../db/schema.js";
import { newId } from "../ids.js";
import { decodeCursor, encodeCursor } from "../rest/pagination.js";
import { StorageNotFoundError } from "../storage/storage.js";
import { nowIso } from "../time.js";
import { parseInput, type ServiceContext, type Tx } from "./context.js";
import { loadSubtree } from "./hierarchy.js";
import { recordActivity } from "./issues.js";
import { resolveProject } from "./projects.js";
import {
  reindexIssues,
  reindexKnowledge,
  removeFromSearchIndex,
} from "./search-index.js";

/**
 * Soft delete, restore, purge and the Trash listing (ADR 0004).
 *
 * Batch mechanism (reuse this from other services)
 * ------------------------------------------------
 * A delete stamps `deleted_at` + one shared `deleted_batch` ULID on the
 * target and every live dependent, in ONE transaction. Rows that were already
 * deleted keep their earlier batch, so restore brings back exactly what that
 * action deleted. Cascade rules:
 *
 *   project    -> its milestones, issues, and their comments + attachments,
 *                 memories and documents
 *   milestone  -> itself only; its issues stay live and get `milestone_id`
 *                 cleared (one `milestone_changed` activity row each)
 *   issue      -> its sub-issue subtree, comments + attachments
 *   comment    -> its replies and the attachments tied to them
 *   attachment -> itself
 *   memory     -> itself (ADR 0014)
 *   document   -> itself; its file goes after commit on purge, unless another
 *                 document still shares the content-addressed object
 *   todo       -> its live Sub-to-dos (Personal Space, ADR 0017); a Sub-to-do
 *                 alone goes alone. Purge also drops their `todo_references`.
 *                 To-dos carry no activity or search rows, and purge is
 *                 reserved for `you`: `canPurge` refuses an `agent` even with
 *                 `ALLOW_AGENT_PURGE=true` (TRC-157).
 *
 * Restoring a milestone re-links the issues that lost it (found through their
 * `milestone_deleted` activity rows), unless an issue was given another
 * milestone, or moved to another project, in the meantime. Purge also drops the
 * activity of purged issues and project-scoped labels, as foreign keys require.
 *
 * Other services never stamp `deleted_at` themselves. To delete an
 * attachment (TRC-29) call `trash.delete(actor, "attachment", id)` from
 * the transport, or `softDeleteAttachment(tx, actor, id)` to join a larger
 * transaction. Files stay on disk until the row is purged.
 *
 * Delete and restore also set `updated_at` on projects, milestones, issues and
 * comments (attachments have no such column), so `updatedAfter` change probes
 * such as the dashboard's live refresh see them (TRC-90). A stale
 * `expectedUpdatedAt` therefore conflicts after a delete + restore, by design.
 *
 * Purge is a separate second step: only on already-deleted items, only if
 * `canPurge(actor, config, type)`; agents may always purge memories and
 * documents (ADR 0015) and never To-dos. It removes rows, activity of purged issues, search rows
 * and (after commit, via the storage interface) attachment files. The issue
 * key counter is untouched, so issue numbers are never reused.
 */

export const TRASH_TYPES = [
  "project",
  "milestone",
  "issue",
  "comment",
  "attachment",
  "memory",
  "document",
  "todo",
] as const;
export type TrashType = (typeof TRASH_TYPES)[number];

export type DeleteResult = {
  type: TrashType;
  id: string;
  /** Shared by everything this delete hid; pass any member to `restore`. */
  batch: string;
  counts: Counts;
  /** Human identifier (`MAT-3`); issues only. */
  identifier?: string;
  /** Issue title, project/milestone name, comment snippet or attachment filename. */
  title: string;
};
export type RestoreResult = Omit<DeleteResult, "id"> & { id: string };
export type PurgeResult = {
  type: TrashType;
  id: string;
  counts: Counts;
  /** Storage keys that could not be removed (rows are already gone). */
  failedFiles: string[];
};

type Counts = {
  projects: number;
  milestones: number;
  issues: number;
  comments: number;
  attachments: number;
  memories: number;
  documents: number;
  todos: number;
};
export type TrashItem = {
  type: TrashType;
  id: string;
  /** Project/milestone name, issue identifier + title, comment excerpt or filename. */
  label: string;
  deletedAt: string;
  deletedBatch: string | null;
  /** Owning issue for comments and attachments. */
  issueId: string | null;
  /** Parent issue, for sub-issues; parent To-do, for Sub-to-dos. */
  parentId: string | null;
  /** Project the item belongs to (a project is its own); null only for legacy rows. */
  projectId: string | null;
  projectName: string | null;
  /** Actor that deleted it; null for rows deleted before this was recorded. */
  deletedBy: Actor | null;
  deleted: true;
};

export const listTrashInputSchema = z.object({
  type: z.enum(TRASH_TYPES).optional(),
  limit: z.number().int().min(1).max(250).optional(),
  cursor: z.string().min(1).optional(),
});
export type ListTrashInput = z.infer<typeof listTrashInputSchema>;

const notFound = (type: TrashType, ref: string) =>
  new ServiceError("not_found", `${type} "${ref}" not found`);

type Sets = {
  projectIds: string[];
  milestoneIds: string[];
  issueIds: string[];
  commentIds: string[];
  attachmentIds: string[];
  memoryIds: string[];
  documentIds: string[];
  todoIds: string[];
};

const countsOf = (s: Sets): Counts => ({
  projects: s.projectIds.length,
  milestones: s.milestoneIds.length,
  issues: s.issueIds.length,
  comments: s.commentIds.length,
  attachments: s.attachmentIds.length,
  memories: s.memoryIds.length,
  documents: s.documentIds.length,
  todos: s.todoIds.length,
});

const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

/** Comments + attachments hanging off `issueIds`, filtered by `liveOnly`. */
function loadIssueDependents(tx: Tx, issueIds: string[], liveOnly: boolean) {
  if (issueIds.length === 0) return { commentIds: [], attachmentIds: [] };
  const commentRows = tx
    .select({ id: comments.id })
    .from(comments)
    .where(
      and(
        inArray(comments.issueId, issueIds),
        liveOnly ? isNull(comments.deletedAt) : undefined,
      ),
    )
    .all();
  const attachmentRows = tx
    .select({ id: attachments.id })
    .from(attachments)
    .where(
      and(
        inArray(attachments.issueId, issueIds),
        liveOnly ? isNull(attachments.deletedAt) : undefined,
      ),
    )
    .all();
  return { commentIds: ids(commentRows), attachmentIds: ids(attachmentRows) };
}

/** Comment + its replies, and the attachments tied to any of them. */
function loadCommentThread(tx: Tx, commentId: string, liveOnly: boolean) {
  const live = (col: AnySQLiteColumn) => (liveOnly ? isNull(col) : undefined);
  const rows = tx
    .select({ id: comments.id })
    .from(comments)
    .where(
      and(
        or(eq(comments.id, commentId), eq(comments.parentId, commentId)),
        live(comments.deletedAt),
      ),
    )
    .all();
  const commentIds = ids(rows);
  const attachmentRows = tx
    .select({ id: attachments.id })
    .from(attachments)
    .where(
      and(
        inArray(attachments.commentId, commentIds),
        live(attachments.deletedAt),
      ),
    )
    .all();
  return { commentIds, attachmentIds: ids(attachmentRows) };
}

/**
 * Everything `type`/`id` takes with it. `liveOnly` (soft delete) skips rows
 * that are already deleted so they keep their earlier batch; purge takes all
 * of them because foreign keys require it.
 */
function collect(tx: Tx, type: TrashType, id: string, liveOnly: boolean): Sets {
  const empty: Sets = {
    projectIds: [],
    milestoneIds: [],
    issueIds: [],
    commentIds: [],
    attachmentIds: [],
    memoryIds: [],
    documentIds: [],
    todoIds: [],
  };
  const live = (col: AnySQLiteColumn) => (liveOnly ? isNull(col) : undefined);
  switch (type) {
    case "project": {
      const issueIds = ids(
        tx
          .select({ id: issues.id })
          .from(issues)
          .where(and(eq(issues.projectId, id), live(issues.deletedAt)))
          .all(),
      );
      return {
        ...empty,
        projectIds: [id],
        milestoneIds: ids(
          tx
            .select({ id: milestones.id })
            .from(milestones)
            .where(
              and(eq(milestones.projectId, id), live(milestones.deletedAt)),
            )
            .all(),
        ),
        issueIds,
        ...loadIssueDependents(tx, issueIds, liveOnly),
        memoryIds: ids(
          tx
            .select({ id: memories.id })
            .from(memories)
            .where(and(eq(memories.projectId, id), live(memories.deletedAt)))
            .all(),
        ),
        documentIds: ids(
          tx
            .select({ id: documents.id })
            .from(documents)
            .where(and(eq(documents.projectId, id), live(documents.deletedAt)))
            .all(),
        ),
      };
    }
    case "milestone":
      return { ...empty, milestoneIds: [id] };
    case "issue": {
      const root = tx.select().from(issues).where(eq(issues.id, id)).get();
      if (!root) return empty;
      const issueIds = loadSubtree(tx, root)
        .rows.filter((r) => !liveOnly || r.deletedAt === null)
        .map((r) => r.id);
      return {
        ...empty,
        issueIds,
        ...loadIssueDependents(tx, issueIds, liveOnly),
      };
    }
    case "comment":
      return { ...empty, ...loadCommentThread(tx, id, liveOnly) };
    case "attachment":
      return { ...empty, attachmentIds: [id] };
    case "memory":
      return { ...empty, memoryIds: [id] };
    case "document":
      return { ...empty, documentIds: [id] };
    case "todo":
      return {
        ...empty,
        todoIds: [
          id,
          ...ids(
            tx
              .select({ id: todos.id })
              .from(todos)
              .where(and(eq(todos.parentId, id), live(todos.deletedAt)))
              .all(),
          ),
        ],
      };
  }
}

function stamp(
  tx: Tx,
  s: Sets,
  batch: string,
  now: string,
  actor: Actor,
): void {
  // `updatedAt` moves with the delete so change probes (`updatedAfter`) see it;
  // attachments have no such column.
  const mark = { deletedAt: now, deletedBatch: batch, deletedBy: actor };
  const touched = { ...mark, updatedAt: now };
  if (s.projectIds.length)
    tx.update(projects)
      .set(touched)
      .where(inArray(projects.id, s.projectIds))
      .run();
  if (s.milestoneIds.length)
    tx.update(milestones)
      .set(touched)
      .where(inArray(milestones.id, s.milestoneIds))
      .run();
  if (s.issueIds.length)
    tx.update(issues).set(touched).where(inArray(issues.id, s.issueIds)).run();
  if (s.commentIds.length)
    tx.update(comments)
      .set(touched)
      .where(inArray(comments.id, s.commentIds))
      .run();
  if (s.attachmentIds.length)
    tx.update(attachments)
      .set(mark)
      .where(inArray(attachments.id, s.attachmentIds))
      .run();
  if (s.memoryIds.length)
    tx.update(memories)
      .set(touched)
      .where(inArray(memories.id, s.memoryIds))
      .run();
  if (s.documentIds.length)
    tx.update(documents)
      .set(touched)
      .where(inArray(documents.id, s.documentIds))
      .run();
  if (s.todoIds.length)
    tx.update(todos).set(touched).where(inArray(todos.id, s.todoIds)).run();
}

/** Loads a row of `type` by id, deleted or not. Issues also accept an identifier. */
function load(tx: Tx, type: TrashType, ref: string) {
  switch (type) {
    case "project":
      try {
        return resolveProject(tx, ref, { includeDeleted: true });
      } catch (e) {
        if (e instanceof ServiceError && e.code === "not_found")
          return undefined;
        throw e;
      }
    case "milestone":
      return tx.select().from(milestones).where(eq(milestones.id, ref)).get();
    case "issue":
      return tx
        .select()
        .from(issues)
        .where(or(eq(issues.id, ref), eq(issues.identifier, ref.toUpperCase())))
        .get();
    case "comment":
      return tx.select().from(comments).where(eq(comments.id, ref)).get();
    case "attachment":
      return tx.select().from(attachments).where(eq(attachments.id, ref)).get();
    case "memory":
      return tx.select().from(memories).where(eq(memories.id, ref)).get();
    case "document":
      return tx.select().from(documents).where(eq(documents.id, ref)).get();
    case "todo":
      return tx.select().from(todos).where(eq(todos.id, ref)).get();
  }
}

/** Soft-deletes one attachment inside `tx`; for callers composing a larger transaction. */
export function softDeleteAttachment(
  tx: Tx,
  actor: Actor,
  attachmentId: string,
): DeleteResult {
  return softDelete(tx, actor, "attachment", attachmentId);
}

/** Human-facing name of a loaded row, so callers can confirm what they acted on. */
function describeRow(
  type: TrashType,
  row: Record<string, unknown>,
): { identifier?: string; title: string } {
  switch (type) {
    case "issue":
      return {
        identifier: String(row.identifier),
        title: String(row.title),
      };
    case "comment":
      return { title: String(row.body).slice(0, 80) };
    case "attachment":
    case "document":
      return { title: String(row.filename) };
    case "memory":
    case "todo":
      return { title: String(row.title) };
    default:
      return { title: String(row.name) };
  }
}

function softDelete(
  tx: Tx,
  actor: Actor,
  type: TrashType,
  ref: string,
): DeleteResult {
  const row = load(tx, type, ref);
  if (!row || row.deletedAt) throw notFound(type, ref);
  const id = row.id;
  const batch = newId();
  const now = nowIso();
  const sets = collect(tx, type, id, true);
  stamp(tx, sets, batch, now, actor);

  if (type === "milestone") {
    // Issues keep living: only their milestone link goes (deleted ones too, so
    // a later restore of such an issue never points at a deleted milestone).
    const linked = tx
      .select()
      .from(issues)
      .where(eq(issues.milestoneId, id))
      .all();
    for (const issue of linked) {
      tx.update(issues)
        .set({
          milestoneId: null,
          ...(issue.deletedAt ? {} : { updatedAt: now }),
        })
        .where(eq(issues.id, issue.id))
        .run();
      recordActivity(
        tx,
        issue.id,
        actor,
        "milestone_changed",
        { from: id, to: null, cause: "milestone_deleted", batch },
        now,
      );
    }
  }

  // Activity rows (issues carry the timeline). A project/issue delete writes
  // one `issue_deleted` per hidden issue; comment/attachment deletes write
  // their own type on the owning issue.
  const base = { batch, via: type, viaId: id };
  const commentRows = sets.commentIds.length
    ? tx
        .select()
        .from(comments)
        .where(inArray(comments.id, sets.commentIds))
        .all()
    : [];
  for (const issueId of sets.issueIds) {
    recordActivity(tx, issueId, actor, "issue_deleted", base, now);
  }
  if (type === "comment" || type === "attachment") {
    for (const c of commentRows) {
      recordActivity(
        tx,
        c.issueId,
        actor,
        "comment_deleted",
        { ...base, commentId: c.id },
        now,
      );
    }
    const attRows = sets.attachmentIds.length
      ? tx
          .select()
          .from(attachments)
          .where(inArray(attachments.id, sets.attachmentIds))
          .all()
      : [];
    for (const a of attRows) {
      recordActivity(
        tx,
        a.issueId,
        actor,
        "attachment_deleted",
        { ...base, attachmentId: a.id },
        now,
      );
    }
  }

  removeFromSearchIndex(tx, {
    refIds: [...sets.commentIds, ...sets.memoryIds, ...sets.documentIds],
    issueIds: sets.issueIds,
  });
  return {
    type,
    id,
    batch,
    counts: countsOf(sets),
    ...describeRow(type, row),
  };
}

function restoreBatch(
  tx: Tx,
  actor: Actor,
  type: TrashType,
  ref: string,
): RestoreResult {
  const row = load(tx, type, ref);
  if (!row) throw notFound(type, ref);
  if (!row.deletedAt) {
    throw new ServiceError("conflict", `${type} "${ref}" is not deleted`);
  }
  assertRestorable(tx, type, row);
  const batch = row.deletedBatch;

  const byBatch = <T extends { deletedBatch: unknown; id: unknown }>(
    t: T,
    selfId: string,
  ) => (batch ? eq(t.deletedBatch as never, batch) : eq(t.id as never, selfId));
  const sets: Sets = {
    projectIds: ids(
      tx
        .select({ id: projects.id })
        .from(projects)
        .where(byBatch(projects, row.id))
        .all(),
    ),
    milestoneIds: ids(
      tx
        .select({ id: milestones.id })
        .from(milestones)
        .where(byBatch(milestones, row.id))
        .all(),
    ),
    issueIds: ids(
      tx
        .select({ id: issues.id })
        .from(issues)
        .where(byBatch(issues, row.id))
        .all(),
    ),
    commentIds: ids(
      tx
        .select({ id: comments.id })
        .from(comments)
        .where(byBatch(comments, row.id))
        .all(),
    ),
    attachmentIds: ids(
      tx
        .select({ id: attachments.id })
        .from(attachments)
        .where(byBatch(attachments, row.id))
        .all(),
    ),
    memoryIds: ids(
      tx
        .select({ id: memories.id })
        .from(memories)
        .where(byBatch(memories, row.id))
        .all(),
    ),
    documentIds: ids(
      tx
        .select({ id: documents.id })
        .from(documents)
        .where(byBatch(documents, row.id))
        .all(),
    ),
    todoIds: ids(
      tx
        .select({ id: todos.id })
        .from(todos)
        .where(byBatch(todos, row.id))
        .all(),
    ),
  };
  const now = nowIso();
  const clear = { deletedAt: null, deletedBatch: null, deletedBy: null };
  const revived = { ...clear, updatedAt: now };
  if (sets.projectIds.length)
    tx.update(projects)
      .set(revived)
      .where(inArray(projects.id, sets.projectIds))
      .run();
  if (sets.milestoneIds.length)
    tx.update(milestones)
      .set(revived)
      .where(inArray(milestones.id, sets.milestoneIds))
      .run();
  if (sets.issueIds.length)
    tx.update(issues)
      .set(revived)
      .where(inArray(issues.id, sets.issueIds))
      .run();
  if (sets.commentIds.length)
    tx.update(comments)
      .set(revived)
      .where(inArray(comments.id, sets.commentIds))
      .run();
  if (sets.attachmentIds.length)
    tx.update(attachments)
      .set(clear)
      .where(inArray(attachments.id, sets.attachmentIds))
      .run();
  if (sets.memoryIds.length)
    tx.update(memories)
      .set(revived)
      .where(inArray(memories.id, sets.memoryIds))
      .run();
  if (sets.documentIds.length)
    tx.update(documents)
      .set(revived)
      .where(inArray(documents.id, sets.documentIds))
      .run();
  if (sets.todoIds.length)
    tx.update(todos).set(revived).where(inArray(todos.id, sets.todoIds)).run();

  // A restored issue gets `issue_restored`; a restored comment/attachment
  // records its own type on the owning issue with the ids in `data` (the issue
  // itself was never hidden).
  const base = { batch, via: type, viaId: row.id };
  for (const issueId of sets.issueIds) {
    recordActivity(tx, issueId, actor, "issue_restored", base, now);
  }
  if (type === "comment" || type === "attachment") {
    const owner = (row as { issueId: string }).issueId;
    recordActivity(
      tx,
      owner,
      actor,
      type === "comment" ? "comment_restored" : "attachment_restored",
      {
        ...base,
        commentIds: sets.commentIds,
        attachmentIds: sets.attachmentIds,
      },
      now,
    );
  }
  if (type === "milestone") relinkIssues(tx, actor, row.id, now);
  // Re-adds each affected issue and its live comments (a restored comment
  // re-indexes its owning issue, which is a no-op for the rest).
  const commentOwners = sets.commentIds.length
    ? tx
        .select({ issueId: comments.issueId })
        .from(comments)
        .where(inArray(comments.id, sets.commentIds))
        .all()
        .map((c) => c.issueId)
    : [];
  reindexIssues(tx, [...new Set([...sets.issueIds, ...commentOwners])]);
  reindexKnowledge(tx, {
    memoryIds: sets.memoryIds,
    documentIds: sets.documentIds,
  });
  return {
    type,
    id: row.id,
    batch: batch ?? "",
    counts: countsOf(sets),
    ...describeRow(type, row),
  };
}

/**
 * Gives a restored milestone back to the issues that lost it when it was
 * deleted. An issue qualifies when its latest `milestone_changed` activity is
 * that deletion and it still has no milestone (deleted issues included, they
 * were cleared too).
 */
function relinkIssues(
  tx: Tx,
  actor: Actor,
  milestoneId: string,
  now: string,
): void {
  const milestone = tx
    .select()
    .from(milestones)
    .where(eq(milestones.id, milestoneId))
    .get();
  if (!milestone) return;
  const candidates = tx
    .select({ issueId: activity.issueId })
    .from(activity)
    .innerJoin(issues, eq(issues.id, activity.issueId))
    .where(
      and(
        eq(activity.type, "milestone_changed"),
        sql`json_extract(${activity.data}, '$.cause') = 'milestone_deleted'`,
        sql`json_extract(${activity.data}, '$.from') = ${milestoneId}`,
        isNull(issues.milestoneId),
        eq(issues.projectId, milestone.projectId),
      ),
    )
    .all();
  for (const issueId of new Set(candidates.map((c) => c.issueId))) {
    const latest = tx
      .select()
      .from(activity)
      .where(
        and(
          eq(activity.issueId, issueId),
          eq(activity.type, "milestone_changed"),
        ),
      )
      .orderBy(desc(activity.createdAt), desc(activity.id))
      .get();
    if (!latest) continue;
    const d = JSON.parse(latest.data) as { cause?: string; from?: string };
    if (d.cause !== "milestone_deleted" || d.from !== milestoneId) continue;
    const issue = tx.select().from(issues).where(eq(issues.id, issueId)).get();
    tx.update(issues)
      .set({
        milestoneId,
        ...(issue?.deletedAt ? {} : { updatedAt: now }),
      })
      .where(eq(issues.id, issueId))
      .run();
    recordActivity(
      tx,
      issueId,
      actor,
      "milestone_changed",
      { from: null, to: milestoneId, cause: "milestone_restored" },
      now,
    );
  }
}

/** A batch member cannot come back while what it hangs off is still deleted. */
function assertRestorable(
  tx: Tx,
  type: TrashType,
  row: NonNullable<ReturnType<typeof load>>,
): void {
  const blocked = (what: string, id: string) =>
    new ServiceError(
      "conflict",
      `Cannot restore ${type}: its ${what} is deleted. Restore the ${what} first.`,
      { [what]: id },
    );
  const isDeleted = (
    t: typeof projects | typeof issues | typeof comments | typeof todos,
    id: string,
  ) => {
    const r = tx
      .select({ d: t.deletedAt })
      .from(t as typeof projects)
      .where(eq(t.id, id))
      .get();
    return !r || r.d !== null;
  };
  if (type === "milestone") {
    const m = row as typeof milestones.$inferSelect;
    if (isDeleted(projects, m.projectId)) throw blocked("project", m.projectId);
  } else if (type === "issue") {
    const i = row as typeof issues.$inferSelect;
    if (isDeleted(projects, i.projectId)) throw blocked("project", i.projectId);
    if (i.parentId && isDeleted(issues, i.parentId))
      throw blocked("parent issue", i.parentId);
  } else if (type === "comment") {
    const c = row as typeof comments.$inferSelect;
    if (isDeleted(issues, c.issueId)) throw blocked("issue", c.issueId);
    if (c.parentId && isDeleted(comments, c.parentId))
      throw blocked("parent comment", c.parentId);
  } else if (type === "attachment") {
    const a = row as typeof attachments.$inferSelect;
    if (isDeleted(issues, a.issueId)) throw blocked("issue", a.issueId);
    if (a.commentId && isDeleted(comments, a.commentId))
      throw blocked("comment", a.commentId);
  } else if (type === "memory" || type === "document") {
    const k = row as typeof memories.$inferSelect;
    if (isDeleted(projects, k.projectId)) throw blocked("project", k.projectId);
  } else if (type === "todo") {
    const t = row as typeof todos.$inferSelect;
    if (t.parentId && isDeleted(todos, t.parentId))
      throw blocked("parent to-do", t.parentId);
  }
}

/** Deletes rows for a purge; returns the storage keys to remove after commit. */
function purgeRows(
  tx: Tx,
  type: TrashType,
  id: string,
): { sets: Sets; keys: string[] } {
  const sets = collect(tx, type, id, false);
  const docRows = sets.documentIds.length
    ? tx
        .select()
        .from(documents)
        .where(inArray(documents.id, sets.documentIds))
        .all()
    : [];
  const attRows = sets.attachmentIds.length
    ? tx
        .select()
        .from(attachments)
        .where(inArray(attachments.id, sets.attachmentIds))
        .all()
    : [];

  if (sets.attachmentIds.length)
    tx.delete(attachments)
      .where(inArray(attachments.id, sets.attachmentIds))
      .run();
  if (sets.commentIds.length)
    tx.delete(comments).where(inArray(comments.id, sets.commentIds)).run();
  if (sets.issueIds.length) {
    tx.delete(issueLabels)
      .where(inArray(issueLabels.issueId, sets.issueIds))
      .run();
    tx.delete(issueRelations)
      .where(
        or(
          inArray(issueRelations.blockerId, sets.issueIds),
          inArray(issueRelations.blockedId, sets.issueIds),
        ),
      )
      .run();
    tx.delete(activity).where(inArray(activity.issueId, sets.issueIds)).run();
    tx.delete(issues).where(inArray(issues.id, sets.issueIds)).run();
  }
  if (type === "milestone") {
    tx.update(issues)
      .set({ milestoneId: null })
      .where(eq(issues.milestoneId, id))
      .run();
  }
  if (sets.todoIds.length) {
    tx.delete(todoReferences)
      .where(inArray(todoReferences.todoId, sets.todoIds))
      .run();
    // Sub-to-dos first: `parent_id` points at the parent.
    tx.delete(todos)
      .where(and(inArray(todos.id, sets.todoIds), isNotNull(todos.parentId)))
      .run();
    tx.delete(todos).where(inArray(todos.id, sets.todoIds)).run();
  }
  if (sets.memoryIds.length) {
    // Memories superseded by a purged one lose the pointer (self foreign key).
    tx.update(memories)
      .set({ supersededBy: null })
      .where(inArray(memories.supersededBy, sets.memoryIds))
      .run();
    tx.delete(memories).where(inArray(memories.id, sets.memoryIds)).run();
  }
  if (sets.documentIds.length)
    tx.delete(documents).where(inArray(documents.id, sets.documentIds)).run();
  if (sets.milestoneIds.length)
    tx.delete(milestones)
      .where(inArray(milestones.id, sets.milestoneIds))
      .run();
  if (type === "project") {
    const scoped = ids(
      tx
        .select({ id: labels.id })
        .from(labels)
        .where(eq(labels.projectId, id))
        .all(),
    );
    if (scoped.length) {
      tx.delete(issueLabels).where(inArray(issueLabels.labelId, scoped)).run();
      tx.delete(labels).where(inArray(labels.id, scoped)).run();
    }
    // To-dos keep their title; the `@KEY` just stops being a reference.
    tx.delete(todoReferences).where(eq(todoReferences.projectId, id)).run();
    tx.delete(projects).where(eq(projects.id, id)).run();
  }
  removeFromSearchIndex(tx, {
    refIds: [...sets.commentIds, ...sets.memoryIds, ...sets.documentIds],
    issueIds: sets.issueIds,
  });
  // Documents of one project may share a content-addressed object (dedupe);
  // it goes only once no remaining document row points at it.
  const docKeys = [...new Set(docRows.map((d) => d.storageKey))].filter(
    (key) =>
      !tx
        .select({ id: documents.id })
        .from(documents)
        .where(eq(documents.storageKey, key))
        .get(),
  );
  return {
    sets,
    keys: [...attRows.map((a) => a.storageKey), ...docKeys],
  };
}

export function createTrashService(ctx: ServiceContext) {
  /** A To-do leaving or coming back may change the Reminder scheduler's timer. */
  const todosChanged = <T>(type: TrashType, result: T): T => {
    if (type === "todo") ctx.onTodosChanged();
    return result;
  };

  const softDeleteItem = (
    actor: Actor,
    type: TrashType,
    ref: string,
  ): DeleteResult =>
    todosChanged(
      type,
      ctx.write((tx) => softDelete(tx, actor, type, ref)),
    );

  async function purge(
    actor: Actor,
    type: TrashType,
    ref: string,
  ): Promise<PurgeResult> {
    if (!canPurge(actor, { allowAgentPurge: ctx.allowAgentPurge }, type)) {
      throw new ServiceError("forbidden", "This actor is not allowed to purge");
    }
    const { id, sets, keys } = ctx.write((tx) => {
      const row = load(tx, type, ref);
      if (!row) throw notFound(type, ref);
      if (!row.deletedAt) {
        throw new ServiceError(
          "conflict",
          `${type} "${ref}" must be deleted before it can be purged`,
        );
      }
      if (!ctx.storage && type !== "milestone") {
        const pending = collect(tx, type, row.id, false);
        if (pending.attachmentIds.length || pending.documentIds.length) {
          throw new ServiceError("conflict", "File storage is not configured");
        }
      }
      return { id: row.id, ...purgeRows(tx, type, row.id) };
    });
    const failedFiles: string[] = [];
    for (const key of keys) {
      try {
        await ctx.storage?.delete(key);
      } catch (e) {
        if (!(e instanceof StorageNotFoundError)) failedFiles.push(key);
      }
    }
    return todosChanged(type, {
      type,
      id,
      counts: countsOf(sets),
      failedFiles,
    });
  }

  return {
    /**
     * Soft-deletes `type`/`ref` and its dependents under one new batch. With
     * `purge: true` it instead permanently removes an ALREADY deleted item
     * (`conflict` otherwise; `forbidden` unless `canPurge(actor)`). Async
     * because purge removes attachment files after the DB commit.
     */
    async delete(
      actor: Actor,
      type: TrashType,
      ref: string,
      options: { purge?: boolean } = {},
    ): Promise<DeleteResult | PurgeResult> {
      if (options.purge) return purge(actor, type, ref);
      return softDeleteItem(actor, type, ref);
    },

    /** Synchronous soft delete (what `delete` does without `purge`). */
    softDelete: softDeleteItem,

    /** Restores the whole batch `type`/`ref` was deleted in. */
    restore(actor: Actor, type: TrashType, ref: string): RestoreResult {
      return todosChanged(
        type,
        ctx.write((tx) => restoreBatch(tx, actor, type, ref)),
      );
    },

    purge,

    /** Deleted items of all types, newest deletion first (keyset-paginated). */
    list(input: ListTrashInput = {}): {
      items: TrashItem[];
      nextCursor: string | null;
    } {
      const q = parseInput(listTrashInputSchema, input);
      const limit = q.limit ?? 50;
      let after: { d: string; i: string } | undefined;
      if (q.cursor) {
        const c = decodeCursor(q.cursor) as { d?: unknown; i?: unknown };
        if (typeof c.d !== "string" || typeof c.i !== "string") {
          throw new ServiceError("validation_error", "Invalid cursor");
        }
        after = { d: c.d, i: c.i };
      }
      const rows = ctx.db.all<{
        type: TrashType;
        id: string;
        label: string;
        deleted_at: string;
        batch: string | null;
        issue_id: string | null;
        parent_id: string | null;
        project_id: string | null;
        project_name: string | null;
        deleted_by: Actor | null;
      }>(sql`
        SELECT t.*, p.name AS project_name FROM (
          SELECT 'project' AS type, id, name AS label, deleted_at, deleted_batch AS batch, NULL AS issue_id,
                 NULL AS parent_id, id AS project_id, deleted_by
            FROM projects WHERE deleted_at IS NOT NULL
          UNION ALL
          SELECT 'milestone', id, name, deleted_at, deleted_batch, NULL, NULL, project_id, deleted_by
            FROM milestones WHERE deleted_at IS NOT NULL
          UNION ALL
          SELECT 'issue', id, identifier || ' ' || title, deleted_at, deleted_batch, NULL, parent_id, project_id, deleted_by
            FROM issues WHERE deleted_at IS NOT NULL
          UNION ALL
          SELECT 'comment', c.id, substr(c.body, 1, 80), c.deleted_at, c.deleted_batch, c.issue_id, NULL,
                 (SELECT project_id FROM issues WHERE id = c.issue_id), c.deleted_by
            FROM comments c WHERE c.deleted_at IS NOT NULL
          UNION ALL
          SELECT 'attachment', a.id, a.filename, a.deleted_at, a.deleted_batch, a.issue_id, NULL,
                 (SELECT project_id FROM issues WHERE id = a.issue_id), a.deleted_by
            FROM attachments a WHERE a.deleted_at IS NOT NULL
          UNION ALL
          SELECT 'memory', id, title, deleted_at, deleted_batch, NULL, NULL, project_id, deleted_by
            FROM memories WHERE deleted_at IS NOT NULL
          UNION ALL
          SELECT 'document', id, filename, deleted_at, deleted_batch, NULL, NULL, project_id, deleted_by
            FROM documents WHERE deleted_at IS NOT NULL
          UNION ALL
          SELECT 'todo', id, title, deleted_at, deleted_batch, NULL, parent_id, NULL, deleted_by
            FROM todos WHERE deleted_at IS NOT NULL
        ) t LEFT JOIN projects p ON p.id = t.project_id
        WHERE ${q.type ? sql`t.type = ${q.type}` : sql`1`}
          AND ${after ? sql`(t.deleted_at < ${after.d} OR (t.deleted_at = ${after.d} AND t.id < ${after.i}))` : sql`1`}
        ORDER BY t.deleted_at DESC, t.id DESC
        LIMIT ${limit + 1}
      `);
      const items: TrashItem[] = rows.slice(0, limit).map((r) => ({
        type: r.type,
        id: r.id,
        label: r.label,
        deletedAt: r.deleted_at,
        deletedBatch: r.batch,
        issueId: r.issue_id,
        parentId: r.parent_id,
        projectId: r.project_id,
        projectName: r.project_name,
        deletedBy: r.deleted_by,
        deleted: true,
      }));
      const last = items[items.length - 1];
      return {
        items,
        nextCursor:
          rows.length > limit && last
            ? encodeCursor({ d: last.deletedAt, i: last.id })
            : null,
      };
    },
  };
}

export type TrashService = ReturnType<typeof createTrashService>;
