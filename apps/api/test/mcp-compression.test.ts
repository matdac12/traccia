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

  it("sends bodies under 1 KB uncompressed", async () => {
    const { t } = setup();
    const res = await t.app.request("/healthz", {
      headers: { "Accept-Encoding": "gzip" },
    });
    expect(res.headers.get("Content-Encoding")).toBeNull();
    expect(await res.json()).toEqual({ ok: true });
  });

  it("a 304 repeats the Vary and ETag of its 200", async () => {
    const { t } = setup();
    const { token } = createToken(t.db, { name: "you", actor: "you" });
    const get = (headers: Record<string, string> = {}) =>
      t.app.request("/v1/todos?state=open", {
        headers: {
          Authorization: `Bearer ${token}`,
          "Accept-Encoding": "gzip",
          ...headers,
        },
      });
    const ok = await get();
    expect(ok.status).toBe(200);
    const etag = ok.headers.get("ETag");
    expect(etag).toBeTruthy();
    expect(ok.headers.get("Vary")).toMatch(/accept-encoding/i);
    const again = await get({ "If-None-Match": etag ?? "" });
    expect(again.status).toBe(304);
    expect(again.headers.get("Vary")).toMatch(/accept-encoding/i);
    expect(again.headers.get("ETag")?.replace(/^W\//, "")).toBe(
      etag?.replace(/^W\//, ""),
    );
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
