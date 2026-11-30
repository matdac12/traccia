import path from "node:path";
import { createServices } from "../../service/index.js";
import {
  type AttachmentStorage,
  LocalDiskStorage,
} from "../../storage/index.js";
import type { McpContext } from "../server.js";

/**
 * The shared service container, wired the same way as the REST routes.
 * `storage` overrides the default local disk (the route's injected storage).
 */
export function mcpServices(
  { container }: McpContext,
  storage?: AttachmentStorage,
) {
  const { config, db } = container;
  return createServices({
    db,
    defaultIssueKey: config.defaultIssueKey,
    allowAgentPurge: config.allowAgentPurge,
    storage:
      storage ?? new LocalDiskStorage(path.join(config.dataDir, "attachments")),
  });
}
