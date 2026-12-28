import { type DescriptionEdit, ServiceError } from "@traccia/shared";

/** What the edits apply to, for the error texts. */
export type EditTarget = {
  /** The input field that carries the edits, e.g. `descriptionEdits`. */
  field: string;
  /** The text being edited, e.g. `description`. */
  text: string;
  /** What to read again and with which tool, e.g. `issue with get_issue`. */
  reread: string;
};

/**
 * Applies `edits` in order to `text`. Each `oldText` must occur exactly once
 * in the text as it stands after the earlier edits; otherwise a
 * `validation_error` names the edit and its match count.
 */
export function applyTextEdits(
  text: string,
  edits: readonly DescriptionEdit[],
  target: EditTarget,
): string {
  return edits.reduce((current, { oldText, newText }, index) => {
    if (!oldText) {
      throw new ServiceError(
        "validation_error",
        `${target.field}[${index}]: oldText must not be empty. Nothing was saved.`,
        { index },
      );
    }
    const at = current.indexOf(oldText);
    // Overlapping occurrences count too: "aa" in "aaa" is ambiguous.
    let matches = 0;
    for (let i = at; i >= 0; i = current.indexOf(oldText, i + 1)) matches++;
    if (matches !== 1) {
      throw new ServiceError(
        "validation_error",
        `${target.field}[${index}]: oldText has ${matches} matches in the ${target.text}; it must match exactly once (${
          matches
            ? "add surrounding text to make it unique"
            : `re-read the ${target.reread}: the text may have changed, or an earlier edit replaced it`
        }). Nothing was saved.`,
        { index, matches },
      );
    }
    return current.slice(0, at) + newText + current.slice(at + oldText.length);
  }, text);
}

/** Refuses the full text (`text`) together with edits to it (`edits`). */
export function assertTextOrEdits(
  input: Record<string, unknown>,
  text: string,
  edits: string,
): void {
  if (input[text] !== undefined && input[edits] !== undefined) {
    throw new ServiceError(
      "validation_error",
      `Pass either '${text}' (replaces the whole text) or '${edits}' (edits part of it), not both.`,
    );
  }
}
