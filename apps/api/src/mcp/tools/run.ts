import { ServiceError as SharedServiceError } from "@traccia/shared";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ServiceError } from "../../service/errors.js";
import { runTool } from "../errors.js";
import type { McpContext } from "../server.js";

/** Runs a tool body, logging unexpected failures under the tool's name. */
export function runLogged(
  ctx: McpContext,
  tool: string,
  fn: () => CallToolResult | Promise<CallToolResult>,
): Promise<CallToolResult> {
  return runTool(
    async () => {
      try {
        return await fn();
      } catch (err) {
        throw forProfile(ctx, err);
      }
    },
    (err) => ctx.container.logger.error("mcp tool failed", { tool, err }),
  );
}

/** The label service's hint, which names a tool only `full` serves. */
const CREATE_LABEL_HINT = / Use save_issue_label to create one\.$/;

/**
 * Drops the unknown-label hint at `save_issue_label` where the profile does
 * not serve that tool, so the agent is not sent to a tool it cannot call.
 */
function forProfile(ctx: McpContext, err: unknown): unknown {
  if (
    (ctx.profile ?? "full") !== "full" &&
    (err instanceof SharedServiceError || err instanceof ServiceError)
  ) {
    err.message = err.message.replace(
      CREATE_LABEL_HINT,
      " Use an existing label, or ask the owner to create one.",
    );
  }
  return err;
}
