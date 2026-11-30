import {
  type ActivityType,
  type Actor,
  type CreateIssueInput,
  createIssueInputSchema,
  type DescriptionEdit,
  type IssueInclude,
  type IssueStatus,
  ServiceError,
  type UpdateIssueInput,
  updateIssueInputSchema,
} from "@traccia/shared";
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { activity, issues, milestones } from "../db/schema.js";
import { newId } from "../ids.js";
import { nowIso } from "../time.js";
import { type Attachment, listIssueAttachments } from "./attachments.js";
import { type CommentThread, listIssueComments } from "./comments.js";
import {
  type DbHandle,
  parseInput,
  type ServiceContext,
  type Tx,
} from "./context.js";
import { assertValidParent } from "./hierarchy.js";
import { allocateIssueNumber } from "./issue-keys.js";
import { applyStructureChanges } from "./issue-structure.js";
import { setIssueLabels } from "./labels.js";
import { resolveProject } from "./projects.js";
import {
  type IssueRelations,
  loadRelations,
  loadRelationsMany,
  NO_RELATIONS,
} from "./relations.js";
import { indexIssue } from "./search-index.js";

export type Issue = typeof issues.$inferSelect;
export type Activity = typeof activity.$inferSelect;

/** An issue plus the requested `include` collections (empty until those features land). */
export type IssueDetail = Issue & {
  comments: CommentThread[];
  activity: Activity[];
  attachments: Attachment[];
  children: Issue[];
  relations: IssueRelations;
};

/** Writes one activity row; call inside the same transaction as the change. */
export function recordActivity(
  tx: Tx,
  issueId: string,
  actor: Actor,
  type: ActivityType,
  data: Record<string, unknown>,
  createdAt: string,
): void {
  tx.insert(activity)
    .values({
      id: newId(),
      issueId,
      actor,
      type,
      data: JSON.stringify(data),
      createdAt,
    })
    .run();
}

/** Looks up a live issue by identifier (`MAT-12`) or ULID. */
export function resolveIssue(db: DbHandle, ref: string): Issue {
  const row = db
    .select()
    .from(issues)
    .where(
      and(
        or(eq(issues.id, ref), eq(issues.identifier, ref.toUpperCase())),
        isNull(issues.deletedAt),
      ),
    )
    .get();
  if (!row) throw new ServiceError("not_found", `Issue "${ref}" not found`);
  return row;
}

/**
 * `resolveIssue` for many refs in one query: each ref that names a live
 * issue maps to it. A ref matches like `resolveIssue(ref)`, then as an
 * upper-cased ULID (stored ULIDs are upper case).
 */
export function findIssues(db: DbHandle, refs: string[]): Map<string, Issue> {
  const found = new Map<string, Issue>();
  if (!refs.length) return found;
  const upper = refs.map((r) => r.toUpperCase());
  const rows = db
    .select()
    .from(issues)
    .where(
      and(
        or(
          inArray(issues.id, [...new Set([...refs, ...upper])]),
          inArray(issues.identifier, [...new Set(upper)]),
        ),
        isNull(issues.deletedAt),
      ),
    )
    .all();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const byIdentifier = new Map(rows.map((r) => [r.identifier, r]));
  refs.forEach((ref, i) => {
    const key = upper[i] as string;
    const hit = byId.get(ref) ?? byIdentifier.get(key) ?? byId.get(key);
    if (hit) found.set(ref, hit);
  });
  return found;
}

export function assertMilestoneInProject(
  db: DbHandle,
  milestoneId: string,
  projectId: string,
): void {
  const m = db
    .select()
    .from(milestones)
    .where(and(eq(milestones.id, milestoneId), isNull(milestones.deletedAt)))
    .get();
  if (!m) {
    throw new ServiceError("not_found", `Milestone "${milestoneId}" not found`);
  }
  if (m.projectId !== projectId) {
    throw new ServiceError(
      "validation_error",
      "Milestone does not belong to the issue's project",
      { milestoneId, projectId },
    );
  }
}

/** Timestamp columns implied by entering `status`, applied on top of `current`. */
export function statusTimestamps(
  status: IssueStatus,
  current: Pick<Issue, "startedAt" | "completedAt" | "canceledAt">,
  now: string,
) {
  return {
    startedAt:
      status === "in_progress" ? (current.startedAt ?? now) : current.startedAt,
    completedAt: status === "done" ? (current.completedAt ?? now) : null,
    canceledAt: status === "canceled" ? (current.canceledAt ?? now) : null,
  };
}

/**
 * Hook run inside the update transaction after the field changes, so other
 * services (labels, relations, comments) can write in the same commit. Return
 * true if it changed anything, so the issue's `updated_at` is bumped. `create`
 * runs it right after inserting the issue; there the return value is ignored.
 */
export type IssueUpdateHook = (tx: Tx, issue: Issue, actor: Actor) => boolean;

/** Inserts one issue (search row, `issue_created` activity) in the caller's transaction. */
function insertIssueTx(
  tx: Tx,
  actor: Actor,
  data: ReturnType<typeof createIssueInputSchema.parse>,
): Issue {
  const project = resolveProject(tx, data.project);
  if (data.milestoneId) {
    assertMilestoneInProject(tx, data.milestoneId, project.id);
  }
  const parent = data.parentId ? resolveIssue(tx, data.parentId) : null;
  if (parent) assertValidParent(tx, null, parent, project.id);
  const status = data.status ?? "backlog";
  const now = nowIso();
  const number = allocateIssueNumber(tx, project.key);
  const issue = tx
    .insert(issues)
    .values({
      id: newId(),
      projectId: project.id,
      key: project.key,
      number,
      identifier: `${project.key}-${number}`,
      title: data.title,
      description: data.description ?? "",
      status,
      priority: data.priority ?? 0,
      estimate: data.estimate ?? null,
      assignee: data.assignee ?? null,
      milestoneId: data.milestoneId ?? null,
      parentId: parent?.id ?? null,
      sortOrder: data.sortOrder ?? 0,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
      ...statusTimestamps(
        status,
        { startedAt: null, completedAt: null, canceledAt: null },
        now,
      ),
    })
    .returning()
    .get();
  indexIssue(tx, issue);
  recordActivity(
    tx,
    issue.id,
    actor,
    "issue_created",
    { identifier: issue.identifier },
    now,
  );
  return issue;
}

/**
 * Applies `edits` in order to `text`. Each `oldText` must occur exactly once
 * in the text as it stands after the earlier edits; otherwise a
 * `validation_error` names the edit and its match count.
 */
export function applyDescriptionEdits(
  text: string,
  edits: readonly DescriptionEdit[],
): string {
  return edits.reduce((current, { oldText, newText }, index) => {
    if (!oldText) {
      throw new ServiceError(
        "validation_error",
        `descriptionEdits[${index}]: oldText must not be empty. Nothing was saved.`,
        { index },
      );
    }
    const at = current.indexOf(oldText);
    // Overlapping occurrences count too: "aa" in "aaa" is ambiguous.
    let matches = 0;
    for (let i = at; i >= 0; i = current.indexOf(oldText, i + 1)) matches++;
    if (matches !== 1) {
      throw new ServiceError(
        "validation_error",
        `descriptionEdits[${index}]: oldText has ${matches} matches in the description; it must match exactly once (${
          matches
            ? "add surrounding text to make it unique"
            : "re-read the issue with get_issue: the text may have changed, or an earlier edit replaced it"
        }). Nothing was saved.`,
        { index, matches },
      );
    }
    return current.slice(0, at) + newText + current.slice(at + oldText.length);
  }, text);
}

/** Creates one issue inside a `createMany` transaction, as `actor`. */
export type CreateInBatch = (input: CreateIssueInput) => Issue;

export function createIssuesService(ctx: ServiceContext) {
  return {
    /** `hook` writes labels, relations or a comment in the same transaction; if it throws, no issue is created. */
    create(
      actor: Actor,
      input: CreateIssueInput,
      hook?: IssueUpdateHook,
    ): Issue {
      const data = parseInput(createIssueInputSchema, input);
      return ctx.write((tx) => {
        const issue = insertIssueTx(tx, actor, data);
        hook?.(tx, issue, actor);
        return issue;
      });
    },

    /**
     * Runs `fn` in one write transaction, where `create` inserts an issue
     * exactly like `create` does, and `tx` lets `fn` attach labels,
     * relations or comments to them. If `fn` throws, nothing is kept: no
     * issue, no row of any kind, and no identifier number is used up.
     */
    createMany<T>(actor: Actor, fn: (tx: Tx, create: CreateInBatch) => T): T {
      return ctx.write((tx) =>
        fn(tx, (input) =>
          insertIssueTx(tx, actor, parseInput(createIssueInputSchema, input)),
        ),
      );
    },

    get(ref: string, include: IssueInclude[] = []): IssueDetail {
      const issue = resolveIssue(ctx.db, ref);
      return {
        ...issue,
        comments: include.includes("comments")
          ? listIssueComments(ctx.db, issue.id)
          : [],
        attachments: include.includes("attachments")
          ? listIssueAttachments(ctx.db, issue.id)
          : [],
        relations: include.includes("relations")
          ? loadRelations(ctx.db, issue.id)
          : NO_RELATIONS,
        activity: include.includes("activity")
          ? ctx.db
              .select()
              .from(activity)
              .where(eq(activity.issueId, issue.id))
              .orderBy(asc(activity.createdAt), asc(activity.id))
              .all()
          : [],
        children: include.includes("children")
          ? ctx.db
              .select()
              .from(issues)
              .where(
                and(eq(issues.parentId, issue.id), isNull(issues.deletedAt)),
              )
              .orderBy(asc(issues.sortOrder), asc(issues.id))
              .all()
          : [],
      };
    },

    /**
     * `get` for issues already read (see `findIssues`), with relations,
     * children and activity loaded in one query each for the whole batch;
     * comments and attachments are still read per issue.
     */
    getMany(rows: Issue[], include: IssueInclude[] = []): IssueDetail[] {
      const ids = rows.map((r) => r.id);
      const has = (s: IssueInclude) => include.includes(s) && ids.length > 0;
      const relations = has("relations")
        ? loadRelationsMany(ctx.db, ids)
        : undefined;
      /** Rows by issue id, in query order; one pass. */
      const group = <T>(list: T[], key: (row: T) => string | null) => {
        const out = new Map<string, T[]>();
        for (const row of list) {
          const k = key(row) as string;
          const rows = out.get(k);
          if (rows) rows.push(row);
          else out.set(k, [row]);
        }
        return out;
      };
      const activities = has("activity")
        ? group(
            ctx.db
              .select()
              .from(activity)
              .where(inArray(activity.issueId, ids))
              .orderBy(asc(activity.createdAt), asc(activity.id))
              .all(),
            (a) => a.issueId,
          )
        : undefined;
      const children = has("children")
        ? group(
            ctx.db
              .select()
              .from(issues)
              .where(
                and(inArray(issues.parentId, ids), isNull(issues.deletedAt)),
              )
              .orderBy(asc(issues.sortOrder), asc(issues.id))
              .all(),
            (c) => c.parentId,
          )
        : undefined;
      return rows.map((issue) => ({
        ...issue,
        comments: include.includes("comments")
          ? listIssueComments(ctx.db, issue.id)
          : [],
        attachments: include.includes("attachments")
          ? listIssueAttachments(ctx.db, issue.id)
          : [],
        relations: relations?.get(issue.id) ?? NO_RELATIONS,
        activity: activities?.get(issue.id) ?? [],
        children: children?.get(issue.id) ?? [],
      }));
    },

    /**
     * Partial update by identifier or ULID. One activity row per changed
     * field; unchanged fields write nothing. A stale `expectedUpdatedAt` is a
     * `conflict` and leaves the row untouched. `hook` is the extension point
     * for label attach/detach (see `IssueUpdateHook`).
     */
    update(
      actor: Actor,
      ref: string,
      input: UpdateIssueInput,
      hook?: IssueUpdateHook,
    ): Issue {
      const { expectedUpdatedAt, ...patch } = parseInput(
        updateIssueInputSchema,
        input,
      );
      if (patch.description !== undefined && patch.descriptionEdits) {
        throw new ServiceError(
          "validation_error",
          "Pass either 'description' (replaces the whole text) or 'descriptionEdits' (edits part of it), not both.",
        );
      }
      return ctx.write((tx) => {
        const issue = resolveIssue(tx, ref);
        if (expectedUpdatedAt && expectedUpdatedAt !== issue.updatedAt) {
          throw new ServiceError(
            "conflict",
            "Issue was modified since it was read",
            { currentUpdatedAt: issue.updatedAt },
          );
        }
        const now = nowIso();
        const set: Partial<typeof issues.$inferInsert> = {};
        const log = (type: ActivityType, data: Record<string, unknown>) =>
          recordActivity(tx, issue.id, actor, type, data, now);

        if (patch.title !== undefined && patch.title !== issue.title) {
          set.title = patch.title;
          log("title_changed", { from: issue.title, to: patch.title });
        }
        const description = patch.descriptionEdits
          ? applyDescriptionEdits(issue.description, patch.descriptionEdits)
          : patch.description;
        if (description !== undefined && description !== issue.description) {
          set.description = description;
          log("description_changed", { oldLength: issue.description.length });
        }
        if (patch.status !== undefined && patch.status !== issue.status) {
          Object.assign(set, {
            status: patch.status,
            ...statusTimestamps(patch.status, issue, now),
          });
          log("status_changed", { from: issue.status, to: patch.status });
        }
        if (patch.priority !== undefined && patch.priority !== issue.priority) {
          set.priority = patch.priority;
          log("priority_changed", { from: issue.priority, to: patch.priority });
        }
        if (patch.estimate !== undefined && patch.estimate !== issue.estimate) {
          set.estimate = patch.estimate;
          log("estimate_changed", { from: issue.estimate, to: patch.estimate });
        }
        if (patch.assignee !== undefined && patch.assignee !== issue.assignee) {
          set.assignee = patch.assignee;
          log("assignee_changed", { from: issue.assignee, to: patch.assignee });
        }
        // project / parent / milestone: see issue-structure.ts
        Object.assign(
          set,
          applyStructureChanges(
            tx,
            issue,
            patch.project ? resolveProject(tx, patch.project) : null,
            patch,
            actor,
            now,
          ),
        );
        // sort_order is ordering, not content: no activity row.
        if (
          patch.sortOrder !== undefined &&
          patch.sortOrder !== issue.sortOrder
        ) {
          set.sortOrder = patch.sortOrder;
        }

        // Strictly later than the row's current stamp, even within one
        // millisecond, so a second save with the old `expectedUpdatedAt`
        // always conflicts.
        const updatedAt = new Date(
          Math.max(Date.parse(now), Date.parse(issue.updatedAt) + 1),
        ).toISOString();
        const bump = (values: Partial<typeof issues.$inferInsert>) =>
          tx
            .update(issues)
            .set({ ...values, updatedAt })
            .where(eq(issues.id, issue.id))
            .returning()
            .get();
        // Fields land first, so labels and the hook see the saved issue: a
        // project move resolves label names against the target project.
        const fieldsChanged = Object.keys(set).length > 0;
        const saved = fieldsChanged ? bump(set) : issue;

        // Same transaction: an unknown label name rolls back the whole update.
        let labelsChanged = false;
        if (patch.labels !== undefined) {
          const { added, removed } = setIssueLabels(
            tx,
            actor,
            issue.id,
            patch.labels,
          );
          labelsChanged = added.length + removed.length > 0;
        }
        const extraChanged =
          (hook?.(tx, saved, actor) ?? false) || labelsChanged;
        if (!fieldsChanged && !extraChanged) return issue;
        const updated = fieldsChanged ? saved : bump({});
        if (set.title !== undefined || set.description !== undefined) {
          indexIssue(tx, updated);
        }
        return updated;
      });
    },
  };
}

export type IssuesService = ReturnType<typeof createIssuesService>;
