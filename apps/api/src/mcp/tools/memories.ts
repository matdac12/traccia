import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mcpPaginationShape, ServiceError } from "@traccia/shared";
import { z } from "zod";
import type { Memory } from "../../service/memories.js";
import { textEdits } from "../schema.js";
import type { McpContext } from "../server.js";
import { CREATE_OR_UPDATE, defineTool, READ_ONLY } from "./helpers.js";
import { MAX_BATCH_GET } from "./issues.js";
import { ack, compactObject, descriptionSnippet } from "./present.js";
import { mcpServices } from "./services.js";

const projectRef = z.string().min(1).describe("Project key, name or id.");

/**
 * Full memory for `get_memory`; list views use the snippet form. `project`
 * is the project key.
 */
const presentMemory = (m: Memory, project: string) =>
  compactObject({
    id: m.id,
    project,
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
        items: page.items.map((m) => {
          const { body: _full, ...item } = presentMemory(m, key);
          return compactObject({
            ...item,
            bodySnippet: descriptionSnippet(m.body),
          });
        }),
        nextCursor: page.nextCursor,
      };
    },
  );

  defineTool(
    server,
    ctx,
    "get_memory",
    `Get a memory (id) with its full markdown body, or up to ${MAX_BATCH_GET} (ids) as { items, notFound }.`,
    READ_ONLY,
    {
      id: z.string().min(1).optional().describe("Memory id."),
      ids: z
        .array(z.string().min(1))
        .min(1)
        .max(MAX_BATCH_GET)
        .optional()
        .describe("Several ids; unknown or deleted ones go to notFound."),
    },
    ({ id, ids }) => {
      if ((id === undefined) === (ids === undefined)) {
        throw new ServiceError(
          "validation_error",
          `Pass exactly one of 'id' or 'ids': id reads one memory, ids up to ${MAX_BATCH_GET}.`,
        );
      }
      if (id !== undefined) {
        // Not found either way: the original id's error.
        return present(findAnyCase(id) ?? memories.get(id));
      }
      return readMemories(ids ?? []);
    },
  );

  /** The memory, or undefined if `ref` names no live memory. */
  function find(ref: string): Memory | undefined {
    try {
      return memories.get(ref);
    } catch (err) {
      if (err instanceof ServiceError && err.code === "not_found") {
        return undefined;
      }
      throw err;
    }
  }

  /** Ids are upper-case ULIDs: a lower-case one is retried upper-cased. */
  function findAnyCase(ref: string): Memory | undefined {
    const upper = ref.toUpperCase();
    return find(ref) ?? (upper === ref ? undefined : find(upper));
  }

  /** The `ids` form: found memories in first-seen order, each once. */
  function readMemories(ids: string[]) {
    const seen = new Set<string>();
    const items: Record<string, unknown>[] = [];
    const notFound: string[] = [];
    for (const ref of ids) {
      const key = ref.toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const memory = findAnyCase(ref);
      if (memory) items.push(present(memory));
      else notFound.push(ref);
    }
    return { items, ...compactObject({ notFound }) };
  }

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
      bodyEdits: textEdits.describe(
        "Update only, not with body: like save_issue descriptionEdits.",
      ),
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
