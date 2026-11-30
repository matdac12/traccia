import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createServices } from "../src/service/index.js";
import { createToken } from "../src/service/tokens.js";
import { createTestApp } from "./helpers/test-app.js";

// API responses are gzip-compressed for clients that accept it (TRC-212):
// tools/list and other JSON bodies shrink several times on the wire.

function setup() {
  const t = createTestApp();
  const { token } = createToken(t.db, { name: "agent", actor: "agent" });
  const mcp = (body: unknown, headers: Record<string, string> = {}) =>
    t.app.request("/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  return { t, token, mcp };
}

const TOOLS_LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };

describe("HTTP compression", () => {
  it("gzips an MCP tools/list response when the client accepts gzip", async () => {
    const { mcp } = setup();
    const plain = await (await mcp(TOOLS_LIST)).text();
    const res = await mcp(TOOLS_LIST, { "Accept-Encoding": "gzip" });
    expect(res.headers.get("Content-Encoding")).toBe("gzip");
    const zipped = Buffer.from(await res.arrayBuffer());
    expect(gunzipSync(zipped).toString()).toBe(plain);
    expect(zipped.length).toBeLessThan(Buffer.byteLength(plain) / 3);
  });

  it("sends plain bodies to clients that do not ask for compression", async () => {
    const { mcp } = setup();
    const res = await mcp(TOOLS_LIST);
    expect(res.headers.get("Content-Encoding")).toBeNull();
    expect(JSON.parse(await res.text()).result.tools.length).toBeGreaterThan(0);
  });

  it("gzips REST JSON too", async () => {
    const { t, token } = setup();
    const services = createServices({
      db: t.db,
      defaultIssueKey: t.config.defaultIssueKey,
      allowAgentPurge: t.config.allowAgentPurge,
    });
    for (let i = 0; i < 30; i++) {
      services.projects.create("you", { name: `Project ${i}` });
    }
    const res = await t.app.request("/v1/projects", {
      headers: { Authorization: `Bearer ${token}`, "Accept-Encoding": "gzip" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Encoding")).toBe("gzip");
    const body = JSON.parse(
      gunzipSync(Buffer.from(await res.arrayBuffer())).toString(),
    );
    expect(body.items ?? body).toBeTruthy();
  });
});
