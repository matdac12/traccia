import type { Actor } from "@traccia/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import pkg from "../../package.json" with { type: "json" };
import type { AppContainer } from "../rest/env.js";
import { runTool, toolResult } from "./errors.js";
import {
  type AttachmentToolDeps,
  registerAttachmentTools,
} from "./tools/attachments.js";
import { registerCommentTools } from "./tools/comments.js";
import { registerDeleteTool } from "./tools/delete.js";
import { registerDocumentTools } from "./tools/documents.js";
import { READ_ONLY } from "./tools/helpers.js";
import { registerIssueTools } from "./tools/issues.js";
import { registerIssueBatchTools } from "./tools/issues-batch.js";
import { registerLabelTools } from "./tools/labels.js";
import { registerMemoryTools } from "./tools/memories.js";
import { registerMilestoneTools } from "./tools/milestones.js";
import { registerProjectTools } from "./tools/projects.js";
import { registerRestoreTool } from "./tools/restore.js";

/** The caller, resolved by the auth middleware before the transport runs. */
export type McpContext = {
  container: AppContainer;
  actor: Actor;
  tokenName: string;
};

/**
 * Returned on `initialize`. At most 1,500 characters; the first 512 stand on
 * their own (clients may cut there) and carry the highest-signal guidance.
 */
export const MCP_SERVER_INSTRUCTIONS = [
  'Start with get_project (rules, milestones, memories, documents). Ready work: list_issues with status: "open", unblockedOnly: true. save_issue with comment sets status and notes why in one call; on existing issues prefer addLabels/removeLabels, addBlockedBy/removeBlockedBy to full-replace arrays. File linked issues via batch_create_issues (ref keys); read many via get_issues. Never invent labels (list_issue_labels first); pass expectedUpdatedAt on shared issues; deletes are soft (restore undoes them).',
  "",
  "More:",
  "- Traccia is a private issue tracker. Issues are ABC-123 identifiers; list_issues returns compact items, get_issue the full text. Page with nextCursor.",
  "- save_issue without id creates; with id only the given fields change, but description replaces the whole text and labels, blockedBy, blocks, related replace the whole set. For small changes to a long description use descriptionEdits.",
  "- Writes are attributed to this token's actor (whoami).",
  "- Durable project knowledge: save_memory (short titled notes). Files: create_document. Screenshots on an issue: create_attachment.",
  "- Agents cannot purge issues, comments, attachments, projects or milestones by default; soft-delete instead.",
].join("\n");

/** Static tool sets selected by `POST /mcp?profile=` (spec §2.3). */
export const MCP_PROFILES = ["full", "worker", "readonly"] as const;
export type McpProfile = (typeof MCP_PROFILES)[number];

/** The everyday writes `worker` adds to the read-only tools. */
const WORKER_WRITE_TOOLS = new Set([
  "save_issue",
  "batch_create_issues",
  "save_comment",
  "create_attachment",
  "save_memory",
  "create_document",
  "update_document",
]);

export function isMcpProfile(value: string): value is McpProfile {
  return (MCP_PROFILES as readonly string[]).includes(value);
}

/**
 * Builds a server for one request (stateless). Tools are thin adapters over
 * the service layer and take the actor from `ctx`, never from tool input.
 * `profile` narrows the registered tools; a tool outside it is unknown to
 * the SDK, so calling it fails like any unknown tool.
 *
 * `whoami` is kept deliberately: it is the cheapest way for an agent (or a
 * smoke test) to confirm its token works and which actor its writes get.
 */
export function createMcpServer(
  ctx: McpContext,
  deps: { attachments: AttachmentToolDeps },
  profile: McpProfile = "full",
): McpServer {
  const server = new McpServer(
    { name: "traccia", version: pkg.version },
    { instructions: MCP_SERVER_INSTRUCTIONS },
  );

  server.registerTool(
    "whoami",
    {
      description:
        "The actor ('agent' or 'you') and token name this connection writes as.",
      annotations: READ_ONLY,
    },
    () =>
      runTool(
        () => toolResult({ actor: ctx.actor, tokenName: ctx.tokenName }),
        (err) =>
          ctx.container.logger.error("mcp tool failed", {
            tool: "whoami",
            err,
          }),
      ),
  );

  registerIssueTools(server, ctx);
  registerIssueBatchTools(server, ctx);
  registerCommentTools(server, ctx);
  registerAttachmentTools(server, ctx, deps.attachments);
  registerMemoryTools(server, ctx);
  registerDocumentTools(server, ctx, deps.attachments);
  registerProjectTools(server, ctx);
  registerMilestoneTools(server, ctx);
  registerLabelTools(server, ctx);
  registerRestoreTool(server, ctx);
  registerDeleteTool(server, ctx, deps.attachments);

  const tools = registeredTools(server);
  for (const [name, tool] of Object.entries(tools)) {
    if (!inProfile(profile, name, tool.annotations)) delete tools[name];
    // The SDK stamps `execution: { taskSupport: "forbidden" }` on every tool,
    // which is what an absent `execution` already means; it costs ~40 bytes
    // per tool in every `tools/list` (TRC-123).
    else delete tool.execution;
  }

  return server;
}

function inProfile(
  profile: McpProfile,
  name: string,
  annotations: ToolAnnotations | undefined,
): boolean {
  if (profile === "full" || annotations?.readOnlyHint === true) return true;
  return profile === "worker" && WORKER_WRITE_TOOLS.has(name);
}

/**
 * The SDK's registry of tools, keyed by name; `tools/list` and `tools/call`
 * both read it. There is no public accessor, so the tool-list and profile
 * tests fail if an SDK upgrade moves it.
 */
function registeredTools(server: McpServer) {
  return (
    (
      server as unknown as {
        _registeredTools?: Record<
          string,
          { execution?: unknown; annotations?: ToolAnnotations }
        >;
      }
    )._registeredTools ?? {}
  );
}
