import {
  listMemoriesQuerySchema,
  memoryBodySchema,
  purgeQuerySchema,
} from "@traccia/shared";
import type { Hono } from "hono";
import type { AppContainer, AppEnv } from "./env.js";
import { servicesFor } from "./services.js";
import { ifMatch, validateBody, validateQuery } from "./validate.js";

/** Project memories: thin adapter over `services.memories` / `services.trash`. */
export function mountMemoryRoutes(v1: Hono<AppEnv>, container: AppContainer) {
  const { memories, trash } = servicesFor(container);

  v1.get("/projects/:idOrKey/memories", (c) => {
    const q = validateQuery(c, listMemoriesQuerySchema);
    // The dashboard lists superseded memories too (MCP hides them by default).
    return c.json(
      memories.list(c.req.param("idOrKey"), {
        ...q,
        includeSuperseded: q.includeSuperseded ?? true,
      }),
    );
  });

  v1.post("/projects/:idOrKey/memories", async (c) => {
    const input = await validateBody(c, memoryBodySchema);
    return c.json(
      memories.save(c.get("actor"), {
        ...input,
        project: c.req.param("idOrKey"),
        id: undefined,
        expectedUpdatedAt: undefined,
      }),
      201,
    );
  });

  v1.get("/memories/:id", (c) => c.json(memories.get(c.req.param("id"))));

  v1.patch("/memories/:id", async (c) => {
    const input = await validateBody(c, memoryBodySchema);
    input.expectedUpdatedAt ??= ifMatch(c);
    return c.json(
      memories.save(c.get("actor"), { ...input, id: c.req.param("id") }),
    );
  });

  v1.delete("/memories/:id", async (c) => {
    const { purge } = validateQuery(c, purgeQuerySchema);
    const result = await trash.delete(
      c.get("actor"),
      "memory",
      c.req.param("id"),
      { purge },
    );
    return c.json({ ...result, deleted: true, purged: purge === true });
  });
}
