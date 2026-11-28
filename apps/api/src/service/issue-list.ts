import {
  ISSUE_STATUSES,
  RESOLVED_ISSUE_STATUSES,
  type IssueOrderBy,
  type IssueStatus,
  type ListIssuesInput,
  listIssuesInputSchema,
  ServiceError,
} from "@traccia/shared";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  lt,
  notExists,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  issueLabels,
  issueRelations,
  issues,
  labels,
  milestones,
} from "../db/schema.js";
import {
  DEFAULT_LIMIT,
  decodeCursor,
  encodeCursor,
  MAX_LIMIT,
  type Page,
} from "../rest/pagination.js";
import {
  type DbHandle,
  flagDeleted,
  parseInput,
  type ServiceContext,
} from "./context.js";
import type { Issue } from "./issues.js";
import { resolveIssue } from "./issues.js";
import { resolveProject } from "./projects.js";
import type { RelatedIssue } from "./relations.js";
import { issueMatchesCondition } from "./search.js";

/** The sync token of an empty database, so the very first issue created is noticed. */
const EPOCH = "1970-01-01T00:00:00.000Z";

const ORDER_COLUMNS = {
  updatedAt: issues.updatedAt,
  createdAt: issues.createdAt,
  priority: issues.priority,
  sortOrder: issues.sortOrder,
  title: issues.title,
} as const;

const NUMERIC_ORDERS = new Set<IssueOrderBy>(["priority", "sortOrder"]);

type Cursor = {
  by: IssueOrderBy;
  order: "asc" | "desc";
  v: string | number;
  id: string;
};

function parseCursor(
  raw: string,
  by: IssueOrderBy,
  order: "asc" | "desc",
): Cursor {
  let payload: Partial<Cursor>;
  try {
    payload = decodeCursor(raw) as Partial<Cursor>;
  } catch {
    throw new ServiceError("validation_error", "Invalid cursor");
  }
  const valid =
    payload.by === by &&
    payload.order === order &&
    typeof payload.id === "string" &&
    typeof payload.v === (NUMERIC_ORDERS.has(by) ? "number" : "string");
  if (!valid) {
    throw new ServiceError(
      "validation_error",
      "Invalid cursor (or it belongs to a different orderBy/order)",
    );
  }
  return payload as Cursor;
}

function resolveMilestoneIds(
  db: DbHandle,
  ref: string,
  projectId: string | undefined,
): string[] {
  const rows = db
    .select({ id: milestones.id })
    .from(milestones)
    .where(
      and(
        isNull(milestones.deletedAt),
        or(
          eq(milestones.id, ref),
          eq(milestones.name, ref),
          // Both sides through SQLite's lower(), which folds ASCII only.
          sql`lower(${milestones.name}) = lower(${ref})`,
        ),
        projectId ? eq(milestones.projectId, projectId) : undefined,
      ),
    )
    .all();
  if (rows.length === 0) {
    throw new ServiceError("not_found", `Milestone "${ref}" not found`);
  }
  return rows.map((r) => r.id);
}

/** Rows of a live, unresolved blocker of the outer `issues` row (for `unblockedOnly`). */
function unresolvedBlockerOf(db: DbHandle) {
  const blocker = alias(issues, "blocker");
  return db
    .select({ one: sql`1` })
    .from(issueRelations)
    .innerJoin(blocker, eq(blocker.id, issueRelations.blockerId))
    .where(
      and(
        eq(issueRelations.blockedId, issues.id),
        isNull(blocker.deletedAt),
        notInArray(blocker.status, [...RESOLVED_ISSUE_STATUSES]),
      ),
    );
}

/**
 * Builds the filtered, ordered query. Combination rules (documented contract):
 *  - different filters are AND-ed together;
 *  - repeated `status` values are OR-ed with each other;
 *  - repeated `label` names are AND-ed: the issue must have every named label
 *    (names match case-insensitively, global or project-scoped).
 * Ordering always ends with `id` in the same direction as a stable tiebreaker.
 * Exported separately so tests can EXPLAIN it.
 */
export function buildIssueListQuery(db: DbHandle, input: ListIssuesInput) {
  const f = parseInput(listIssuesInputSchema, input);
  const project = f.project ? resolveProject(db, f.project) : undefined;

  const conditions: Array<SQL | undefined> = [
    f.includeDeleted ? undefined : isNull(issues.deletedAt),
    project ? eq(issues.projectId, project.id) : undefined,
    f.status?.length ? inArray(issues.status, f.status) : undefined,
    f.assignee === "none"
      ? isNull(issues.assignee)
      : f.assignee
        ? eq(issues.assignee, f.assignee)
        : undefined,
    f.milestone
      ? inArray(
          issues.milestoneId,
          resolveMilestoneIds(db, f.milestone, project?.id),
        )
      : undefined,
    f.parent ? eq(issues.parentId, resolveIssue(db, f.parent).id) : undefined,
    f.priority !== undefined ? eq(issues.priority, f.priority) : undefined,
    f.createdBy ? eq(issues.createdBy, f.createdBy) : undefined,
    f.updatedAfter ? gt(issues.updatedAt, f.updatedAfter) : undefined,
    f.q?.trim() ? issueMatchesCondition(f.q) : undefined,
    f.unblockedOnly ? notExists(unresolvedBlockerOf(db)) : undefined,
  ];
  for (const name of new Set((f.label ?? []).map((n) => n.toLowerCase()))) {
    conditions.push(
      exists(
        db
          .select({ one: sql`1` })
          .from(issueLabels)
          .innerJoin(labels, eq(labels.id, issueLabels.labelId))
          .where(
            and(
              eq(issueLabels.issueId, issues.id),
              isNull(labels.deletedAt),
              sql`lower(${labels.name}) = ${name}`,
            ),
          ),
      ),
    );
  }

  const column = ORDER_COLUMNS[f.orderBy];
  const dir = f.order === "asc" ? asc : desc;
  if (f.cursor) {
    const c = parseCursor(f.cursor, f.orderBy, f.order);
    const past = f.order === "asc" ? gt : lt;
    conditions.push(
      or(past(column, c.v), and(eq(column, c.v), past(issues.id, c.id))),
    );
  }

  const limit = Math.min(f.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
  const query = db
    .select()
    .from(issues)
    .where(and(...conditions))
    .orderBy(dir(column), dir(issues.id))
    .limit(limit + 1);
  return { query, limit, orderBy: f.orderBy, order: f.order };
}

export type IssueListItem = Issue & {
  deleted?: boolean;
  /** Live incoming blockers only; full relations remain available on issue details. */
  unresolvedBlockers: RelatedIssue[];
};

export type IssueGroup = Page<IssueListItem> & {
  status: IssueStatus;
};

/** One compact relation query for the returned rows, never one detail query per row. */
function withUnresolvedBlockers(
  db: DbHandle,
  rows: (Issue & { deleted?: boolean })[],
): IssueListItem[] {
  const byIssue = new Map<string, RelatedIssue[]>();
  if (rows.length) {
    const blockers = db
      .select({
        blockedId: issueRelations.blockedId,
        id: issues.id,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
      })
      .from(issueRelations)
      .innerJoin(issues, eq(issues.id, issueRelations.blockerId))
      .where(
        and(
          inArray(
            issueRelations.blockedId,
            rows.map((row) => row.id),
          ),
          isNull(issues.deletedAt),
          notInArray(issues.status, [...RESOLVED_ISSUE_STATUSES]),
        ),
      )
      .orderBy(asc(issues.number), asc(issues.id))
      .all();
    for (const { blockedId, ...blocker } of blockers) {
      const group = byIssue.get(blockedId) ?? [];
      group.push(blocker);
      byIssue.set(blockedId, group);
    }
  }
  return rows.map((row) => ({
    ...row,
    unresolvedBlockers: byIssue.get(row.id) ?? [],
  }));
}

export function createIssueListService(ctx: ServiceContext) {
  const readPage = (
    input: ListIssuesInput = {},
  ): Page<Issue & { deleted?: boolean }> => {
    const { query, limit, orderBy, order } = buildIssueListQuery(ctx.db, input);
    const rows = query.all();
    const items = flagDeleted(rows.slice(0, limit), input.includeDeleted);
    const last = items[items.length - 1];
    return {
      items,
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({
              by: orderBy,
              order,
              v: last[orderBy],
              id: last.id,
            } satisfies Cursor)
          : null,
    };
  };
  const list = (input: ListIssuesInput = {}): Page<IssueListItem> => {
    const page = readPage(input);
    return { ...page, items: withUnresolvedBlockers(ctx.db, page.items) };
  };
  const latestChange = (since?: string): string | null => {
    const row = ctx.db
      .select({ at: issues.updatedAt })
      .from(issues)
      .where(since ? gt(issues.updatedAt, since) : undefined)
      .orderBy(desc(issues.updatedAt))
      .limit(1)
      .get();
    return row?.at ?? null;
  };
  return {
    /** Cursor-paginated issue list; see `buildIssueListQuery` for the filter rules. */
    list,

    /**
     * One page per status group in a single call (the dashboard's table and board). `status` narrows the groups
     * (default: all, in workflow order); `limit` is per group; `cursors` continues individual groups. Each group
     * is exactly `list({ ...filters, status: [status], cursor })`. `syncToken` is read first (see `latestChange`).
     */
    listGroups(
      input: Omit<ListIssuesInput, "cursor"> & {
        cursors?: Partial<Record<IssueStatus, string>>;
      } = {},
    ): { groups: IssueGroup[]; syncToken: string } {
      const { cursors = {}, status, ...filters } = input;
      const picked = parseInput(listIssuesInputSchema, { status }).status ?? [];
      const wanted = picked.length ? new Set(picked) : null;
      const syncToken = latestChange() ?? EPOCH;
      const pages = ISSUE_STATUSES.filter((s) => !wanted || wanted.has(s)).map(
        (s) => ({
          status: s,
          ...readPage({ ...filters, status: [s], cursor: cursors[s] }),
        }),
      );
      const summaries = withUnresolvedBlockers(
        ctx.db,
        pages.flatMap((g) => g.items),
      );
      const byId = new Map(summaries.map((row) => [row.id, row]));
      const groups = pages.map((page) => ({
        ...page,
        items: page.items.map((row) => byId.get(row.id)!),
      }));
      return { groups, syncToken };
    },

    /**
     * Newest `updatedAt` among all issues changed after `since`, soft-deleted ones included, unfiltered; null
     * when there is none. The dashboard's change probe: a card that moved out of a filtered view must still count.
     */
    latestChange,
  };
}
