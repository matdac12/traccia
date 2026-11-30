import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mcpPaginationShape } from "@traccia/shared";
import { z } from "zod";
import type { Memory } from "../../service/memories.js";
import type { McpContext } from "../server.js";
import { CREATE_OR_UPDATE, defineTool, READ_ONLY } from "./helpers.js";
import { ack, compactObject, descriptionSnippet } from "./present.js";
import { mcpServices } from "./services.js";

const projectRef = z.string().min(1).describe("Project key, name or id.");

/**
 * Full memory for `get_memory`/`save_memory`; list views use the snippet form.
 * `project` is the project key; `projectId` stays for older clients.
 */
const presentMemory = (m: Memory, project: string) =>
  compactObject({
    id: m.id,
    project,
    projectId: m.projectId,
    title: m.title,
    body: m.body,
    tags: m.tags,
    supersededBy: m.supersededBy ?? undefined,
    createdBy: m.createdBy,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    deleted: m.deletedAt ? true : undefined,
  });

export function registerMemoryTools(server: McpServer, ctx: McpContext) {
  const { memories, projects } = mcpServices(ctx);
  const present = (m: Memory) =>
    presentMemory(m, projects.get(m.projectId).key);

  defineTool(
    server,
    ctx,
    "list_memories",
    "List a project's memories (titled markdown notes), most recently updated first. Superseded ones are hidden unless includeSuperseded. Bodies are snippets; use get_memory for the full text.",
    READ_ONLY,
    {
      project: projectRef,
      query: z
        .string()
        .optional()
        .describe("Words in title or body (any order; last word a prefix)."),
      tags: z.array(z.string()).optional().describe("All must be present."),
      includeDeleted: z.boolean().optional(),
      includeSuperseded: z.boolean().optional(),
      ...mcpPaginationShape,
    },
    ({ project, includeSuperseded, ...q }) => {
      const page = memories.list(project, {
        ...q,
        includeSuperseded: includeSuperseded ?? false,
      });
      const key = projects.get(project).key;
      return {
        items: page.items.map((m) => ({
          ...presentMemory(m, key),
          body: undefined,
          bodySnippet: descriptionSnippet(m.body),
        })),
        nextCursor: page.nextCursor,
      };
    },
  );

  defineTool(
    server,
    ctx,
    "get_memory",
    "Get a memory with its full markdown body.",
    READ_ONLY,
    { id: z.string().min(1).describe("Memory id.") },
    ({ id }) => present(memories.get(id)),
  );

  defineTool(
    server,
    ctx,
    "save_memory",
    "Create (no id; needs project + title) or update (with id; only given fields change) a memory: a short markdown note plus tags. Body max 64 KiB, up to 20 tags. expectedUpdatedAt fails on concurrent edits.",
    CREATE_OR_UPDATE,
    {
      id: z.string().optional(),
      project: projectRef.optional(),
      title: z.string().optional(),
      body: z
        .string()
        .optional()
        .describe("Markdown; replaces the whole text."),
      tags: z.array(z.string()).optional().describe("Replaces the whole set."),
      supersededBy: z
        .string()
        .nullable()
        .optional()
        .describe(
          "Id of the newer memory (same project) replacing this one; null clears.",
        ),
      expectedUpdatedAt: z.string().optional(),
    },
    (args) => ack(memories.save(ctx.actor, args)),
  );
}
