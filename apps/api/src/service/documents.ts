import { Readable } from "node:stream";
import {
  type Actor,
  descriptionEditsSchema,
  ServiceError,
} from "@traccia/shared";
import { and, eq, isNull, type SQL } from "drizzle-orm";
import { z } from "zod";
import { attachments, documents, projects } from "../db/schema.js";
import { newId } from "../ids.js";
import type { Page } from "../rest/pagination.js";
import {
  type AttachmentStorage,
  AttachmentValidationError,
  generateStorageKey,
  StorageNotFoundError,
  sanitizeFilename,
  storeUpload,
} from "../storage/index.js";
import { nowIso } from "../time.js";
import {
  type DbHandle,
  definedOnly,
  flagDeleted,
  parseInput,
  type ServiceContext,
} from "./context.js";
import { resolveProject } from "./projects.js";
import { documentMatchesCondition } from "./search.js";
import { indexDocument } from "./search-index.js";
import { applyTextEdits, assertTextOrEdits } from "./text-edits.js";
import {
  createTrashService,
  type DeleteResult,
  type PurgeResult,
  type RestoreResult,
} from "./trash.js";
import {
  afterCursor,
  containsEither,
  cursorOf,
  pageLimit,
  updatedAtOrder,
} from "./updated-at-page.js";

/** Same cap as issue attachments (ADR 0014: "the 10 MiB cap"). */
export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
export const DOCUMENT_DESCRIPTION_MAX = 2000;

const descriptionSchema = z.string().max(DOCUMENT_DESCRIPTION_MAX);
const filenameSchema = z.string().trim().min(1);

/** Types whose bytes are UTF-8 text: returned inline and editable in place (ADR 0014). */
export const INLINE_TEXT_TYPES: ReadonlySet<string> = new Set([
  "text/markdown",
  "text/plain",
  "application/json",
]);

export const updateDocumentInputSchema = z.object({
  filename: filenameSchema.optional(),
  description: descriptionSchema.optional(),
  /** New UTF-8 text, replacing the bytes of a text document in place. */
  content: z.string().optional(),
  /** Partial edits to the stored text; never together with `content`. */
  contentEdits: descriptionEditsSchema.optional(),
  expectedUpdatedAt: z.string().min(1).optional(),
});
export type UpdateDocumentInput = z.input<typeof updateDocumentInputSchema>;

export const listDocumentsInputSchema = z.object({
  /**
   * Words in filename or description (FTS5: any order, last word a prefix).
   * With `includeDeleted` it is a substring match instead, since deleted
   * documents are not indexed.
   */
  query: z.string().trim().min(1).optional(),
  includeDeleted: z.boolean().optional(),
  limit: z.number().int().min(1).optional(),
  cursor: z.string().min(1).optional(),
});
export type ListDocumentsInput = z.input<typeof listDocumentsInputSchema>;

export type CreateDocumentInput = {
  filename: string;
  /** Declared type; must be on the allowlist and match the sniffed content. */
  mimeType: string;
  description?: string;
  /** The file bytes. Streams are validated while they are read. */
  content: Buffer | Readable;
};

/** A full row, including the opaque `storageKey` (for the download route). */
export type DocumentRecord = typeof documents.$inferSelect;
/** What clients see: the row without `storageKey`. */
export type Document = Omit<DocumentRecord, "storageKey">;

export function toDocument(row: DocumentRecord): Document {
  const { storageKey: _storageKey, ...rest } = row;
  return rest;
}

function findRecord(db: DbHandle, id: string): DocumentRecord {
  const row = db.select().from(documents).where(eq(documents.id, id)).get();
  // A document of a soft-deleted project is treated as deleted too.
  const project = row
    ? db.select().from(projects).where(eq(projects.id, row.projectId)).get()
    : undefined;
  if (!row || row.deletedAt !== null || project?.deletedAt) {
    throw new ServiceError("not_found", `Document "${id}" not found`);
  }
  return row;
}

/**
 * Validates and stores bytes under `key` (allowlist, sniffing, 10 MiB cap).
 * On any failure the partial object is removed and validation problems
 * become `validation_error`.
 */
async function storeBytes(
  storage: AttachmentStorage,
  key: string,
  content: Buffer | Readable,
  declaredMimeType: string,
) {
  try {
    const source =
      content instanceof Readable ? content : Readable.from([content]);
    return await storeUpload(storage, key, source, {
      declaredMimeType,
      maxBytes: DOCUMENT_MAX_BYTES,
    });
  } catch (err) {
    await storage.delete(key).catch(() => {});
    if (err instanceof AttachmentValidationError) {
      throw new ServiceError("validation_error", err.message, {
        reason: err.code,
      });
    }
    throw err;
  }
}

/**
 * Strictly later than `previous`, even within one millisecond, so a second
 * save carrying the old `expectedUpdatedAt` always conflicts.
 */
function nextUpdatedAt(previous: string): string {
  return new Date(
    Math.max(Date.parse(nowIso()), Date.parse(previous) + 1),
  ).toISOString();
}

/** Whether any document or attachment row, live or deleted, uses `key`. */
function isStorageKeyReferenced(db: DbHandle, key: string): boolean {
  const byKey = (table: typeof documents | typeof attachments) =>
    db
      .select({ id: table.id })
      .from(table)
      .where(eq(table.storageKey, key))
      .get() !== undefined;
  return byKey(documents) || byKey(attachments);
}

/**
 * Waits until a stream that opens its file lazily (`fs.ReadStream`, as
 * `LocalDiskStorage.get` returns) has a descriptor, so a file deleted after
 * `get()` checked it shows up here as `StorageNotFoundError` instead of as a
 * stream error mid-read. Other streams are returned to as they are. Settles
 * on `ready`, `error` or `close`, so a stream closed before it opened fails
 * instead of waiting forever.
 */
async function whenOpen(stream: Readable): Promise<void> {
  const closed = () =>
    new Error("Stored file stream closed before it could be read");
  if (stream.destroyed || stream.closed) throw closed();
  if (!(stream as { pending?: boolean }).pending) return;
  await new Promise<void>((resolve, reject) => {
    const settle = (finish: () => void) => {
      stream.off("ready", onReady);
      stream.off("error", onError);
      stream.off("close", onClose);
      finish();
    };
    const onReady = () => settle(resolve);
    const onError = (err: NodeJS.ErrnoException) =>
      settle(() =>
        reject(
          err.code === "ENOENT" ? new StorageNotFoundError(err.message) : err,
        ),
      );
    const onClose = () => settle(() => reject(closed()));
    stream.once("ready", onReady);
    stream.once("error", onError);
    stream.once("close", onClose);
  });
}

export function createDocumentsService(ctx: ServiceContext) {
  const trash = createTrashService(ctx);
  const requireStorage = (): AttachmentStorage => {
    if (!ctx.storage) {
      throw new ServiceError("conflict", "File storage is not configured");
    }
    return ctx.storage;
  };

  const service = {
    /**
     * Validates and stores the bytes (allowlisted MIME type, content sniffing,
     * 10 MiB cap), then records the document. Content-addressed: if the project
     * already has a document (deleted or not) with the same sha256, the new row
     * shares that stored object and the fresh upload is dropped. Rejects before
     * reading any bytes when the project is unknown.
     */
    async create(
      actor: Actor,
      projectRef: string,
      input: CreateDocumentInput,
    ): Promise<Document> {
      const description = parseInput(
        descriptionSchema,
        input.description ?? "",
      );
      const filename = sanitizeFilename(
        parseInput(filenameSchema, input.filename),
      );
      const storage = requireStorage();
      resolveProject(ctx.db, projectRef);

      const key = generateStorageKey();
      const upload = await storeBytes(
        storage,
        key,
        input.content,
        input.mimeType,
      );

      let row: DocumentRecord;
      try {
        row = ctx.write((tx) => {
          const project = resolveProject(tx, projectRef);
          const twin = tx
            .select({ storageKey: documents.storageKey })
            .from(documents)
            .where(
              and(
                eq(documents.projectId, project.id),
                eq(documents.sha256, upload.sha256),
              ),
            )
            .get();
          const now = nowIso();
          const created = tx
            .insert(documents)
            .values({
              id: newId(),
              projectId: project.id,
              filename,
              mimeType: upload.mimeType,
              sizeBytes: upload.sizeBytes,
              storageKey: twin?.storageKey ?? key,
              sha256: upload.sha256,
              description,
              createdBy: actor,
              createdAt: now,
              updatedAt: now,
            })
            .returning()
            .get();
          indexDocument(tx, created);
          return created;
        });
      } catch (err) {
        await storage.delete(key).catch(() => {});
        throw err;
      }
      if (row.storageKey !== key) await storage.delete(key).catch(() => {});
      return toDocument(row);
    },

    /** Metadata of a live document; deleted ones are `not_found`. */
    get(id: string): Document {
      return toDocument(findRecord(ctx.db, id));
    },

    /** Like `get`, but with the `storageKey` the download route needs. */
    getRecord(id: string): DocumentRecord {
      return findRecord(ctx.db, id);
    },

    /**
     * Opens a live document's stored bytes, with the record they belong to.
     * An in-place edit deletes the old object right after its commit, so a
     * reader that fetched the record just before can find its key gone: it
     * re-reads the record once and follows the new key. A file missing for
     * any other reason still throws `StorageNotFoundError`.
     */
    async openFile(id: string) {
      const storage = requireStorage();
      const open = async (record: DocumentRecord) => {
        const { stream, size } = await storage.get(record.storageKey);
        await whenOpen(stream);
        return { record, stream, size };
      };
      const record = findRecord(ctx.db, id);
      try {
        return await open(record);
      } catch (err) {
        if (!(err instanceof StorageNotFoundError)) throw err;
        const fresh = findRecord(ctx.db, id);
        if (fresh.storageKey === record.storageKey) throw err;
        return await open(fresh);
      }
    },

    /**
     * Renames and/or re-describes a document and, for text types only,
     * replaces its bytes in place (`content`; ADR 0014 addendum): the id and
     * `/files/doc/<id>` URL stay the same. The new bytes are stored before
     * the row changes; the row update and re-index are one transaction; the
     * old object is deleted only after commit, and only when no document or
     * attachment row (live or deleted) still points at it. A failed write
     * leaves the old row and file untouched. `updatedAt` always advances, so a
     * reused `expectedUpdatedAt` conflicts even within one millisecond.
     * `contentEdits` never overwrite another write: if the stored text changed
     * between the read and the commit, they are applied again to the new text.
     */
    async update(id: string, input: UpdateDocumentInput): Promise<Document> {
      const data = parseInput(updateDocumentInputSchema, input);
      assertTextOrEdits(data, "content", "contentEdits");
      const { expectedUpdatedAt, content, contentEdits, ...raw } = data;
      const patch = definedOnly({
        filename: raw.filename && sanitizeFilename(raw.filename),
        description: raw.description,
      });
      const newText = content !== undefined || contentEdits !== undefined;
      if (Object.keys(patch).length === 0 && !newText) {
        throw new ServiceError("validation_error", "No fields to update");
      }
      const checkFresh = (doc: DocumentRecord) => {
        if (expectedUpdatedAt && expectedUpdatedAt !== doc.updatedAt) {
          throw new ServiceError(
            "conflict",
            "Document was modified since it was read",
            { currentUpdatedAt: doc.updatedAt },
          );
        }
      };

      if (!newText) {
        return ctx.write((tx) => {
          const doc = findRecord(tx, id);
          checkFresh(doc);
          const row = tx
            .update(documents)
            .set({ ...patch, updatedAt: nextUpdatedAt(doc.updatedAt) })
            .where(eq(documents.id, doc.id))
            .returning()
            .get();
          indexDocument(tx, row);
          return toDocument(row);
        });
      }

      const storage = requireStorage();
      // Fail fast, before any bytes are stored.
      const current = findRecord(ctx.db, id);
      checkFresh(current);
      if (!INLINE_TEXT_TYPES.has(current.mimeType)) {
        throw new ServiceError(
          "validation_error",
          `Only text/markdown, text/plain and application/json documents can be edited in place; this one is ${current.mimeType}. Create a new document instead.`,
        );
      }
      let text = content ?? "";
      /** The stored text the edits were applied to. */
      let editedSha256: string | undefined;
      if (contentEdits) {
        const { record, stream } = await service.openFile(id);
        const bytes = Buffer.concat(await stream.toArray());
        text = applyTextEdits(bytes.toString("utf8"), contentEdits, {
          field: "contentEdits",
          text: "content",
          reread: "document with get_document",
        });
        editedSha256 = record.sha256;
      }
      const key = generateStorageKey();
      const upload = await storeBytes(
        storage,
        key,
        Buffer.from(text, "utf8"),
        current.mimeType,
      );

      let result: { row: DocumentRecord; orphan: string | null } | null;
      try {
        result = ctx.write((tx) => {
          const doc = findRecord(tx, id);
          checkFresh(doc);
          if (editedSha256 && doc.sha256 !== editedSha256) return null;
          const twin = tx
            .select({ storageKey: documents.storageKey })
            .from(documents)
            .where(
              and(
                eq(documents.projectId, doc.projectId),
                eq(documents.sha256, upload.sha256),
              ),
            )
            .get();
          const row = tx
            .update(documents)
            .set({
              ...patch,
              storageKey: twin?.storageKey ?? key,
              sha256: upload.sha256,
              sizeBytes: upload.sizeBytes,
              updatedAt: nextUpdatedAt(doc.updatedAt),
            })
            .where(eq(documents.id, doc.id))
            .returning()
            .get();
          indexDocument(tx, row);
          // Decided inside the transaction, so a concurrent create cannot
          // dedupe onto the object between this check and the delete.
          const stillUsed =
            doc.storageKey === row.storageKey ||
            isStorageKeyReferenced(tx, doc.storageKey);
          return { row, orphan: stillUsed ? null : doc.storageKey };
        });
      } catch (err) {
        await storage.delete(key).catch(() => {});
        throw err;
      }
      if (result?.row.storageKey !== key) {
        await storage.delete(key).catch(() => {});
      }
      // Another write changed the text meanwhile: edit that text instead.
      if (!result) return service.update(id, input);
      // Best-effort: a leftover object is harmless, a failed update is not.
      if (result.orphan) await storage.delete(result.orphan).catch(() => {});
      return toDocument(result.row);
    },

    /** Documents of one project, most recently updated first (keyset-paginated). */
    list(
      projectRef: string,
      input: ListDocumentsInput = {},
    ): Page<Document & { deleted?: boolean }> {
      const q = parseInput(listDocumentsInputSchema, input);
      const project = resolveProject(ctx.db, projectRef);
      const limit = pageLimit(q.limit);
      const conditions: (SQL | undefined)[] = [
        eq(documents.projectId, project.id),
        q.includeDeleted ? undefined : isNull(documents.deletedAt),
      ];
      if (q.query)
        conditions.push(
          // Deleted documents are not indexed: includeDeleted keeps the substring match.
          q.includeDeleted
            ? containsEither(documents.filename, documents.description, q.query)
            : documentMatchesCondition(q.query),
        );
      if (q.cursor) conditions.push(afterCursor(documents, q.cursor));
      const rows = ctx.db
        .select()
        .from(documents)
        .where(and(...conditions))
        .orderBy(...updatedAtOrder(documents))
        .limit(limit + 1)
        .all();
      const items = flagDeleted(
        rows.slice(0, limit).map(toDocument),
        q.includeDeleted,
      );
      const last = items[items.length - 1];
      return {
        items,
        nextCursor: rows.length > limit && last ? cursorOf(last) : null,
      };
    },

    /** Soft delete; the file stays until purge. */
    delete(actor: Actor, id: string): DeleteResult {
      return trash.softDelete(actor, "document", id);
    },

    restore(actor: Actor, id: string): RestoreResult {
      return trash.restore(actor, "document", id);
    },

    /** Permanent delete of an already deleted document; agents may (ADR 0015). */
    purge(actor: Actor, id: string): Promise<PurgeResult> {
      return trash.purge(actor, "document", id);
    },
  };
  return service;
}

export type DocumentsService = ReturnType<typeof createDocumentsService>;
