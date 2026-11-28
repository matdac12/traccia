import { mcpPaginationShape, PURGE_NOTE, ServiceError } from "@traccia/shared";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { canPurge } from "../../auth/permissions.js";
import { decodeCursor, encodeCursor } from "../../rest/pagination.js";
import { resolveIssue } from "../../service/issues.js";
import { toolError, toolResult } from "../errors.js";
import {
  CREATE_OR_UPDATE,
  DESTRUCTIVE,
  PURGE_DENIED_MESSAGE,
  READ_ONLY,
} from "./helpers.js";
import type { McpContext } from "../server.js";
import { attachmentsByComment, presentComment } from "./present.js";
import { runLogged } from "./run.js";
import { mcpServices } from "./services.js";

const DEFAULT_LIMIT = 50;

export function registerCommentTools(server: McpServer, ctx: McpContext) {
  const { db } = ctx.container;
  const services = mcpServices(ctx);

  server.registerTool(
    "list_comments",
    {
      annotations: READ_ONLY,
      description:
        "List an issue's comments oldest first, replies right after their parent (parentId set).",
      inputSchema: {
        issueId: z.string().describe("Issue identifier (ABC-123)."),
        includeDeleted: z.boolean().optional(),
        order: z
          .enum(["asc", "desc"])
          .optional()
          .describe("desc: newest threads first; replies stay oldest first."),
        ...mcpPaginationShape,
      },
    },
    ({ issueId, includeDeleted, order, limit, cursor }) =>
      runLogged(ctx, "list_comments", () => {
        const threads = services.comments.list(issueId, { includeDeleted });
        if (order === "desc") threads.reverse();
        const flat = threads.flatMap(({ replies, ...top }) => [
          top,
          ...replies,
        ]);
        let offset = 0;
        if (cursor) {
          const payload = decodeCursor(cursor) as {
            offset?: unknown;
            order?: unknown;
          };
          if (
            typeof payload.offset !== "number" ||
            !Number.isInteger(payload.offset) ||
            payload.offset < 0 ||
            // Cursors from before `order` existed have none: they are asc.
            (payload.order ?? "asc") !== (order ?? "asc")
          ) {
            throw new ServiceError("validation_error", "Invalid cursor");
          }
          offset = payload.offset;
        }
        const size = limit ?? DEFAULT_LIMIT;
        const issue = resolveIssue(db, issueId);
        const files = attachmentsByComment(db, issue.id);
        const items = flat
          .slice(offset, offset + size)
          .map((c) => presentComment(c, files.get(c.id) ?? []));
        return toolResult({
          items,
          ...(flat.length > offset + size
            ? {
                nextCursor: encodeCursor({
                  offset: offset + size,
                  order: order ?? "asc",
                }),
              }
            : {}),
        });
      }),
  );

  server.registerTool(
    "save_comment",
    {
      annotations: CREATE_OR_UPDATE,
      description:
        "Create (no id; needs issueId) or edit (with id; own comments only) a comment. parentId replies to a top-level comment (one level of threading).",
      inputSchema: {
        id: z.string().optional(),
        issueId: z.string().optional(),
        body: z.string().min(1).describe("Markdown."),
        parentId: z.string().optional(),
      },
    },
    ({ id, issueId, body, parentId }) =>
      runLogged(ctx, "save_comment", () => {
        if (id) {
          if (issueId || parentId) {
            return toolError(
              "issueId and parentId only apply when creating a comment; omit them when editing (with id).",
            );
          }
          const c = services.comments.update(ctx.actor, id, { body });
          return toolResult(
            presentComment(
              c,
              attachmentsByComment(db, c.issueId).get(c.id) ?? [],
            ),
          );
        }
        if (!issueId) {
          return toolError(
            "Creating a comment requires 'issueId'. To edit a comment pass its 'id'.",
          );
        }
        const c = services.comments.create(ctx.actor, issueId, {
          body,
          parentId,
        });
        return toolResult(presentComment(c, []));
      }),
  );

  server.registerTool(
    "delete_comment",
    {
      annotations: DESTRUCTIVE,
      description: `Soft-delete a comment and its replies (restorable via restore). ${PURGE_NOTE}`,
      inputSchema: {
        id: z.string().describe("Comment id."),
        purge: z.boolean().optional(),
      },
    },
    ({ id, purge }) =>
      runLogged(ctx, "delete_comment", async () => {
        if (purge && !canPurge(ctx.actor, ctx.container.config)) {
          return toolError(PURGE_DENIED_MESSAGE);
        }
        const result = await services.trash.delete(ctx.actor, "comment", id, {
          purge: purge ?? false,
        });
        return toolResult({ ...result });
      }),
  );
}
