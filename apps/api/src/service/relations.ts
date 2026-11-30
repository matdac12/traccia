import { type Actor, type IssueStatus, ServiceError } from "@traccia/shared";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { issueRelated, issueRelations, issues } from "../db/schema.js";
import { nowIso } from "../time.js";
import type { DbHandle, ServiceContext, Tx } from "./context.js";
import { findBlockerPath, identifiersFor } from "./blocker-cycles.js";
import { recordActivity, resolveIssue } from "./issues.js";

/** The other end of a relation. */
export type RelatedIssue = {
  id: string;
  identifier: string;
  title: string;
  status: IssueStatus;
};

export type IssueRelations = {
  /** Issues that must finish before this one. */
  blockedBy: RelatedIssue[];
  /** Issues this one blocks. */
  blocks: RelatedIssue[];
  /** Loose, symmetric, non-blocking links; the same list on both issues. */
  related: RelatedIssue[];
};

export const NO_RELATIONS: IssueRelations = {
  blockedBy: [],
  blocks: [],
  related: [],
};

const relatedColumns = {
  id: issues.id,
  identifier: issues.identifier,
  title: issues.title,
  status: issues.status,
};

/** Both directions of blocker relations and the symmetric "related" links for an issue; deleted issues are hidden. */
export function loadRelations(db: DbHandle, issueId: string): IssueRelations {
  // The other end of a related pair is whichever id is not `issueId`.
  const otherId = sql<string>`CASE WHEN ${issueRelated.issueAId} = ${issueId} THEN ${issueRelated.issueBId} ELSE ${issueRelated.issueAId} END`;
  return {
    blockedBy: db
      .select(relatedColumns)
      .from(issueRelations)
      .innerJoin(issues, eq(issues.id, issueRelations.blockerId))
      .where(
        and(eq(issueRelations.blockedId, issueId), isNull(issues.deletedAt)),
      )
      .orderBy(asc(issues.number), asc(issues.id))
      .all(),
    blocks: db
      .select(relatedColumns)
      .from(issueRelations)
      .innerJoin(issues, eq(issues.id, issueRelations.blockedId))
      .where(
        and(eq(issueRelations.blockerId, issueId), isNull(issues.deletedAt)),
      )
      .orderBy(asc(issues.number), asc(issues.id))
      .all(),
    related: db
      .select(relatedColumns)
      .from(issueRelated)
      .innerJoin(issues, eq(issues.id, otherId))
      .where(
        and(
          or(
            eq(issueRelated.issueAId, issueId),
            eq(issueRelated.issueBId, issueId),
          ),
          isNull(issues.deletedAt),
        ),
      )
      .orderBy(asc(issues.number), asc(issues.id))
      .all(),
  };
}

/**
 * `loadRelations` for many issues in four queries, keyed by issue id: the
 * same lists in the same order (other end's number, then id).
 */
export function loadRelationsMany(
  db: DbHandle,
  issueIds: string[],
): Map<string, IssueRelations> {
  const out = new Map<string, IssueRelations>(
    issueIds.map((id) => [id, { blockedBy: [], blocks: [], related: [] }]),
  );
  if (!issueIds.length) return out;
  const live = isNull(issues.deletedAt);
  const order = [asc(issues.number), asc(issues.id)] as const;
  const blockedBy = db
    .select({ ...relatedColumns, owner: issueRelations.blockedId })
    .from(issueRelations)
    .innerJoin(issues, eq(issues.id, issueRelations.blockerId))
    .where(and(inArray(issueRelations.blockedId, issueIds), live))
    .orderBy(...order)
    .all();
  const blocks = db
    .select({ ...relatedColumns, owner: issueRelations.blockerId })
    .from(issueRelations)
    .innerJoin(issues, eq(issues.id, issueRelations.blockedId))
    .where(and(inArray(issueRelations.blockerId, issueIds), live))
    .orderBy(...order)
    .all();
  // A related pair belongs to both ends: read it once from each side.
  const relatedFrom = (owner: "a" | "b") => {
    const [mine, other] =
      owner === "a"
        ? [issueRelated.issueAId, issueRelated.issueBId]
        : [issueRelated.issueBId, issueRelated.issueAId];
    return db
      .select({ ...relatedColumns, number: issues.number, owner: mine })
      .from(issueRelated)
      .innerJoin(issues, eq(issues.id, other))
      .where(and(inArray(mine, issueIds), live))
      .all();
  };
  const related = [...relatedFrom("a"), ...relatedFrom("b")].sort(
    (x, y) => x.number - y.number || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0),
  );
  const add = (
    key: keyof IssueRelations,
    rows: Array<RelatedIssue & { owner: string; number?: number }>,
  ) => {
    for (const { owner, number: _n, ...r } of rows)
      out.get(owner)?.[key].push(r);
  };
  add("blockedBy", blockedBy);
  add("blocks", blocks);
  add("related", related);
  return out;
}

function relationExists(db: DbHandle, blockerId: string, blockedId: string) {
  return !!db
    .select()
    .from(issueRelations)
    .where(
      and(
        eq(issueRelations.blockerId, blockerId),
        eq(issueRelations.blockedId, blockedId),
      ),
    )
    .get();
}

/** Canonical order for a related pair: the smaller issue id first. */
function relatedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

function relatedExists(db: DbHandle, aId: string, bId: string) {
  const [lo, hi] = relatedPair(aId, bId);
  return !!db
    .select()
    .from(issueRelated)
    .where(and(eq(issueRelated.issueAId, lo), eq(issueRelated.issueBId, hi)))
    .get();
}

/** See `addBlocker`; joins the caller's transaction. */
export function addBlockerTx(
  tx: Tx,
  actor: Actor,
  blockerRef: string,
  blockedRef: string,
): boolean {
  const blocker = resolveIssue(tx, blockerRef);
  const blocked = resolveIssue(tx, blockedRef);
  if (blocker.id === blocked.id) {
    throw new ServiceError("validation_error", "An issue cannot block itself");
  }
  if (relationExists(tx, blocker.id, blocked.id)) return false;
  // Adding "blocker blocks blocked" closes a cycle if blocked already
  // (transitively) blocks blocker.
  const back = findBlockerPath(tx, blocked.id, blocker.id);
  if (back) {
    const cycle = identifiersFor(tx, [blocker.id, ...back]);
    throw new ServiceError(
      "validation_error",
      `Blocker cycle: ${cycle.join(" -> ")} (each issue blocks the next). Remove one of these relations first.`,
      { blocker: blocker.identifier, blocked: blocked.identifier, cycle },
    );
  }
  const now = nowIso();
  tx.insert(issueRelations)
    .values({ blockerId: blocker.id, blockedId: blocked.id, createdAt: now })
    .run();
  const data = { blocker: blocker.identifier, blocked: blocked.identifier };
  recordActivity(tx, blocker.id, actor, "blocker_added", data, now);
  recordActivity(tx, blocked.id, actor, "blocker_added", data, now);
  return true;
}

/** See `removeBlocker`; joins the caller's transaction. */
export function removeBlockerTx(
  tx: Tx,
  actor: Actor,
  blockerRef: string,
  blockedRef: string,
): boolean {
  const blocker = resolveIssue(tx, blockerRef);
  const blocked = resolveIssue(tx, blockedRef);
  if (!relationExists(tx, blocker.id, blocked.id)) return false;
  tx.delete(issueRelations)
    .where(
      and(
        eq(issueRelations.blockerId, blocker.id),
        eq(issueRelations.blockedId, blocked.id),
      ),
    )
    .run();
  const now = nowIso();
  const data = { blocker: blocker.identifier, blocked: blocked.identifier };
  recordActivity(tx, blocker.id, actor, "blocker_removed", data, now);
  recordActivity(tx, blocked.id, actor, "blocker_removed", data, now);
  return true;
}

/**
 * Records that two issues are related. Symmetric: one row, shown on both
 * issues; the same call with the two references swapped is a no-op. Self-links
 * are a `validation_error`. Returns whether anything changed.
 */
export function addRelatedTx(
  tx: Tx,
  actor: Actor,
  aRef: string,
  bRef: string,
): boolean {
  const a = resolveIssue(tx, aRef);
  const b = resolveIssue(tx, bRef);
  if (a.id === b.id) {
    throw new ServiceError(
      "validation_error",
      "An issue cannot be related to itself",
    );
  }
  if (relatedExists(tx, a.id, b.id)) return false;
  const [lo, hi] = relatedPair(a.id, b.id);
  const now = nowIso();
  tx.insert(issueRelated)
    .values({ issueAId: lo, issueBId: hi, createdAt: now })
    .run();
  recordActivity(
    tx,
    a.id,
    actor,
    "related_added",
    { related: b.identifier },
    now,
  );
  recordActivity(
    tx,
    b.id,
    actor,
    "related_added",
    { related: a.identifier },
    now,
  );
  return true;
}

/** See `addRelated`; joins the caller's transaction. */
export function removeRelatedTx(
  tx: Tx,
  actor: Actor,
  aRef: string,
  bRef: string,
): boolean {
  const a = resolveIssue(tx, aRef);
  const b = resolveIssue(tx, bRef);
  const [lo, hi] = relatedPair(a.id, b.id);
  const existing = tx
    .select()
    .from(issueRelated)
    .where(and(eq(issueRelated.issueAId, lo), eq(issueRelated.issueBId, hi)))
    .get();
  if (!existing) return false;
  tx.delete(issueRelated)
    .where(and(eq(issueRelated.issueAId, lo), eq(issueRelated.issueBId, hi)))
    .run();
  const now = nowIso();
  recordActivity(
    tx,
    a.id,
    actor,
    "related_removed",
    { related: b.identifier },
    now,
  );
  recordActivity(
    tx,
    b.id,
    actor,
    "related_removed",
    { related: a.identifier },
    now,
  );
  return true;
}

/**
 * A change to one relation set of an issue: `set` replaces it, `remove` and
 * `add` are deltas (issue identifiers or ids). Removing a missing link and
 * adding an existing one are no-ops.
 */
export type RelationPatch = {
  set?: string[];
  add?: string[];
  remove?: string[];
};

/** The issue ids to unlink and link for `patch`, given the current set `have`. */
function planPatch(
  tx: Tx,
  have: RelatedIssue[],
  patch: RelationPatch | undefined,
): { remove: string[]; add: string[] } {
  const ids = (refs: string[] = []) => [
    ...new Set(refs.map((r) => resolveIssue(tx, r).id)),
  ];
  const set = patch?.set ? ids(patch.set) : undefined;
  return {
    remove: [
      ...(set ? have.map((r) => r.id).filter((id) => !set.includes(id)) : []),
      ...ids(patch?.remove),
    ],
    add: [...(set ?? []), ...ids(patch?.add)],
  };
}

/**
 * Applies `patch` to the related issues of `issueRef`, removals first.
 * Self-links are a `validation_error`. Returns whether anything changed.
 * Meant as part of an `IssueUpdateHook` body so it commits with the save.
 */
export function patchRelatedTx(
  tx: Tx,
  actor: Actor,
  issueRef: string,
  patch: RelationPatch,
): boolean {
  const self = resolveIssue(tx, issueRef);
  const plan = planPatch(tx, loadRelations(tx, self.id).related, patch);
  let changed = false;
  for (const id of plan.remove)
    changed = removeRelatedTx(tx, actor, self.id, id) || changed;
  for (const id of plan.add)
    changed = addRelatedTx(tx, actor, self.id, id) || changed;
  return changed;
}

/** Makes the related issues of `issueRef` exactly `related`; see `patchRelatedTx`. */
export function setRelatedTx(
  tx: Tx,
  actor: Actor,
  issueRef: string,
  related: string[],
): boolean {
  return patchRelatedTx(tx, actor, issueRef, { set: related });
}

/**
 * Applies a patch to the blockers of `issueRef` (`blockedBy`) and/or the
 * issues it blocks (`blocks`); an omitted side is untouched. Every removal on
 * both sides lands before any add, so flipping a direction or replacing both
 * sets can't trip the cycle check on an edge that is about to disappear.
 * Self-blocks and cycles are a `validation_error`. Returns whether anything
 * changed. Meant as an `IssueUpdateHook` body so it commits with the save.
 */
export function patchBlockersTx(
  tx: Tx,
  actor: Actor,
  issueRef: string,
  want: { blockedBy?: RelationPatch; blocks?: RelationPatch },
): boolean {
  const self = resolveIssue(tx, issueRef);
  const current = loadRelations(tx, self.id);
  type Edge = { blocker: string; blocked: string };
  const as = (other: string): Edge => ({ blocker: other, blocked: self.id });
  const to = (other: string): Edge => ({ blocker: self.id, blocked: other });
  const blockedBy = planPatch(tx, current.blockedBy, want.blockedBy);
  const blocks = planPatch(tx, current.blocks, want.blocks);
  let changed = false;
  for (const e of [...blockedBy.remove.map(as), ...blocks.remove.map(to)])
    changed = removeBlockerTx(tx, actor, e.blocker, e.blocked) || changed;
  for (const e of [...blockedBy.add.map(as), ...blocks.add.map(to)])
    changed = addBlockerTx(tx, actor, e.blocker, e.blocked) || changed;
  return changed;
}

/** Makes `blockedBy` and/or `blocks` of `issueRef` exactly the given sets; see `patchBlockersTx`. */
export function setBlockersTx(
  tx: Tx,
  actor: Actor,
  issueRef: string,
  want: { blockedBy?: string[]; blocks?: string[] },
): boolean {
  return patchBlockersTx(tx, actor, issueRef, {
    blockedBy: want.blockedBy && { set: want.blockedBy },
    blocks: want.blocks && { set: want.blocks },
  });
}

/** "A blocks B" and symmetric "related" relations. Both may cross projects. */
export function createRelationsService(ctx: ServiceContext) {
  return {
    /**
     * Records that `blockerRef` blocks `blockedRef`. Idempotent: an existing
     * relation is a no-op with no activity. Self-relations and cycles (direct or
     * transitive, e.g. A→B→C→A) are a `validation_error`. Returns whether anything
     * changed.
     */
    addBlocker(actor: Actor, blockerRef: string, blockedRef: string): boolean {
      return ctx.write((tx) => addBlockerTx(tx, actor, blockerRef, blockedRef));
    },

    /** Removes the relation if present; idempotent. Returns whether anything changed. */
    removeBlocker(
      actor: Actor,
      blockerRef: string,
      blockedRef: string,
    ): boolean {
      return ctx.write((tx) =>
        removeBlockerTx(tx, actor, blockerRef, blockedRef),
      );
    },

    /**
     * Records that two issues are related. Symmetric and idempotent in either
     * order; self-links are a `validation_error`. Returns whether anything
     * changed.
     */
    addRelated(actor: Actor, aRef: string, bRef: string): boolean {
      return ctx.write((tx) => addRelatedTx(tx, actor, aRef, bRef));
    },

    /** Removes the related link if present; idempotent. Returns whether anything changed. */
    removeRelated(actor: Actor, aRef: string, bRef: string): boolean {
      return ctx.write((tx) => removeRelatedTx(tx, actor, aRef, bRef));
    },
  };
}

export type RelationsService = ReturnType<typeof createRelationsService>;
