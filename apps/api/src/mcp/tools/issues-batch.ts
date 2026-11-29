import { type Actor, ServiceError } from "@traccia/shared";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createCommentTx } from "../../service/comments.js";
import type { Issue, IssueDetail } from "../../service/issues.js";
import { attachLabels } from "../../service/labels.js";
import { resolveProject } from "../../service/projects.js";
import {
  loadRelations,
  patchBlockersTx,
  patchRelatedTx,
} from "../../service/relations.js";
import { toolResult } from "../errors.js";
import type { McpContext } from "../server.js";
import { CREATE_OR_UPDATE, READ_ONLY } from "./helpers.js";
import {
  INCLUDES,
  presentIssueDetail,
  priority,
  relationItem,
  resolveMilestoneRef,
  STATUS_HELP,
} from "./issues.js";
import { compactIssue, compactObject, loadRefs } from "./present.js";
import { runLogged } from "./run.js";
import { mcpServices } from "./services.js";

export const MAX_BATCH_CREATE = 25;
export const MAX_BATCH_GET = 20;

const issueRefs = z.array(z.string()).optional();

const batchItem = z
  .object({
    ref: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Your key for this item, unique in the batch; other items' parentId, blockedBy, blocks, related may use it.",
      ),
    project: z.string().describe("Project key, name or id."),
    title: z.string(),
    description: z.string().optional(),
    status: z.string().optional().describe(STATUS_HELP),
    priority: priority.optional(),
    estimate: z.number().int().min(0).nullable().optional(),
    assignee: z.enum(["agent", "you"]).nullable().optional(),
    milestone: z.string().nullable().optional(),
    labels: issueRefs,
    parentId: z.string().optional(),
    blockedBy: issueRefs,
    blocks: issueRefs,
    related: issueRefs,
    comment: z.string().trim().min(1).optional(),
  })
  // An unknown field (e.g. save_issue's addLabels) fails instead of vanishing.
  .strict();
type BatchItem = z.infer<typeof batchItem>;

/** Items whose `ref` points at them, by ref. Duplicate refs are an error. */
function refIndex(items: BatchItem[]): Map<string, number> {
  const byRef = new Map<string, number>();
  items.forEach((item, i) => {
    if (item.ref === undefined) return;
    const first = byRef.get(item.ref);
    if (first !== undefined) {
      throw new ServiceError(
        "validation_error",
        `Duplicate ref '${item.ref}' (items[${first}] and items[${i}]); refs must be unique in the batch.`,
      );
    }
    byRef.set(item.ref, i);
  });
  return byRef;
}

/**
 * Item indexes in insert order: input order, except that an item whose
 * `parentId` is a batch ref comes after that parent. A parent cycle is an
 * error.
 */
function parentOrder(items: BatchItem[], byRef: Map<string, number>) {
  const order: number[] = [];
  const done = new Set<number>();
  const visit = (i: number, path: number[]) => {
    if (done.has(i)) return;
    if (path.includes(i)) {
      const cycle = [...path.slice(path.indexOf(i)), i].map(
        (j) => `'${items[j]?.ref}'`,
      );
      throw new ServiceError(
        "validation_error",
        `Parent cycle in batch: ${cycle.join(" -> ")} (each is the parent of the previous).`,
      );
    }
    const parent = items[i]?.parentId;
    const j = parent === undefined ? undefined : byRef.get(parent.trim());
    if (j !== undefined) visit(j, [...path, i]);
    done.add(i);
    order.push(i);
  };
  for (let i = 0; i < items.length; i++) visit(i, []);
  return order;
}

export function registerIssueBatchTools(server: McpServer, ctx: McpContext) {
  const { db } = ctx.container;
  const actor: Actor = ctx.actor;
  const services = mcpServices(ctx);

  server.registerTool(
    "batch_create_issues",
    {
      annotations: CREATE_OR_UPDATE,
      description: `Create up to ${MAX_BATCH_CREATE} issues atomically (all or none), with labels, relations and an optional comment each. parentId, blockedBy, blocks, related take an item's \`ref\` or an existing issue. Returns items in input order.`,
      inputSchema: {
        items: z.array(batchItem).min(1).max(MAX_BATCH_CREATE),
      },
    },
    ({ items }) =>
      runLogged(ctx, "batch_create_issues", () => {
        const byRef = refIndex(items);
        /** Prefixes an item's failure with its index and ref. */
        const at = <T>(i: number, fn: () => T): T => {
          try {
            return fn();
          } catch (err) {
            if (!(err instanceof ServiceError)) throw err;
            const ref = items[i]?.ref;
            const where = ref ? `items[${i}] (ref '${ref}')` : `items[${i}]`;
            throw new ServiceError(
              err.code,
              `${where}: ${err.message}`,
              err.details,
            );
          }
        };
        // Milestone names resolve per project, before any write (as in save_issue).
        const milestoneIds = items.map((item, i) =>
          at(i, () =>
            item.milestone
              ? resolveMilestoneRef(
                  db,
                  resolveProject(db, item.project).id,
                  item.milestone,
                )
              : undefined,
          ),
        );
        const order = parentOrder(items, byRef);

        // One transaction: any failure leaves no issue, label, relation,
        // comment, activity or search row, and uses up no identifier.
        const { made, commentIds } = services.issues.createMany(
          actor,
          (tx, create) => {
            const made: Issue[] = [];
            const commentIds: Array<string | undefined> = [];
            /** A batch ref becomes its new issue's id; anything else is an existing issue. */
            const resolve = (ref: string) => {
              const j = byRef.get(ref.trim());
              const issue = j === undefined ? undefined : made[j];
              return issue ? issue.id : ref;
            };
            for (const i of order) {
              const item = items[i] as BatchItem;
              made[i] = at(i, () =>
                create({
                  project: item.project,
                  title: item.title,
                  description: item.description,
                  status: item.status,
                  priority: item.priority,
                  estimate: item.estimate,
                  assignee: item.assignee,
                  milestoneId: milestoneIds[i],
                  parentId: item.parentId && resolve(item.parentId),
                }),
              );
            }
            items.forEach((item, i) => {
              at(i, () => {
                const id = (made[i] as Issue).id;
                if (item.labels?.length) {
                  attachLabels(tx, actor, id, item.labels);
                }
                if (item.blockedBy || item.blocks) {
                  patchBlockersTx(tx, actor, id, {
                    blockedBy: item.blockedBy && {
                      add: item.blockedBy.map(resolve),
                    },
                    blocks: item.blocks && { add: item.blocks.map(resolve) },
                  });
                }
                if (item.related) {
                  patchRelatedTx(tx, actor, id, {
                    add: item.related.map(resolve),
                  });
                }
                if (item.comment !== undefined) {
                  commentIds[i] = createCommentTx(tx, actor, id, {
                    body: item.comment,
                  }).id;
                }
              });
            });
            return { made, commentIds };
          },
        );

        const refs = loadRefs(db, made);
        return toolResult({
          items: items.map((item, i) => {
            const issue = made[i] as Issue;
            const withRelations =
              item.blockedBy !== undefined ||
              item.blocks !== undefined ||
              item.related !== undefined;
            const r = withRelations ? loadRelations(db, issue.id) : undefined;
            return compactObject({
              ref: item.ref,
              ...compactIssue(issue, refs),
              relations: r && {
                blockedBy: r.blockedBy.map(relationItem),
                blocks: r.blocks.map(relationItem),
                related: r.related.map(relationItem),
              },
              commentId: commentIds[i],
            });
          }),
        });
      }),
  );

  server.registerTool(
    "get_issues",
    {
      annotations: READ_ONLY,
      description: `Get up to ${MAX_BATCH_GET} issues in one call, each shaped like get_issue. \`include\` defaults to children, relations (add 'comments' etc. explicitly). Unknown or deleted ids go to notFound.`,
      inputSchema: {
        ids: z
          .array(z.string())
          .min(1)
          .max(MAX_BATCH_GET)
          .describe("Issue identifiers (ABC-123) or ids."),
        include: z.array(z.enum(INCLUDES)).optional(),
      },
    },
    ({ ids, include = ["relations", "children"] }) =>
      runLogged(ctx, "get_issues", () => {
        // Keys are case-insensitive, but ULIDs only match as stored, so a
        // miss does not mark its key seen: the right spelling may follow.
        const foundKeys = new Set<string>();
        const missedKeys = new Set<string>();
        const seenIds = new Set<string>();
        const found: IssueDetail[] = [];
        const notFound: string[] = [];
        for (const ref of ids) {
          const key = ref.toUpperCase();
          if (foundKeys.has(key)) continue;
          let issue: IssueDetail;
          try {
            issue = services.issues.get(ref, include);
          } catch (err) {
            if (err instanceof ServiceError && err.code === "not_found") {
              if (!missedKeys.has(key)) notFound.push(ref);
              missedKeys.add(key);
              continue;
            }
            throw err;
          }
          foundKeys.add(key);
          // An identifier and the ULID of the same issue count once.
          if (seenIds.has(issue.id)) continue;
          seenIds.add(issue.id);
          found.push(issue);
        }
        const refs = loadRefs(
          db,
          found.flatMap((issue) => [issue, ...issue.children]),
        );
        return toolResult({
          items: found.map((issue) =>
            presentIssueDetail(db, issue, include, refs),
          ),
          ...compactObject({ notFound }),
        });
      }),
  );
}
