import path from "node:path";
import type { AppContainer } from "../../rest/env.js";
import { createServices, type Services } from "../../service/index.js";
import {
  type AttachmentStorage,
  LocalDiskStorage,
} from "../../storage/index.js";
import type { McpContext } from "../server.js";

/**
 * The shared service container, wired the same way as the REST routes.
 * `storage` overrides the default local disk (the route's injected storage).
 */
export function buildMcpServices(
  { config, db }: AppContainer,
  storage?: AttachmentStorage,
): Services {
  return createServices({
    db,
    defaultIssueKey: config.defaultIssueKey,
    allowAgentPurge: config.allowAgentPurge,
    storage:
      storage ?? new LocalDiskStorage(path.join(config.dataDir, "attachments")),
  });
}

/** The caller's services: the ones built once by the route, or a new set. */
export function mcpServices(
  ctx: McpContext,
  storage?: AttachmentStorage,
): Services {
  return ctx.services ?? buildMcpServices(ctx.container, storage);
}
