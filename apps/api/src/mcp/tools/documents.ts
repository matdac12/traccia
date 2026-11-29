import type { Readable } from "node:stream";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { mcpPaginationShape } from "@traccia/shared";
import { z } from "zod";
import {
  DOCUMENT_MAX_BYTES,
  type Document,
  INLINE_TEXT_TYPES,
  toDocument,
} from "../../service/documents.js";
import { ValidationError } from "../../service/errors.js";
import { createServices } from "../../service/index.js";
import { StorageNotFoundError } from "../../storage/index.js";
import { toolResult } from "../errors.js";
import type { McpContext } from "../server.js";
import {
  type AttachmentToolDeps,
  decodeBase64Upload,
  IMAGE_TYPES,
  inferMimeType,
  MAX_INLINE_IMAGE_BYTES,
  markdownFor,
  readAll,
} from "./attachments.js";
import {
  CREATE_OR_UPDATE,
  DESTRUCTIVE,
  defineTool,
  explainPurgeDenied,
  IDEMPOTENT_WRITE,
  READ_ONLY,
} from "./helpers.js";
import { compactObject } from "./present.js";
import { runLogged } from "./run.js";

const projectRef = z.string().min(1).describe("Project key, name or id.");

/** Default `limit` of `get_document` text chunks, in characters. */
export const DOCUMENT_CHUNK_CHARS = 24_000;

/**
 * One chunk of `full` starting at `offset` (UTF-16 code units, like
 * `String.length`). A chunk never ends between the halves of a surrogate
 * pair, so following `nextOffset` never splits an emoji: the chunk ends one
 * unit early, or one unit late when the pair is all it holds; an `offset`
 * inside a pair starts at the pair. Paging fields appear only when they
 * carry information: `totalChars` when the read is partial, plus `truncated`
 * and `nextOffset` while text remains.
 */
export function textChunk(full: string, from: number, limit: number) {
  const isHigh = (i: number) => {
    const c = full.charCodeAt(i);
    return c >= 0xd800 && c <= 0xdbff;
  };
  const isLow = (i: number) => {
    const c = full.charCodeAt(i);
    return c >= 0xdc00 && c <= 0xdfff;
  };
  const offset = from > 0 && isLow(from) && isHigh(from - 1) ? from - 1 : from;
  let end = Math.min(offset + limit, full.length);
  if (end > offset && end < full.length && isHigh(end - 1))
    end += end - offset > 1 ? -1 : 1;
  const content = full.slice(offset, end);
  const read = Math.min(offset, full.length) + content.length;
  if (read < full.length) {
    return {
      content,
      truncated: true,
      totalChars: full.length,
      nextOffset: read,
    };
  }
  return offset > 0 ? { content, totalChars: full.length } : { content };
}

const DELETE_NOTE =
  "Soft-delete a document (restorable via restore). purge=true permanently removes an already-deleted document and its file; agents may purge documents.";

export function registerDocumentTools(
  server: McpServer,
  ctx: McpContext,
  deps: AttachmentToolDeps,
) {
  const { config } = ctx.container;
  const { documents, projects, trash } = createServices({
    db: ctx.container.db,
    defaultIssueKey: config.defaultIssueKey,
    allowAgentPurge: config.allowAgentPurge,
    storage: deps.storage,
  });
  const urlFor = (id: string) =>
    `${config.baseUrl.replace(/\/+$/, "")}/files/doc/${id}`;
  /** `project` is the project key; `projectId` stays for older clients. */
  const present = (d: Document, project = projects.get(d.projectId).key) =>
    compactObject({
      id: d.id,
      project,
      projectId: d.projectId,
      filename: d.filename,
      mimeType: d.mimeType,
      sizeBytes: d.sizeBytes,
      description: d.description,
      url: urlFor(d.id),
      createdBy: d.createdBy,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      deleted: d.deletedAt ? true : undefined,
    });

  defineTool(
    server,
    ctx,
    "list_documents",
    "List a project's documents (files), most recently updated first. Metadata only; use get_document for content.",
    READ_ONLY,
    {
      project: projectRef,
      query: z
        .string()
        .optional()
        .describe("Words in filename or description (any order)."),
      includeDeleted: z.boolean().optional(),
      ...mcpPaginationShape,
    },
    ({ project, ...q }) => {
      const page = documents.list(project, q);
      const key = projects.get(project).key;
      return {
        items: page.items.map((d) => present(d, key)),
        nextCursor: page.nextCursor,
      };
    },
  );

  /** The current bytes and the record they belong to (it may be newer than the caller's). */
  const readFile = async (id: string) => {
    try {
      const { record, stream } = await documents.openFile(id);
      return { record, bytes: await readAll(stream) };
    } catch (err) {
      if (!(err instanceof StorageNotFoundError)) throw err;
      throw new ValidationError("Document file is missing from storage");
    }
  };

  // Registered directly (not via defineTool): an image adds a second content block.
  server.registerTool(
    "get_document",
    {
      annotations: READ_ONLY,
      description:
        "Get a document's metadata. Text types also return content, chunked by offset/limit (truncated + nextOffset while more remains); images under 2 MB an image block; other types only the url (fetched with the API token).",
      inputSchema: {
        id: z.string().min(1).describe("Document id."),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Character offset for text content (default 0)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100_000)
          .optional()
          .describe(
            "Max characters of text content to return (default 24000).",
          ),
        includeContent: z
          .boolean()
          .optional()
          .describe("Return text/image content inline (default true)."),
      },
    },
    ({ id, offset = 0, limit = DOCUMENT_CHUNK_CHARS, includeContent }) =>
      runLogged(ctx, "get_document", async () => {
        const record = documents.getRecord(id);
        const isText = INLINE_TEXT_TYPES.has(record.mimeType);
        const isImage =
          IMAGE_TYPES.has(record.mimeType) &&
          record.sizeBytes <= MAX_INLINE_IMAGE_BYTES;
        if (includeContent === false || !(isText || isImage)) {
          return toolResult(present(toDocument(record)));
        }
        const file = await readFile(id);
        const meta = present(toDocument(file.record));
        if (isText) {
          const full = file.bytes.toString("utf8");
          return toolResult({ ...meta, ...textChunk(full, offset, limit) });
        }
        const result = toolResult(meta);
        result.content.push({
          type: "image",
          data: file.bytes.toString("base64"),
          mimeType: record.mimeType,
        });
        return result;
      }),
  );

  defineTool(
    server,
    ctx,
    "create_document",
    "Add a file to a project's Files. Give exactly one of content (text), contentBase64 (max ~5 MB decoded) or sourceUrl (public HTTPS, downloaded by the server). Types: text/markdown, text/plain, application/json, PDF, PNG, JPEG, WebP, GIF. Returns a markdown snippet to paste into an issue.",
    CREATE_OR_UPDATE,
    {
      project: projectRef,
      filename: z.string().min(1),
      description: z.string().optional().describe("Max 2000 chars."),
      mimeType: z.string().optional().describe("Inferred if omitted."),
      content: z.string().optional().describe("UTF-8 text of the file."),
      contentBase64: z.string().optional(),
      sourceUrl: z.string().optional(),
    },
    async (input) => {
      const given = [input.content, input.contentBase64, input.sourceUrl];
      if (given.filter((v) => v !== undefined).length !== 1) {
        throw new ValidationError(
          "Provide exactly one of content, contentBase64 or sourceUrl",
        );
      }
      let bytes: Buffer | Readable;
      let declared = input.mimeType;
      if (input.sourceUrl !== undefined) {
        const fetched = await deps.fetchSource(input.sourceUrl, {
          maxBytes: DOCUMENT_MAX_BYTES,
        });
        bytes = fetched.stream;
        declared ??= fetched.contentType;
      } else {
        const buf =
          input.content !== undefined
            ? Buffer.from(input.content, "utf8")
            : decodeBase64Upload(
                input.contentBase64!,
                config.maxMcpUploadBytes,
              );
        bytes = buf;
        declared ??= inferMimeType(buf.subarray(0, 512), input.filename);
      }
      const doc = await documents.create(ctx.actor, input.project, {
        filename: input.filename,
        mimeType: declared as string,
        description: input.description,
        content: bytes,
      });
      const url = urlFor(doc.id);
      return {
        ...present(doc),
        markdown: markdownFor(doc.mimeType, doc.filename, url),
      };
    },
  );

  defineTool(
    server,
    ctx,
    "update_document",
    "Rename, re-describe and/or replace a text document's content in place (id and url stay the same; binary files never change). expectedUpdatedAt fails on concurrent edits.",
    IDEMPOTENT_WRITE,
    {
      id: z.string().min(1).describe("Document id."),
      filename: z.string().optional(),
      description: z.string().optional().describe("Max 2000 chars."),
      content: z
        .string()
        .optional()
        .describe(
          "Replace UTF-8 text content in place (text/markdown, text/plain, application/json only). Keeps id and URL stable.",
        ),
      expectedUpdatedAt: z.string().optional(),
    },
    async ({ id, ...patch }) => present(await documents.update(id, patch)),
  );

  defineTool(
    server,
    ctx,
    "delete_document",
    DELETE_NOTE,
    DESTRUCTIVE,
    {
      id: z.string().min(1).describe("Document id."),
      purge: z.boolean().optional(),
    },
    async ({ id, purge }) => {
      try {
        return {
          ...(await trash.delete(ctx.actor, "document", id, { purge })),
        };
      } catch (err) {
        if (purge) explainPurgeDenied(err);
        throw err;
      }
    },
  );
}
