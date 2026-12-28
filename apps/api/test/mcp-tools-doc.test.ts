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
  expect(doc).toContain("`worker` (19 tools)");
  expect(doc).toContain("`readonly` (11 tools)");
});

it("lists the tools worker leaves out, from the real profiles", async () => {
  const doc = await generateToolDocs();
  const worker = doc.split("\n").find((l) => l.includes("profile=worker"));
  expect(worker).toContain(
    "Not served: `save_project`, `save_milestone`, `save_issue_label`, `restore`, `delete`.",
  );
});

it("names the profiles that serve each tool", async () => {
  const doc = await generateToolDocs();
  const section = (name: string) =>
    doc.split(`## ${name}\n`)[1]?.split("\n## ")[0] ?? "";
  expect(section("get_issue")).toContain(
    "**Profiles:** full, worker, readonly",
  );
  expect(section("save_issue")).toContain("**Profiles:** full, worker\n");
  expect(section("delete")).toContain("**Profiles:** full\n");
});

it("says unknown arguments are refused", async () => {
  const doc = await generateToolDocs();
  expect(doc).toContain(
    "An argument a tool does not take is refused and nothing changes",
  );
});
