import {
  ACTORS,
  type Actor,
  ISSUE_STATUSES,
  type IssueStatus,
  PROJECT_STATUSES,
  type ProjectStatus,
  type ReminderFailure,
  type ReminderStatus,
  TODO_STATES,
  type TodoState,
} from "@traccia/shared";
import { desc, sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// Spec 6.3. The FTS5 table `search_index` (6.4) is virtual and lives only in
// the SQL migration; Drizzle does not model it. Its `kind` column is free text,
// so it also holds `memory` and `document` rows (ADR 0014).

const inList = (column: string, values: readonly string[]) =>
  sql.raw(`${column} IN (${values.map((v) => `'${v}'`).join(",")})`);

const actorCheck = (name: string, column: string) =>
  check(name, inList(column, ACTORS));

export const issueKeys = sqliteTable(
  "issue_keys",
  {
    key: text("key").primaryKey(),
    nextNumber: integer("next_number").notNull().default(1),
  },
  (t) => [
    check(
      "issue_keys_key_format",
      sql`${t.key} GLOB '[A-Z][A-Z0-9]*' AND length(${t.key}) BETWEEN 2 AND 8`,
    ),
  ],
);

export const projects = sqliteTable(
  "projects",
  {
    id: text("id").primaryKey(),
    key: text("key")
      .notNull()
      .references(() => issueKeys.key),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    status: text("status").$type<ProjectStatus>().notNull().default("active"),
    createdBy: text("created_by").$type<Actor>().notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
    deletedBatch: text("deleted_batch"),
    deletedBy: text("deleted_by").$type<Actor>(),
  },
  () => [
    check("projects_status_check", inList("status", PROJECT_STATUSES)),
    actorCheck("projects_created_by_check", "created_by"),
  ],
);

export const milestones = sqliteTable(
  "milestones",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    targetDate: text("target_date"),
    sortOrder: real("sort_order").notNull().default(0),
    createdBy: text("created_by").$type<Actor>().notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
    deletedBatch: text("deleted_batch"),
    deletedBy: text("deleted_by").$type<Actor>(),
  },
  () => [actorCheck("milestones_created_by_check", "created_by")],
);

export const issues = sqliteTable(
  "issues",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    key: text("key")
      .notNull()
      .references(() => issueKeys.key),
    number: integer("number").notNull(),
    identifier: text("identifier").notNull().unique(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    status: text("status").$type<IssueStatus>().notNull().default("backlog"),
    priority: integer("priority").notNull().default(0),
    estimate: integer("estimate"),
    assignee: text("assignee").$type<Actor>(),
    milestoneId: text("milestone_id").references(() => milestones.id),
    parentId: text("parent_id").references((): AnySQLiteColumn => issues.id),
    sortOrder: real("sort_order").notNull().default(0),
    createdBy: text("created_by").$type<Actor>().notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    startedAt: text("started_at"),
    completedAt: text("completed_at"),
    canceledAt: text("canceled_at"),
    deletedAt: text("deleted_at"),
    deletedBatch: text("deleted_batch"),
    deletedBy: text("deleted_by").$type<Actor>(),
  },
  (t) => [
    check("issues_status_check", inList("status", ISSUE_STATUSES)),
    check("issues_priority_check", sql`${t.priority} BETWEEN 0 AND 4`),
    check(
      "issues_estimate_check",
      sql`${t.estimate} IS NULL OR ${t.estimate} >= 0`,
    ),
    check(
      "issues_assignee_check",
      sql`${t.assignee} IS NULL OR ${inList("assignee", ACTORS)}`,
    ),
    actorCheck("issues_created_by_check", "created_by"),
    uniqueIndex("issues_key_number_unique").on(t.key, t.number),
    index("issues_project_status")
      .on(t.projectId, t.status)
      .where(sql`${t.deletedAt} IS NULL`),
    index("issues_assignee")
      .on(t.assignee, t.status)
      .where(sql`${t.deletedAt} IS NULL`),
    index("issues_parent").on(t.parentId),
    index("issues_milestone").on(t.milestoneId),
    index("issues_updated").on(t.updatedAt),
  ],
);

export const labels = sqliteTable(
  "labels",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    color: text("color").notNull().default("#6b7280"),
    projectId: text("project_id").references(() => projects.id),
    createdAt: text("created_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (t) => [
    uniqueIndex("labels_unique_name")
      .on(sql`COALESCE(${t.projectId}, '')`, sql`lower(${t.name})`)
      .where(sql`${t.deletedAt} IS NULL`),
  ],
);

export const issueLabels = sqliteTable(
  "issue_labels",
  {
    issueId: text("issue_id")
      .notNull()
      .references(() => issues.id),
    labelId: text("label_id")
      .notNull()
      .references(() => labels.id),
  },
  (t) => [primaryKey({ columns: [t.issueId, t.labelId] })],
);

/** "blocker blocks blocked" */
export const issueRelations = sqliteTable(
  "issue_relations",
  {
    blockerId: text("blocker_id")
      .notNull()
      .references(() => issues.id),
    blockedId: text("blocked_id")
      .notNull()
      .references(() => issues.id),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.blockerId, t.blockedId] }),
    check("issue_relations_no_self", sql`${t.blockerId} <> ${t.blockedId}`),
  ],
);

/**
 * Symmetric "related" relations. One row per link, canonicalised so that
 * `issue_a_id < issue_b_id` (the primary key then makes a reversed duplicate
 * impossible). The pair shows up on both issues.
 */
export const issueRelated = sqliteTable(
  "issue_related",
  {
    issueAId: text("issue_a_id")
      .notNull()
      .references(() => issues.id),
    issueBId: text("issue_b_id")
      .notNull()
      .references(() => issues.id),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.issueAId, t.issueBId] }),
    check("issue_related_no_self", sql`${t.issueAId} <> ${t.issueBId}`),
    check("issue_related_canonical", sql`${t.issueAId} < ${t.issueBId}`),
  ],
);

export const comments = sqliteTable(
  "comments",
  {
    id: text("id").primaryKey(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issues.id),
    parentId: text("parent_id").references((): AnySQLiteColumn => comments.id),
    body: text("body").notNull(),
    actor: text("actor").$type<Actor>().notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
    deletedBatch: text("deleted_batch"),
    deletedBy: text("deleted_by").$type<Actor>(),
  },
  (t) => [
    actorCheck("comments_actor_check", "actor"),
    index("comments_issue").on(t.issueId, t.createdAt),
  ],
);

export const attachments = sqliteTable(
  "attachments",
  {
    id: text("id").primaryKey(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issues.id),
    commentId: text("comment_id").references(() => comments.id),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256").notNull(),
    storageKey: text("storage_key").notNull(),
    actor: text("actor").$type<Actor>().notNull(),
    createdAt: text("created_at").notNull(),
    deletedAt: text("deleted_at"),
    deletedBatch: text("deleted_batch"),
    deletedBy: text("deleted_by").$type<Actor>(),
  },
  () => [actorCheck("attachments_actor_check", "actor")],
);

export const memories = sqliteTable(
  "memories",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    tags: text("tags").notNull().default("[]"),
    createdBy: text("created_by").$type<Actor>().notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
    deletedBatch: text("deleted_batch"),
    deletedBy: text("deleted_by").$type<Actor>(),
    /**
     * The newer memory (same project) that replaces this one. MCP lists hide
     * superseded memories by default. Never equal to `id` (service check).
     */
    supersededBy: text("superseded_by").references(
      (): AnySQLiteColumn => memories.id,
    ),
  },
  (t) => [
    actorCheck("memories_created_by_check", "created_by"),
    index("memories_project")
      .on(t.projectId)
      .where(sql`${t.deletedAt} IS NULL`),
  ],
);

export const documents = sqliteTable(
  "documents",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    storageKey: text("storage_key").notNull(),
    sha256: text("sha256").notNull(),
    description: text("description").notNull().default(""),
    createdBy: text("created_by").$type<Actor>().notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
    deletedBatch: text("deleted_batch"),
    deletedBy: text("deleted_by").$type<Actor>(),
  },
  (t) => [
    actorCheck("documents_created_by_check", "created_by"),
    index("documents_project")
      .on(t.projectId)
      .where(sql`${t.deletedAt} IS NULL`),
  ],
);

/** Personal Space To-dos (docs/personal-space.md §3, ADR 0017). */
export const todos = sqliteTable(
  "todos",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    /** Planned day, `YYYY-MM-DD` in the Owner timezone; null is Anytime. */
    day: text("day"),
    /** Reminder `HH:MM` on the Planned day; requires `day`. */
    reminderTime: text("reminder_time"),
    /** Null exactly when there is no Reminder. */
    reminderStatus: text("reminder_status").$type<ReminderStatus>(),
    reminderSentAt: text("reminder_sent_at"),
    reminderAttempts: integer("reminder_attempts").notNull().default(0),
    /** Set while retrying a transient delivery failure. */
    reminderNextAttemptAt: text("reminder_next_attempt_at"),
    reminderFailure: text("reminder_failure").$type<ReminderFailure>(),
    state: text("state").$type<TodoState>().notNull().default("open"),
    closedAt: text("closed_at"),
    parentId: text("parent_id").references((): AnySQLiteColumn => todos.id),
    position: real("position").notNull().default(0),
    details: text("details"),
    createdBy: text("created_by").$type<Actor>().notNull(),
    /** Name of the creating Token, copied so revoking it later keeps "via Parla". */
    createdByToken: text("created_by_token").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
    deletedBatch: text("deleted_batch"),
    deletedBy: text("deleted_by").$type<Actor>(),
  },
  (t) => [
    check("todos_state_check", inList("state", TODO_STATES)),
    actorCheck("todos_created_by_check", "created_by"),
    check(
      "todos_reminder_needs_day",
      sql`${t.reminderTime} IS NULL OR ${t.day} IS NOT NULL`,
    ),
    check(
      "todos_reminder_status_iff_time",
      sql`(${t.reminderTime} IS NULL) = (${t.reminderStatus} IS NULL)`,
    ),
    index("todos_open_day")
      .on(t.state, t.day)
      .where(sql`${t.deletedAt} IS NULL`),
    index("todos_parent").on(t.parentId),
    index("todos_due")
      .on(t.day, t.reminderTime)
      .where(
        sql`${t.state} = 'open' AND ${t.reminderStatus} = 'pending' AND ${t.deletedAt} IS NULL`,
      ),
    index("todos_closed")
      .on(desc(t.closedAt), desc(t.id))
      .where(sql`${t.state} <> 'open' AND ${t.deletedAt} IS NULL`),
  ],
);

/** Projects named by `@KEY` in a To-do's title, rewritten on every title save. */
export const todoReferences = sqliteTable(
  "todo_references",
  {
    todoId: text("todo_id")
      .notNull()
      .references(() => todos.id),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
  },
  (t) => [primaryKey({ columns: [t.todoId, t.projectId] })],
);

export const activity = sqliteTable(
  "activity",
  {
    id: text("id").primaryKey(),
    issueId: text("issue_id")
      .notNull()
      .references(() => issues.id),
    actor: text("actor").$type<Actor>().notNull(),
    type: text("type").notNull(),
    data: text("data").notNull().default("{}"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    actorCheck("activity_actor_check", "actor"),
    index("activity_issue").on(t.issueId, t.createdAt),
  ],
);

export const tokens = sqliteTable(
  "tokens",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    actor: text("actor").$type<Actor>().notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    scopes: text("scopes").notNull().default("all"),
    createdAt: text("created_at").notNull(),
    lastUsedAt: text("last_used_at"),
    revokedAt: text("revoked_at"),
    /** Set on OAuth access tokens (short-lived); null for static tokens. */
    expiresAt: text("expires_at"),
  },
  () => [actorCheck("tokens_actor_check", "actor")],
);

/** RFC 7591 public clients registered through `POST /register`. */
export const oauthClients = sqliteTable("oauth_clients", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** JSON array of exact-match redirect URIs. */
  redirectUris: text("redirect_uris").notNull(),
  createdAt: text("created_at").notNull(),
});

export const oauthAuthCodes = sqliteTable("oauth_auth_codes", {
  codeHash: text("code_hash").primaryKey(),
  clientId: text("client_id")
    .notNull()
    .references(() => oauthClients.id),
  redirectUri: text("redirect_uri").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  expiresAt: text("expires_at").notNull(),
  usedAt: text("used_at"),
  /** The token row this code was exchanged for; revoked if the code is replayed. */
  tokenId: text("token_id").references(() => tokens.id),
  createdAt: text("created_at").notNull(),
});

export const oauthRefreshTokens = sqliteTable(
  "oauth_refresh_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClients.id),
    /** The `tokens` row (the grant) whose access token this refreshes. */
    tokenId: text("token_id")
      .notNull()
      .references(() => tokens.id),
    expiresAt: text("expires_at").notNull(),
    usedAt: text("used_at"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("oauth_refresh_tokens_token_idx").on(t.tokenId)],
);
