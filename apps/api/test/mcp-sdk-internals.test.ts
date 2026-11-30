import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { applyProfile } from "../src/mcp/server.js";

// Profile filtering and strict input reach into the SDK's private tool
// registry and tools/list handler. If an SDK upgrade moves either, building
// a server must fail loudly instead of silently serving every tool with
// lenient input (TRC-212).

const fake = (parts: object) => parts as unknown as McpServer;
const tool = { annotations: { readOnlyHint: true }, inputSchema: undefined };

describe("SDK internals guard", () => {
  it("throws when the tool registry is missing", () => {
    expect(() =>
      applyProfile(
        fake({
          server: { _requestHandlers: new Map([["tools/list", () => 0]]) },
        }),
        "full",
      ),
    ).toThrow(/tool registry/);
  });

  it("throws when the tool registry is empty", () => {
    expect(() =>
      applyProfile(
        fake({
          _registeredTools: {},
          server: { _requestHandlers: new Map([["tools/list", () => 0]]) },
        }),
        "full",
      ),
    ).toThrow(/tool registry/);
  });

  it("throws when a tool's input schema has no readable shape", () => {
    expect(() =>
      applyProfile(
        fake({
          _registeredTools: { t: { ...tool, inputSchema: { opaque: true } } },
          server: { _requestHandlers: new Map([["tools/list", () => 0]]) },
        }),
        "full",
      ),
    ).toThrow(/input schema/);
  });

  it("throws when the tools/list handler is missing", () => {
    for (const server of [{}, { _requestHandlers: new Map() }]) {
      expect(() =>
        applyProfile(
          fake({ _registeredTools: { t: { ...tool } }, server }),
          "full",
        ),
      ).toThrow(/tools\/list handler/);
    }
  });
});
