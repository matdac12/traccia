import { Hono, type MiddlewareHandler } from "hono";
import { compress } from "hono/compress";
import { requireAuth } from "./auth/middleware.js";
import { createOAuthMetadataRoutes } from "./auth/oauth-metadata.js";
import type { OAuthHardeningOptions } from "./auth/oauth-limits.js";
import { createOAuthServerRoutes } from "./auth/oauth-server.js";
import { createBearerVerifier } from "./auth/verifier.js";
import { createMcpRoute } from "./mcp/route.js";
import { mountActivityRoutes } from "./rest/activity.js";
import { mountAttachmentRoutes } from "./rest/attachments.js";
import { mountCommentRoutes } from "./rest/comments.js";
import { mountDocumentRoutes } from "./rest/documents.js";
import type { AppContainer, AppEnv } from "./rest/env.js";
import { errorHandler, notFoundHandler } from "./rest/errors.js";
import { mountIssueRoutes } from "./rest/issues.js";
import { mountLabelRoutes } from "./rest/labels.js";
import { mountMemoryRoutes } from "./rest/memories.js";
import { mountMilestoneRoutes } from "./rest/milestones.js";
import { mountProjectRoutes } from "./rest/projects.js";
import { requestContext } from "./rest/request-context.js";
import { mountRestoreRoutes } from "./rest/restore.js";
import { mountSearchRoutes } from "./rest/search.js";
import { mountTodoRoutes } from "./rest/todos.js";
import { mountTrashRoutes } from "./rest/trash.js";

/**
 * Builds the Hono app. Unauthenticated routes (/healthz) are mounted on the
 * root; every authenticated route belongs on `v1`, which is where auth
 * middleware will be attached later.
 */
export function createApp(
  container: AppContainer,
  mcpDeps?: Parameters<typeof createMcpRoute>[1],
  oauthHardening?: OAuthHardeningOptions,
) {
  const app = new Hono<AppEnv>();
  // gzip/deflate for clients that ask (Accept-Encoding): JSON and text
  // bodies over 1 KB, never event streams, partial (206) or no-transform
  // responses, or already-compressed media. Every response says it varies
  // by Accept-Encoding (a 304 must repeat its 200's Vary), and in-memory
  // bodies get a Content-Length so compress can skip the small ones.
  app.use(varyOnAcceptEncoding);
  app.use(compress());
  app.use(lengthOfInMemoryBodies);
  app.use(requestContext(container));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);

  // §6.4: unhealthy (503) once the Reminder checks stall for 10 minutes.
  app.get("/healthz", (c) => {
    const reminders = container.reminders?.health();
    if (!reminders) return c.json({ ok: true });
    const ok = !reminders.stale;
    return c.json(
      { ok, reminders: { lastCheckAt: reminders.lastCheckAt } },
      ok ? 200 : 503,
    );
  });

  app.route(
    "/",
    createOAuthMetadataRoutes(
      container.config.oauthPublicUrl ?? container.config.baseUrl,
    ),
  );
  app.route("/", createOAuthServerRoutes(oauthHardening));

  const v1 = new Hono<AppEnv>();
  const auth = requireAuth({
    verify: createBearerVerifier(container.db),
    db: container.db,
    rateLimitPerMin: container.config.rateLimitPerMin,
    rateLimitYouPerMin: container.config.rateLimitYouPerMin,
  });
  v1.use(auth);
  v1.get("/me", (c) =>
    c.json({ actor: c.get("actor"), tokenName: c.get("tokenName") }),
  );
  mountAttachmentRoutes(app, v1, container, auth);
  mountDocumentRoutes(app, v1, container, auth);
  mountMemoryRoutes(v1, container);
  mountProjectRoutes(v1, container);
  mountMilestoneRoutes(v1, container);
  mountLabelRoutes(v1, container);
  mountRestoreRoutes(v1, container);
  mountIssueRoutes(v1, container);
  mountCommentRoutes(v1, container);
  mountSearchRoutes(v1, container);
  mountActivityRoutes(v1, container);
  mountTrashRoutes(v1, container);
  mountTodoRoutes(v1, container);
  app.route("/v1", v1);
  app.route("/mcp", createMcpRoute(container, mcpDeps));

  return app;
}

export type App = ReturnType<typeof createApp>;

/** Adds `Accept-Encoding` to every response's Vary, 304s included. */
const varyOnAcceptEncoding: MiddlewareHandler = async (c, next) => {
  await next();
  const vary = c.res.headers.get("Vary");
  if (vary === "*" || (vary && /(^|,)\s*accept-encoding\s*(,|$)/i.test(vary)))
    return;
  c.res.headers.set(
    "Vary",
    vary ? `${vary}, Accept-Encoding` : "Accept-Encoding",
  );
};

/**
 * Sets Content-Length on handler-built JSON and plain-text bodies (always in
 * memory), which compress needs to apply its 1 KB threshold. Streams from
 * storage set their own length; event streams are left alone.
 */
const lengthOfInMemoryBodies: MiddlewareHandler = async (c, next) => {
  await next();
  const res = c.res;
  const type = res.headers.get("Content-Type") ?? "";
  if (
    !res.body ||
    res.headers.has("Content-Length") ||
    !/^(application\/json|text\/plain)\b/i.test(type)
  )
    return;
  const body = await res.arrayBuffer();
  c.res = new Response(body, res);
  c.res.headers.set("Content-Length", String(body.byteLength));
};
