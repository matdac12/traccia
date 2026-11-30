import { RESTORE_TYPES } from "@traccia/shared";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { McpContext } from "../server.js";
import type { AttachmentToolDeps } from "./attachments.js";
import {
  DESTRUCTIVE,
  defineTool,
  explainPurgeDenied,
  nonZeroCounts,
  resolveProjectRef,
} from "./helpers.js";
import { mcpServices } from "./services.js";

/**
 * One delete tool for every type `restore` takes (TRC-209 replaced the seven
 * `delete_*` tools). Soft delete and purge semantics are the trash service's,
 * so permissions per type stay what they were.
 */
export function registerDeleteTool(
  server: McpServer,
  ctx: McpContext,
  deps: AttachmentToolDeps,
) {
  // Purging an attachment or document removes its file, so the trash
  // service needs the same storage as the attachment tools.
  const { projects, trash } = mcpServices(ctx, deps.storage);
  defineTool(
    server,
    ctx,
    "delete",
    "Soft-delete an item and what hangs off it (an issue takes its sub-issues, comments and attachments; a milestone's issues stay, unlinked). Restorable via restore. purge=true permanently removes an already-deleted item: agents may purge memories and documents only (others need ALLOW_AGENT_PURGE).",
    DESTRUCTIVE,
    {
      type: z.enum(RESTORE_TYPES),
      id: z
        .string()
        .min(1)
        .describe("Identifier for issues; key, name or id for projects."),
      purge: z.boolean().optional(),
    },
    async ({ type, id, purge }) => {
      const ref =
        type === "project"
          ? resolveProjectRef(projects, id, { includeDeleted: purge }).id
          : id;
      try {
        const result = await trash.delete(ctx.actor, type, ref, { purge });
        if ("failedFiles" in result) {
          for (const storageKey of result.failedFiles) {
            ctx.container.logger.error("purged file not removed", {
              type,
              id: result.id,
              storageKey,
            });
          }
        }
        return { ...result, counts: nonZeroCounts(result.counts) };
      } catch (err) {
        if (purge) explainPurgeDenied(err);
        throw err;
      }
    },
  );
}
