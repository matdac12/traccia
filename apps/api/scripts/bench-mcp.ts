/**
 * MCP micro-benchmark: server-side time of a few hot calls, measured through
 * the real `/mcp` route (auth, transport, tools) over an in-memory database.
 *
 *   pnpm --filter api bench:mcp            # timings
 *   pnpm --filter api bench:mcp --dump f   # also write normalized replies to f
 *
 * The dump replaces ids, timestamps and cursors with placeholders, so two
 * runs (before and after a change) can be diffed for byte-identical output.
 * Not part of `pnpm check`: it is slow and its numbers are machine-specific.
 */
import { writeFileSync } from "node:fs";
import { attachments } from "../src/db/schema.js";
import { newId } from "../src/ids.js";
import { createServices } from "../src/service/index.js";
import { createToken } from "../src/service/tokens.js";
import { createTestApp } from "../test/helpers/test-app.js";

const WARMUP = 20;
const RUNS = Number(process.env.BENCH_RUNS ?? 200);

// No rate limit: the bench sends thousands of calls a minute.
const t = createTestApp({
  RATE_LIMIT_PER_MIN: "100000000",
  RATE_LIMIT_YOU_PER_MIN: "100000000",
});
const services = createServices({
  db: t.db,
  defaultIssueKey: t.config.defaultIssueKey,
});
const tokens = {
  agent: createToken(t.db, { name: "agent", actor: "agent" }).token,
  you: createToken(t.db, { name: "you", actor: "you" }).token,
};

let rpcId = 0;
async function rpc(
  method: string,
  params: unknown,
  opts: { actor?: "agent" | "you"; profile?: string } = {},
): Promise<string> {
  const res = await t.app.request(
    `/mcp${opts.profile ? `?profile=${opts.profile}` : ""}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${tokens[opts.actor ?? "agent"]}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    },
  );
  const text = await res.text();
  if (res.status !== 200) throw new Error(`${method}: ${res.status} ${text}`);
  return text;
}
const tool = (
  name: string,
  args: Record<string, unknown>,
  opts?: Parameters<typeof rpc>[2],
) => rpc("tools/call", { name, arguments: args }, opts);
/** A fixture call that must succeed. */
const must = async (...args: Parameters<typeof tool>) => {
  const text = await tool(...args);
  if (text.includes('"isError":true')) throw new Error(`${args[0]}: ${text}`);
  return text;
};

// Fixture: 20 labelled, chained issues (one with children), one issue with
// 172 comments (replies, attachments, a deleted thread) and one to comment on.
services.projects.create("you", { name: "Bench", key: "BEN" });
services.labels.create({ name: "backend" });
services.labels.create({ name: "ui", project: "BEN" });
services.milestones.create("you", "BEN", { name: "M1" });
for (let i = 1; i <= 20; i++) {
  await must("save_issue", {
    project: "BEN",
    title: `Issue ${i}`,
    description: `Body of issue ${i}\n\n${"lorem ipsum ".repeat(40)}`,
    priority: i % 5,
    labels: i % 2 ? ["backend"] : ["backend", "ui"],
    ...(i % 3 ? {} : { milestone: "M1" }),
    ...(i > 1 ? { blockedBy: [`BEN-${i - 1}`] } : {}),
    ...(i % 7 === 0 ? { related: ["BEN-1"] } : {}),
  });
}
for (let i = 1; i <= 5; i++) {
  await must("save_issue", {
    project: "BEN",
    title: `Child ${i}`,
    parentId: "BEN-1",
  });
}
const busy = services.issues.create("agent", {
  project: "BEN",
  title: "Busy issue",
  description: "Many comments.",
});
const tops: string[] = [];
for (let i = 0; i < 172; i++) {
  const replyTo = i % 4 === 3 ? tops[tops.length - 1] : undefined;
  const c = services.comments.create(i % 2 ? "you" : "agent", busy.identifier, {
    body: `Comment ${i}: ${"words ".repeat(30)}`,
    parentId: replyTo,
  });
  if (!replyTo) tops.push(c.id);
  if (i % 10 === 0) {
    t.db
      .insert(attachments)
      .values({
        id: newId(),
        issueId: busy.id,
        commentId: c.id,
        filename: `shot-${i}.png`,
        mimeType: "image/png",
        sizeBytes: 1234,
        sha256: "0".repeat(64),
        storageKey: `k${i}`,
        actor: "agent",
        createdAt: c.createdAt,
      })
      .run();
  }
}
await must("delete", { type: "comment", id: tops[5] }, { actor: "you" });
const target = services.issues.create("agent", {
  project: "BEN",
  title: "Comment target",
});

const ids20 = Array.from({ length: 20 }, (_, i) => `BEN-${i + 1}`);
const cases: Array<[string, () => Promise<unknown>]> = [
  [
    "save_comment",
    () => tool("save_comment", { issueId: target.identifier, body: "hi" }),
  ],
  ["tools/list", () => rpc("tools/list", {})],
  ["get_issue(ids x20)", () => tool("get_issue", { ids: ids20 })],
  ["get_issue(172 comments)", () => tool("get_issue", { id: busy.identifier })],
];

function stats(ms: number[]) {
  const s = [...ms].sort((a, b) => a - b);
  const at = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return { median: at(0.5), p95: at(0.95), mean };
}

const fmt = (n: number | undefined) => (n ?? 0).toFixed(2).padStart(7);
console.log(`runs: ${RUNS} (after ${WARMUP} warmup)`);
console.log(`${"call".padEnd(26)} median     p95    mean  (ms)`);
for (const [name, fn] of cases) {
  for (let i = 0; i < WARMUP; i++) await fn();
  const ms: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const start = performance.now();
    await fn();
    ms.push(performance.now() - start);
  }
  const { median, p95, mean } = stats(ms);
  console.log(`${name.padEnd(26)}${fmt(median)} ${fmt(p95)} ${fmt(mean)}`);
}

const dumpAt = process.argv.indexOf("--dump");
if (dumpAt > 0) {
  const out: string[] = [];
  const add = async (label: string, p: Promise<string>) =>
    out.push(`## ${label}\n${await p}`);
  for (const actor of ["agent", "you"] as const) {
    for (const profile of ["full", "worker", "readonly"]) {
      const opts = { actor, profile };
      await add(
        `initialize ${actor} ${profile}`,
        rpc(
          "initialize",
          {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "bench", version: "0" },
          },
          opts,
        ),
      );
      await add(`tools/list ${actor} ${profile}`, rpc("tools/list", {}, opts));
    }
  }
  const busyId = busy.identifier;
  await add("get_issue busy", tool("get_issue", { id: busyId }));
  await add(
    "get_issue busy 50",
    tool("get_issue", { id: busyId, commentsLimit: 50 }),
  );
  const first = JSON.parse(
    (await tool("get_issue", { id: busyId, commentsLimit: 7 })).replace(
      /^[^{]*/,
      "",
    ),
  );
  const cursor = JSON.parse(first.result.content[0].text).commentsNextCursor;
  await add(
    "get_issue busy page 2",
    tool("get_issue", { id: busyId, commentsLimit: 7, commentsCursor: cursor }),
  );
  await add(
    "get_issue bad cursor",
    tool("get_issue", { id: busyId, commentsCursor: "nope" }),
  );
  await add(
    "get_issue all includes",
    tool("get_issue", {
      id: "BEN-2",
      include: ["comments", "attachments", "activity", "children", "relations"],
    }),
  );
  await add(
    "get_issue ids mixed",
    tool("get_issue", {
      ids: [
        "ben-3",
        "BEN-3",
        busy.id,
        busy.id.toLowerCase(),
        "NOPE-1",
        "BEN-1",
      ],
      include: ["comments", "attachments", "children", "relations", "activity"],
    }),
  );
  await add("get_issue ids x20", tool("get_issue", { ids: ids20 }));
  await add("get_issue missing", tool("get_issue", { id: "BEN-999" }));
  await add(
    "save_issue create",
    tool("save_issue", {
      project: "BEN",
      title: "New",
      labels: ["backend"],
      comment: "made",
    }),
  );
  await add(
    "save_issue update",
    tool("save_issue", { id: "BEN-4", status: "Todo", addLabels: ["ui"] }),
  );
  await add(
    "batch_create_issues",
    tool("batch_create_issues", {
      items: [
        { project: "BEN", ref: "a", title: "A", labels: ["ui"], comment: "c" },
        { project: "BEN", ref: "b", title: "B", blockedBy: ["a"] },
      ],
    }),
  );
  await add("list_issue_labels", tool("list_issue_labels", {}));
  await add(
    "list_issue_labels BEN",
    tool("list_issue_labels", { project: "BEN" }),
  );
  await add(
    "save_comment",
    tool("save_comment", { issueId: busyId, body: "x" }),
  );
  await add("list_issues", tool("list_issues", { project: "BEN", limit: 30 }));
  // Each id becomes its order of first appearance, so a reordering shows.
  const seen = new Map<string, number>();
  const normalized = out
    .join("\n\n")
    .replace(/[0-9A-HJKMNP-TV-Z]{26}|[0-9a-hjkmnp-tv-z]{26}/g, (id) => {
      const key = id.toUpperCase();
      if (!seen.has(key)) seen.set(key, seen.size);
      return `<id${seen.get(key)}${id === key ? "" : "l"}>`;
    })
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<ts>")
    .replace(/(Cursor\\?":\\?")[^"\\]+/g, "$1<cursor>");
  writeFileSync(process.argv[dumpAt + 1] as string, normalized);
  console.log(`dump: ${process.argv[dumpAt + 1]}`);
}
