import {
  deleteProjectToolShape,
  PURGE_NOTE,
  getProjectToolShape,
  listProjectsToolShape,
  ServiceError,
  saveProjectToolShape,
} from "@traccia/shared";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Project } from "../../service/projects.js";
import type { McpContext } from "../server.js";
import {
  CREATE_OR_UPDATE,
  DESTRUCTIVE,
  defineTool,
  explainPurgeDenied,
  paginate,
  READ_ONLY,
  resolveProjectRef,
} from "./helpers.js";
import { milestoneView } from "./milestones.js";
import { compactObject } from "./present.js";
import { mcpServices } from "./services.js";

/** Memories and documents per get_project section: the briefing stays compact. */
const BRIEFING_LIMIT = 50;

const projectView = (
  p: Project,
  issueCounts: Record<string, number> | undefined,
) =>
  compactObject({
    id: p.id,
    key: p.key,
    name: p.name,
    status: p.status,
    issueCounts,
    deleted: p.deletedAt ? true : undefined,
  });

export function registerProjectTools(server: McpServer, ctx: McpContext) {
  const { projects, milestones, memories, documents, trash, stats } =
    mcpServices(ctx);

  defineTool(
    server,
    ctx,
    "list_projects",
    "List projects with issue counts per status.",
    READ_ONLY,
    listProjectsToolShape,
    (args) => {
      const query = args.query?.toLowerCase();
      const all = projects
        .list({ status: args.status, includeDeleted: args.includeDeleted })
        .filter(
          (p) =>
            !query ||
            p.name.toLowerCase().includes(query) ||
            p.key.toLowerCase().includes(query),
        );
      const page = paginate(
        all.map((p) => ({ id: p.id })),
        args,
      );
      const byId = new Map(all.map((p) => [p.id, p]));
      const counts = stats.issueCountsByProject(page.items.map((i) => i.id));
      return {
        ...page,
        items: page.items.map((i) =>
          projectView(byId.get(i.id) as Project, counts.get(i.id)),
        ),
      };
    },
  );

  defineTool(
    server,
    ctx,
    "get_project",
    "Project briefing in one call: description, milestones (with progress), and index entries of the 50 most recently updated active memories and documents. Call it first.",
    READ_ONLY,
    getProjectToolShape,
    (args) => {
      const p = resolveProjectRef(projects, args.project);
      const view = projectView(p, stats.issueCountsByProject([p.id]).get(p.id));
      const include = new Set(
        args.include ??
          (args.includeMilestones === false
            ? ["memories", "documents"]
            : ["milestones", "memories", "documents"]),
      );
      return compactObject({
        ...view,
        description: p.description,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        milestones: include.has("milestones")
          ? milestoneView(
              stats,
              milestones.list(p.id),
              { [p.id]: p },
              { withDescription: true },
            )
          : undefined,
        // Active = live and not superseded by a live memory (the list's own rule).
        memories: include.has("memories")
          ? memories
              .list(p.id, { includeSuperseded: false, limit: BRIEFING_LIMIT })
              .items.map((m) =>
                compactObject({
                  id: m.id,
                  title: m.title,
                  tags: m.tags,
                  updatedAt: m.updatedAt,
                }),
              )
          : undefined,
        documents: include.has("documents")
          ? documents.list(p.id, { limit: BRIEFING_LIMIT }).items.map((d) =>
              compactObject({
                id: d.id,
                filename: d.filename,
                mimeType: d.mimeType,
                sizeBytes: d.sizeBytes,
                description: d.description,
                updatedAt: d.updatedAt,
              }),
            )
          : undefined,
      });
    },
  );

  defineTool(
    server,
    ctx,
    "save_project",
    "Create a project (omit id; name required) or update one (with id).",
    CREATE_OR_UPDATE,
    saveProjectToolShape,
    (args) => {
      const { id, ...fields } = args;
      let saved: Project;
      if (id === undefined) {
        if (!fields.name) {
          throw new ServiceError(
            "validation_error",
            "name is required to create a project",
          );
        }
        const live = projects.list();
        const existing =
          fields.key === undefined
            ? undefined
            : live.find((p) => p.key === fields.key);
        if (existing) {
          // The key works as a reference only if it resolves to this project
          // alone (an id or a project name equal to it would win first).
          const keyIsUnique =
            live.filter(
              (p) =>
                p.key === existing.key ||
                p.id === existing.key ||
                p.name === existing.key,
            ).length === 1;
          const ref = keyIsUnique ? existing.key : existing.id;
          throw new ServiceError(
            "conflict",
            `Project with key '${existing.key}' already exists ('${existing.name}'). Pass id: '${ref}' to update it.`,
          );
        }
        saved = projects.create(ctx.actor, { ...fields, name: fields.name });
      } else {
        const current = resolveProjectRef(projects, id);
        if (fields.key !== undefined && fields.key !== current.key) {
          throw new ServiceError(
            "conflict",
            `Project key cannot be changed after creation (current key: ${current.key}).`,
          );
        }
        const { key: _key, ...patch } = fields;
        saved = projects.update(current.id, patch);
      }
      return {
        ...projectView(saved, undefined),
        description: saved.description,
      };
    },
  );

  defineTool(
    server,
    ctx,
    "delete_project",
    `Soft-delete a project (hides its milestones and issues; restorable via restore). ${PURGE_NOTE}`,
    DESTRUCTIVE,
    deleteProjectToolShape,
    async (args) => {
      const p = resolveProjectRef(projects, args.project, {
        includeDeleted: args.purge,
      });
      try {
        return {
          ...(await trash.delete(ctx.actor, "project", p.id, {
            purge: args.purge,
          })),
        };
      } catch (err) {
        if (args.purge) explainPurgeDenied(err);
        throw err;
      }
    },
  );
}
