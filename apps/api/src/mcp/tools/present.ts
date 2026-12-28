import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "../../db/connection.js";
import {
  issueLabels,
  issues,
  labels,
  milestones,
  projects,
} from "../../db/schema.js";
import type { Attachment } from "../../service/attachments.js";
import type { Comment } from "../../service/comments.js";
import type { Issue } from "../../service/issues.js";
import type { SearchResult } from "../../service/search.js";

/** Drops null, undefined, empty strings and empty arrays (spec: omit empty fields). */
export function compactObject<T extends Record<string, unknown>>(
  obj: T,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(obj).filter(
      ([, v]) =>
        v !== null &&
        v !== undefined &&
        v !== "" &&
        !(Array.isArray(v) && v.length === 0),
    ),
  );
}

const SNIPPET_CHARS = 100;

/** How much of a description or comment body a `brief` read keeps. */
const BRIEF_CHARS = 500;

/**
 * The first `max` characters of `text`, ending in "…" when anything was cut.
 * The cut never splits a surrogate pair (an emoji straddling it is left out
 * whole).
 */
function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  const cut = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  return `${text.slice(0, cut).trimEnd()}…`;
}

/** First line-collapsed chunk of a description, for list views. */
export function descriptionSnippet(description: string): string {
  return cutText(description.replace(/\s+/g, " ").trim(), SNIPPET_CHARS);
}

/** Most characters a search `match` keeps, and how many of them before the hit. */
const MATCH_CHARS = 120;
const MATCH_LEAD_CHARS = 40;

/**
 * What a `list_issues` item says about its search hit: the row it is in and
 * the fragment around it, line-collapsed and unmarked. The fragment counts
 * words, so one with very long words is cut, keeping the first hit.
 */
export function presentMatch({ source, snippet }: SearchResult) {
  const plain = (segments: typeof snippet) =>
    segments
      .map((s) => s.text)
      .join("")
      .replace(/\s+/g, " ");
  const hit = Math.max(
    snippet.findIndex((s) => s.match),
    0,
  );
  let lead = plain(snippet.slice(0, hit)).trimStart();
  const rest = plain(snippet.slice(hit)).trimEnd();
  if (
    lead.length > MATCH_LEAD_CHARS &&
    lead.length + rest.length > MATCH_CHARS
  ) {
    // Never starts on the second half of a surrogate pair.
    lead = `…${lead.slice(1 - MATCH_LEAD_CHARS).replace(/^[\uDC00-\uDFFF]/, "")}`;
  }
  return { in: source, text: cutText(lead + rest, MATCH_CHARS) };
}

/**
 * `item` with its text field cut for a `brief` read. A cut one also gets
 * `<field>Truncated: true`, so it is never mistaken for the whole text.
 */
export function briefText(
  item: Record<string, unknown>,
  field: string,
): Record<string, unknown> {
  const text = item[field];
  if (typeof text !== "string" || text.length <= BRIEF_CHARS) return item;
  return {
    ...item,
    [field]: cutText(text, BRIEF_CHARS),
    [`${field}Truncated`]: true,
  };
}

/** Human-readable references for a batch of issues, loaded with a handful of queries. */
export function loadRefs(db: Db, rows: Issue[]) {
  const ids = rows.map((r) => r.id);
  const labelNames = new Map<string, string[]>();
  if (ids.length) {
    const attached = db
      .select({ issueId: issueLabels.issueId, name: labels.name })
      .from(issueLabels)
      .innerJoin(labels, eq(labels.id, issueLabels.labelId))
      .where(and(inArray(issueLabels.issueId, ids), isNull(labels.deletedAt)))
      .orderBy(labels.name)
      .all();
    for (const a of attached) {
      labelNames.set(a.issueId, [...(labelNames.get(a.issueId) ?? []), a.name]);
    }
  }
  const milestoneIds = [
    ...new Set(rows.flatMap((r) => (r.milestoneId ? [r.milestoneId] : []))),
  ];
  const milestoneNames = new Map(
    milestoneIds.length
      ? db
          .select({ id: milestones.id, name: milestones.name })
          .from(milestones)
          .where(inArray(milestones.id, milestoneIds))
          .all()
          .map((m) => [m.id, m.name])
      : [],
  );
  const parentIds = [
    ...new Set(rows.flatMap((r) => (r.parentId ? [r.parentId] : []))),
  ];
  const parentIdentifiers = new Map(
    parentIds.length
      ? db
          .select({ id: issues.id, identifier: issues.identifier })
          .from(issues)
          .where(inArray(issues.id, parentIds))
          .all()
          .map((p) => [p.id, p.identifier])
      : [],
  );
  const projectIds = [...new Set(rows.map((r) => r.projectId))];
  const projectKeys = new Map(
    projectIds.length
      ? db
          .select({ id: projects.id, key: projects.key })
          .from(projects)
          .where(inArray(projects.id, projectIds))
          .all()
          .map((p) => [p.id, p.key])
      : [],
  );
  return { labelNames, milestoneNames, parentIdentifiers, projectKeys };
}

type Refs = ReturnType<typeof loadRefs>;

/**
 * The compact list-item shape from spec A.3. List rows carrying
 * `unresolvedBlockers` also get `blockedBy` (their identifiers).
 */
export function compactIssue(
  issue: Issue & { unresolvedBlockers?: Array<{ identifier: string }> },
  refs: Refs,
) {
  return compactObject({
    identifier: issue.identifier,
    title: issue.title,
    status: issue.status,
    // 0 is "no priority": omitted like any empty field.
    priority: issue.priority || undefined,
    assignee: issue.assignee,
    labels: refs.labelNames.get(issue.id),
    project: refs.projectKeys.get(issue.projectId),
    milestone: issue.milestoneId
      ? refs.milestoneNames.get(issue.milestoneId)
      : null,
    parent: issue.parentId ? refs.parentIdentifiers.get(issue.parentId) : null,
    estimate: issue.estimate,
    updatedAt: issue.updatedAt,
    descriptionSnippet: descriptionSnippet(issue.description),
    deleted: issue.deletedAt ? true : undefined,
    blockedBy: issue.unresolvedBlockers?.map((b) => b.identifier),
  });
}

/**
 * What `save_issue` and `batch_create_issues` answer: enough to chain the
 * next call (`updatedAt` is the next `expectedUpdatedAt`), no echo of what
 * the agent sent.
 */
export function issueAck(issue: Issue, commentId?: string) {
  return compactObject({
    identifier: issue.identifier,
    status: issue.status,
    updatedAt: issue.updatedAt,
    commentId,
  });
}

/** What the other create/update tools answer: the id and the new `updatedAt`. */
export const ack = (row: { id: string; updatedAt: string }) => ({
  id: row.id,
  updatedAt: row.updatedAt,
});

export function compactIssues(
  db: Db,
  rows: Array<Parameters<typeof compactIssue>[0]>,
) {
  const refs = loadRefs(db, rows);
  return rows.map((r) => compactIssue(r, refs));
}

export function presentAttachment(a: Attachment) {
  return compactObject({
    id: a.id,
    filename: a.filename,
    mimeType: a.mimeType,
    sizeBytes: a.sizeBytes,
    commentId: a.commentId,
    createdAt: a.createdAt,
  });
}

export function presentComment(c: Comment, commentAttachments: Attachment[]) {
  return compactObject({
    id: c.id,
    body: c.body,
    actor: c.actor,
    parentId: c.parentId,
    createdAt: c.createdAt,
    // Present only once the comment was edited.
    updatedAt: c.updatedAt === c.createdAt ? undefined : c.updatedAt,
    attachments: commentAttachments.map(presentAttachment),
    deleted: c.deletedAt ? true : undefined,
  });
}
