import { z } from "zod";

/** The usual wrong names for a field, and the field each one means. */
const FIELD_HINTS: Record<string, string> = {
  parent: "parentId",
  state: "status",
  issue: "issueId",
};

/**
 * A tool's input object, made strict: an unknown key fails the call (the
 * SDK's default strips it, so a typo like `parent` for `parentId` answered
 * OK and changed nothing). The message hints the usual mix-ups the tool can
 * take, otherwise lists its fields. A tool without input stays as is; a
 * schema whose shape cannot be read throws, so strictness never switches
 * off silently.
 */
export function strictInput(schema: unknown): unknown {
  const shape = (schema as { _zod?: { def?: { shape?: z.ZodRawShape } } })?._zod
    ?.def?.shape;
  if (schema === undefined) return schema;
  if (!shape) {
    throw new Error(
      "MCP tool input schema has no readable shape (SDK internals changed?)",
    );
  }
  return strictObject(shape);
}

/**
 * `z.strictObject` with the same refusal as a tool's top level, for nested
 * argument objects. `refusals` replaces the message for a given unknown key
 * (e.g. a field that only applies elsewhere).
 */
export function strictObject<S extends z.ZodRawShape>(
  shape: S,
  refusals: Record<string, string> = {},
) {
  const fields = Object.keys(shape);
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined;
      const special = issue.keys.find((key) => Object.hasOwn(refusals, key));
      return special
        ? refusals[special]
        : unknownFieldsMessage(issue.keys, fields);
    },
  });
}

/** Partial text edits (`descriptionEdits`, `contentEdits`, `bodyEdits`). */
export const textEdits = z
  .array(strictObject({ oldText: z.string().min(1), newText: z.string() }))
  .min(1)
  .max(20)
  .optional();

/**
 * Trims a tool's JSON Schema in place for `tools/list`: the top-level
 * `$schema` (the same URL on every tool) and `additionalProperties` (strict
 * input refuses unknown keys with a better message), and zod's
 * `±Number.MAX_SAFE_INTEGER` bounds on every integer, which say nothing.
 */
export function trimInputSchema(schema: Record<string, unknown>): void {
  delete schema.$schema;
  delete schema.additionalProperties;
  dropSafeIntBounds(schema);
}

function dropSafeIntBounds(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) dropSafeIntBounds(item);
    return;
  }
  if (!node || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  if (obj.minimum === Number.MIN_SAFE_INTEGER) delete obj.minimum;
  if (obj.maximum === Number.MAX_SAFE_INTEGER) delete obj.maximum;
  for (const value of Object.values(obj)) dropSafeIntBounds(value);
}

function unknownFieldsMessage(keys: string[], fields: string[]): string {
  const hint = (key: string) => {
    const meant = FIELD_HINTS[key];
    return meant && fields.includes(meant) ? meant : undefined;
  };
  const named = keys.map((key) => {
    const meant = hint(key);
    return meant ? `'${key}' (use '${meant}')` : `'${key}'`;
  });
  const known = keys.every(hint)
    ? ""
    : ` Fields: ${fields.join(", ") || "none"}.`;
  return `Unknown field${keys.length > 1 ? "s" : ""} ${named.join(", ")}; nothing was changed.${known}`;
}
