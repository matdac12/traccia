import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { toolError, toolResult } from "../errors.js";
import { CREATE_OR_UPDATE } from "./helpers.js";
import type { McpContext } from "../server.js";
import { attachmentsByComment, presentComment } from "./present.js";
import { runLogged } from "./run.js";
import { mcpServices } from "./services.js";

/** `save_comment`. Comments are read through `get_issue` (newest page first). */
export function registerCommentTools(server: McpServer, ctx: McpContext) {
  const { db } = ctx.container;
  const services = mcpServices(ctx);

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
}
