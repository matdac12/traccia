import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { DOC_COMMAND, generateToolDocs } from "../scripts/mcp-tools-doc.js";

const DOC = fileURLToPath(
  new URL("../../../docs/mcp-tools.md", import.meta.url),
);

it("docs/mcp-tools.md matches the tool definitions", async () => {
  const expected = await generateToolDocs();
  const actual = readFileSync(DOC, "utf8");
  if (actual !== expected) {
    throw new Error(
      `docs/mcp-tools.md is stale: the MCP tool definitions changed. Run \`${DOC_COMMAND}\` from the repo root and commit the result.`,
    );
  }
});

it("documents every tool with its arguments", async () => {
  const doc = await generateToolDocs();
  expect(doc).toContain("## save_issue");
  expect(doc).toContain("| `title` |");
});

it("documents the profiles with their real tool counts", async () => {
  const doc = await generateToolDocs();
  expect(doc).toContain("`/mcp?profile=full`");
  expect(doc).toContain("`worker` (21 tools)");
  expect(doc).toContain("`readonly` (14 tools)");
});

it("names the profiles that serve each tool", async () => {
  const doc = await generateToolDocs();
  const section = (name: string) =>
    doc.split(`## ${name}\n`)[1]?.split("\n## ")[0] ?? "";
  expect(section("get_issue")).toContain(
    "**Profiles:** full, worker, readonly",
  );
  expect(section("save_issue")).toContain("**Profiles:** full, worker\n");
  expect(section("delete_issue")).toContain("**Profiles:** full\n");
});
