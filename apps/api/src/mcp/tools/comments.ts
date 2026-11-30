import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { toolError, toolResult } from "../errors.js";
import { CREATE_OR_UPDATE } from "./helpers.js";
import type { McpContext } from "../server.js";
import { ack } from "./present.js";
import { runLogged } from "./run.js";
import { mcpServices } from "./services.js";

/** `save_comment`. Comments are read through `get_issue` (newest page first). */
export function registerCommentTools(server: McpServer, ctx: McpContext) {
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
          return toolResult(
            ack(services.comments.update(ctx.actor, id, { body })),
          );
        }
        if (!issueId) {
          return toolError(
            "Creating a comment requires 'issueId'. To edit a comment pass its 'id'.",
          );
        }
        return toolResult(
          ack(services.comments.create(ctx.actor, issueId, { body, parentId })),
        );
      }),
  );
}
