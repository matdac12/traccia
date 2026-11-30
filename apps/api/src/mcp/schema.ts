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
 * take, otherwise lists its fields. Returns `schema` unchanged when it has
 * no shape to check against.
 */
export function strictInput(schema: unknown): unknown {
  const shape = (schema as { _zod?: { def?: { shape?: z.ZodRawShape } } })?._zod
    ?.def?.shape;
  if (!shape) return schema;
  const fields = Object.keys(shape);
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? unknownFieldsMessage(issue.keys, fields)
        : undefined,
  });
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
