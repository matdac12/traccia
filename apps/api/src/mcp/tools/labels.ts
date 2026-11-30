import {
  listIssueLabelsToolShape,
  ServiceError,
  saveIssueLabelToolShape,
} from "@traccia/shared";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Label } from "../../service/labels.js";
import type { McpContext } from "../server.js";
import {
  CREATE_OR_UPDATE,
  defineTool,
  paginate,
  READ_ONLY,
  resolveProjectRef,
} from "./helpers.js";
import { compactObject } from "./present.js";
import { mcpServices } from "./services.js";

export function registerLabelTools(server: McpServer, ctx: McpContext) {
  const { projects, labels } = mcpServices(ctx);
  /**
   * A label as the tools show it. `names` caches project names for one call:
   * a list holds global labels plus one project's, so one lookup, not one
   * per label.
   */
  const view = (l: Label, names = new Map<string, string>()) => {
    const projectName = (id: string) => {
      let name = names.get(id);
      if (name === undefined) {
        name = projects.get(id, { includeDeleted: true }).name;
        names.set(id, name);
      }
      return name;
    };
    return compactObject({
      id: l.id,
      name: l.name,
      color: l.color,
      project: l.projectId ? projectName(l.projectId) : undefined,
    });
  };

  defineTool(
    server,
    ctx,
    "list_issue_labels",
    "List global labels, plus a project's labels when project is given. There is no delete tool; labels are removed in the dashboard.",
    READ_ONLY,
    listIssueLabelsToolShape,
    (args) => {
      const rows = labels.list({
        project: args.project
          ? resolveProjectRef(projects, args.project).id
          : undefined,
      });
      const page = paginate(
        rows.map((l) => ({ id: l.id })),
        args,
      );
      const byId = new Map(rows.map((l) => [l.id, l]));
      const names = new Map<string, string>();
      return {
        ...page,
        items: page.items.map((i) => view(byId.get(i.id) as Label, names)),
      };
    },
  );

  defineTool(
    server,
    ctx,
    "save_issue_label",
    "Create a label (omit id; name required; no project = global) or update name/color (with id). Names are unique per scope, case-insensitive.",
    CREATE_OR_UPDATE,
    saveIssueLabelToolShape,
    (args) => {
      const { id, ...fields } = args;
      if (id === undefined) {
        if (!fields.name) {
          throw new ServiceError(
            "validation_error",
            "name is required to create a label",
          );
        }
        return view(
          labels.create({
            ...fields,
            name: fields.name,
            project: fields.project
              ? resolveProjectRef(projects, fields.project).id
              : null,
          }),
        );
      }
      if (fields.project !== undefined) {
        throw new ServiceError(
          "validation_error",
          "A label's project cannot change; omit project when updating.",
        );
      }
      const { project: _project, ...patch } = fields;
      return view(labels.update(id, patch));
    },
  );
}
