import type { Actor } from "@traccia/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ListToolsRequestSchema,
  type Tool,
  type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import pkg from "../../package.json" with { type: "json" };
import type { AppContainer } from "../rest/env.js";
import type { Services } from "../service/index.js";
import { strictInput, trimInputSchema } from "./schema.js";
import {
  type AttachmentToolDeps,
  registerAttachmentTools,
} from "./tools/attachments.js";
import { registerCommentTools } from "./tools/comments.js";
import { registerDeleteTool } from "./tools/delete.js";
import { registerDocumentTools } from "./tools/documents.js";
import { registerIssueTools } from "./tools/issues.js";
import { registerIssueBatchTools } from "./tools/issues-batch.js";
import { registerLabelTools } from "./tools/labels.js";
import { registerMemoryTools } from "./tools/memories.js";
import { registerMilestoneTools } from "./tools/milestones.js";
import { registerProjectTools } from "./tools/projects.js";
import { registerRestoreTool } from "./tools/restore.js";
import { buildMcpServices } from "./tools/services.js";

/** The caller, resolved by the auth middleware before the transport runs. */
export type McpContext = {
  container: AppContainer;
  actor: Actor;
  /** Built once per route; `createMcpServer` builds them when absent. */
  services?: Services;
  /** Set by `createMcpServer`; error hints name only tools it serves. */
  profile?: McpProfile;
};

/**
 * Returned on `initialize`. At most 1,500 characters; the first 512 stand on
 * their own (clients may cut there) and carry the highest-signal guidance.
 * Names the token's actor, which is what `whoami` used to report. A profile
 * hears only about the tools it serves: `worker` has no delete or restore,
 * `readonly` no writes at all (and no actor line).
 */
export function mcpServerInstructions(
  actor: Actor,
  profile: McpProfile = "full",
): string {
  const writes = profile !== "readonly";
  const deletes = profile === "full";
  const head = [
    'Start with get_project (rules, milestones, memories, documents). Ready work: list_issues with status: "open", unblockedOnly: true.',
    writes &&
      "save_issue with comment sets status and notes why in one call; on existing issues prefer addLabels/removeLabels, addBlockedBy/removeBlockedBy to full-replace arrays. File linked issues via batch_create_issues (ref keys).",
    "Read many with get_issue ids.",
    writes &&
      "Never invent labels (list_issue_labels first); pass expectedUpdatedAt on shared issues.",
    deletes && "Deletes are soft (restore undoes them).",
  ];
  return [
    head.filter(Boolean).join(" "),
    "",
    "More:",
    "- Traccia is a private issue tracker. Issues are ABC-123 identifiers; list_issues returns compact items, get_issue the full text and the 3 newest comments (commentsCursor pages back). Page with nextCursor.",
    writes &&
      "- save_issue without id creates; with id only the given fields change, but description replaces the whole text and labels, blockedBy, blocks, related replace the whole set. For small changes to a long description use descriptionEdits; for many issues batch_update_issues.",
    writes
      ? "- Durable project knowledge: save_memory (short titled notes). Files: create_document. Screenshots on an issue: create_attachment."
      : "- Durable project knowledge: list_memories, get_memory. Files: list_documents, get_document.",
    deletes &&
      "- Agents cannot purge issues, comments, attachments, projects or milestones by default; soft-delete instead.",
    writes && `- Writes are attributed to: ${actor}.`,
  ]
    .filter((line) => line !== false)
    .join("\n");
}

/** The instructions an `agent` token gets (the common case). */
export const MCP_SERVER_INSTRUCTIONS = mcpServerInstructions("agent");

/** Static tool sets selected by `POST /mcp?profile=` (spec §2.3). */
export const MCP_PROFILES = ["full", "worker", "readonly"] as const;
export type McpProfile = (typeof MCP_PROFILES)[number];

/** The everyday writes `worker` adds to the read-only tools. */
const WORKER_WRITE_TOOLS = new Set([
  "save_issue",
  "batch_create_issues",
  "batch_update_issues",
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
 */
export function createMcpServer(
  caller: McpContext,
  deps: { attachments: AttachmentToolDeps },
  profile: McpProfile = "full",
): McpServer {
  const ctx: McpContext = {
    ...caller,
    profile,
    services:
      caller.services ??
      buildMcpServices(caller.container, deps.attachments.storage),
  };
  const server = new McpServer(
    { name: "traccia", version: pkg.version },
    { instructions: mcpServerInstructions(ctx.actor, profile) },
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

  applyProfile(server, profile);
  return server;
}

/**
 * Narrows the registered tools to `profile`, makes their inputs strict and
 * trims `tools/list`. Both reach SDK internals; if an upgrade moves them it
 * throws, so a server never serves every tool or lenient input silently.
 */
export function applyProfile(server: McpServer, profile: McpProfile): void {
  const tools = registeredTools(server);
  const handlers = (
    server.server as unknown as {
      _requestHandlers?: Map<string, (...args: never[]) => Promise<unknown>>;
    }
  )?._requestHandlers;
  const list = handlers?.get("tools/list");
  if (!handlers || !list) {
    throw new Error(
      "MCP SDK tools/list handler not found (SDK internals changed?)",
    );
  }
  for (const [name, tool] of Object.entries(tools)) {
    if (!inProfile(profile, name, tool.annotations)) {
      delete tools[name];
      continue;
    }
    // The SDK stamps `execution: { taskSupport: "forbidden" }` on every tool,
    // which is what an absent `execution` already means; it costs ~40 bytes
    // per tool in every `tools/list` (TRC-123).
    delete tool.execution;
    tool.inputSchema = strictInput(tool.inputSchema);
  }
  // `tools/list` is paid in every agent's context: drop what carries no
  // information for an agent (see `trimInputSchema`). The tools never change
  // after this point, so the converted list is built once per server; a
  // malformed request still goes to the SDK handler for its usual error.
  let listed: { tools: Tool[] } | undefined;
  handlers.set("tools/list", async (...args) => {
    if (listed && ListToolsRequestSchema.safeParse(args[0]).success) {
      return listed;
    }
    const result = (await list(...args)) as { tools: Tool[] };
    for (const tool of result.tools) trimInputSchema(tool.inputSchema);
    listed = result;
    return result;
  });
}

/**
 * Forgets what a served request left on a closed server, so it can be
 * pooled: the SDK keeps the last `initialize`'s client info and capabilities
 * (client-sized, and another client's) and any logging level. The fields are
 * SDK internals; if clearing them does not empty the public getters, an SDK
 * upgrade moved them and this throws rather than pool a server that leaks.
 */
export function clearClientState(server: McpServer): void {
  const inner = server.server as unknown as {
    _clientCapabilities?: unknown;
    _clientVersion?: unknown;
    _loggingLevels?: Map<unknown, unknown>;
  };
  inner._clientCapabilities = undefined;
  inner._clientVersion = undefined;
  inner._loggingLevels?.clear();
  if (
    server.server.getClientCapabilities() !== undefined ||
    server.server.getClientVersion() !== undefined
  ) {
    throw new Error(
      "MCP SDK client state not cleared (SDK internals changed?)",
    );
  }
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
 * both read it. There is no public accessor: a missing or empty registry
 * (after every tool was registered) throws.
 */
function registeredTools(server: McpServer) {
  const tools = (
    server as unknown as {
      _registeredTools?: Record<
        string,
        {
          execution?: unknown;
          annotations?: ToolAnnotations;
          inputSchema?: unknown;
        }
      >;
    }
  )._registeredTools;
  if (!tools || Object.keys(tools).length === 0) {
    throw new Error(
      "MCP SDK tool registry not found or empty (SDK internals changed?)",
    );
  }
  return tools;
}
