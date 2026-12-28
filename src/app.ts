import { readFileSync } from "node:fs";
import { httpDuration, registry, reportError } from "./services/observability.js";
import { safeEqual } from "./lib/crypto.js";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { hasZodFastifySchemaValidationErrors, jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import { config } from "./config.js";
import { initTenantIsolation, sqlClient, withTenant } from "./db/client.js";
import { AppError } from "./lib/errors.js";
import authPlugin from "./plugins/auth.js";
import { registerRoutes } from "./modules/index.js";

export async function buildApp(opts: { logger?: boolean | object } = {}): Promise<FastifyInstance> {
  // Decided once per process, before any request: does the database have the tenant role?
  const rlsReady = initTenantIsolation();
  const app = Fastify({
    logger:
      opts.logger ??
      (config.LOG_LEVEL === "silent"
        ? false
        : {
            level: config.LOG_LEVEL,
            redact: ["req.headers.authorization", "req.headers.cookie", "*.password", "*.credentials", "*.token"],
            ...(config.NODE_ENV === "development" ? { transport: { target: "pino-pretty", options: { singleLine: true } } } : {}),
          }),
    trustProxy: true,
    bodyLimit: 10 * 1024 * 1024,
    requestIdHeader: "x-request-id",
    genReqId: () => crypto.randomUUID(),
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(helmet, { contentSecurityPolicy: false });
  const corsBase = {
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type", "X-Workspace-Id", "X-Request-Id", "Last-Event-ID", "Idempotency-Key"],
    exposedHeaders: ["X-Request-Id"],
  };
  const appOrigins = config.CORS_ORIGINS.split(",").map((s) => s.trim());
  // The embeddable chat widget runs on customers' websites: its public endpoints accept any
  // origin (each widget checks its own allowed origins) and never use cookies.
  await app.register(cors, {
    delegator: (req, cb) => cb(null, req.url.startsWith("/v1/public/") || req.url.startsWith("/widget.js") ? { ...corsBase, origin: true, credentials: false } : { ...corsBase, origin: appOrigins, credentials: true }),
  });
  await app.register(rateLimit, {
    max: config.RATE_LIMIT_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req) => req.headers.authorization?.slice(-24) ?? req.ip,
    allowList: (req) => req.url.startsWith("/healthz") || req.url.startsWith("/readyz") || req.url.startsWith("/metrics"),
  });
  await app.register(multipart, { limits: { fileSize: 25 * 1024 * 1024, files: 10 } });

  await app.register(swagger, {
    openapi: {
      info: { title: "Medha API", version: "1.0.0", description: "REST API for the Medha Workers platform. Authenticate with a user access token or an `anv_live_…` API key as a Bearer token." },
      servers: [{ url: config.PUBLIC_URL }],
      components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
      security: [{ bearer: [] }],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  app.addHook("onSend", async (req, reply) => {
    reply.header("x-request-id", req.id);
  });

  app.setErrorHandler((err, req, reply) => {
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.status(400).send({ error: { code: "validation_error", message: "Request is invalid", details: err.validation.map((v) => ({ path: v.instancePath, message: v.message })) } });
    }
    const pgCode = (err as { code?: string; cause?: { code?: string } }).cause?.code ?? (err as { code?: string }).code;
    if (pgCode === "23505") return reply.status(409).send({ error: { code: "conflict", message: "A resource with this id already exists" } });
    if (err instanceof AppError) return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message, details: err.details } });
    const e = err as { statusCode?: number; code?: string; message: string };
    if (e.statusCode && e.statusCode < 500) return reply.status(e.statusCode).send({ error: { code: e.statusCode === 429 ? "rate_limited" : (e.code ?? "bad_request"), message: e.message } });
    req.log.error({ err }, "unhandled error");
    reportError(err, { requestId: req.id, route: req.routeOptions?.url ?? req.url, method: req.method, workspaceId: req.auth?.workspaceId ?? "" });
    return reply.status(500).send({ error: { code: "internal", message: "Something went wrong", requestId: req.id } });
  });
  app.setNotFoundHandler((req, reply) => reply.status(404).send({ error: { code: "not_found", message: `Route ${req.method} ${req.url} not found` } }));

  // Request latency by route template (never the raw URL, to keep label cardinality bounded).
  app.addHook("onResponse", async (req, reply) => {
    const route = req.routeOptions?.url;
    if (!route || route === "/metrics" || route === "/healthz" || route === "/readyz") return;
    httpDuration.observe({ method: req.method, route, status: String(reply.statusCode) }, reply.elapsedTime / 1000);
  });

  // Prometheus scrape endpoint, enabled by METRICS_TOKEN (sent as a bearer token).
  app.get("/metrics", { schema: { hide: true }, config: { rateLimit: false } }, async (req, reply) => {
    const token = process.env.METRICS_TOKEN;
    if (!token) return reply.status(404).send({ error: { code: "not_found", message: "Metrics are disabled" } });
    if (!safeEqual(req.headers.authorization ?? "", `Bearer ${token}`)) return reply.status(401).send({ error: { code: "unauthorized", message: "Bad metrics token" } });
    return reply.type(registry.contentType).send(await registry.metrics());
  });

  app.get("/healthz", { schema: { hide: true } }, async () => ({ ok: true }));

  // Google Search Console "HTML file" ownership check for the API's domain (needed for Google's OAuth
  // brand verification). GOOGLE_SITE_VERIFICATION_FILES lists the file names Google gives, comma
  // separated, e.g. "google1a2b3c4d5e6f7a8b.html"; each is served with the content Google expects.
  const verifyFiles = (process.env.GOOGLE_SITE_VERIFICATION_FILES ?? "")
    .split(",")
    .map((f) => f.trim())
    .filter((f) => /^google[a-z0-9]{6,64}\.html$/.test(f));
  for (const file of verifyFiles) {
    app.get(`/${file}`, { schema: { hide: true } }, async (_req, reply) => reply.type("text/html; charset=utf-8").send(`google-site-verification: ${file}`));
  }
  app.get("/readyz", { schema: { hide: true } }, async (_req, reply) => {
    try {
      await sqlClient`select 1`;
      return { ok: true };
    } catch {
      return reply.status(503).send({ ok: false });
    }
  });

  await app.register(authPlugin);
  // Workspace-scoped handlers run in a tenant transaction (row-level security). Long-lived routes
  // (SSE) opt out with `config: { tenant: false }` and filter by workspace themselves.
  await rlsReady.then((on) => (on ? app.log.info("row-level security on") : config.RLS_ENABLED && app.log.warn("row-level security unavailable: run migrations as a role that can CREATE ROLE")));
  app.addHook("onRoute", (route) => {
    if ((route.config as { tenant?: boolean } | undefined)?.tenant === false) return;
    const handler = route.handler;
    route.handler = async function (this: FastifyInstance, req: FastifyRequest, reply: FastifyReply) {
      if (!req.tenantScoped || !req.auth?.workspaceId) return handler.call(this, req, reply);
      // reply.send()/redirect() inside the transaction are held until it commits, so a fast
      // follow-up request always sees what this one wrote (and rollbacks never leak a 2xx).
      let deferred: (() => unknown) | null = null;
      const proxy: FastifyReply = new Proxy(reply, {
        get(target, prop) {
          if (prop === "then") return undefined;
          if (prop === "send") return (payload?: unknown) => ((deferred = () => target.send(payload)), proxy);
          if (prop === "redirect") return (...args: unknown[]) => ((deferred = () => (target.redirect as (...a: unknown[]) => unknown)(...args)), proxy);
          const v = Reflect.get(target, prop, target);
          return typeof v === "function"
            ? (...args: unknown[]) => {
                const r = (v as (...a: unknown[]) => unknown).apply(target, args);
                return r === target ? proxy : r;
              }
            : v;
        },
      });
      const result = await withTenant(req.auth.workspaceId, async () => {
        const r = await handler.call(this, req, proxy);
        return r === proxy ? undefined : r;
      });
      if (deferred) {
        (deferred as () => unknown)();
        return reply;
      }
      return result;
    } as typeof handler;
  });
  await app.register(registerRoutes, { prefix: "/v1" });

  // Embeddable website chat widget (see channels/widget.ts).
  const widgetJs = readFileSync(new URL("./channels/assets/widget.js", import.meta.url), "utf8");
  app.get("/widget.js", { schema: { hide: true } }, async (_req, reply) => reply.type("application/javascript; charset=utf-8").header("Cache-Control", "public, max-age=300").header("Cross-Origin-Resource-Policy", "cross-origin").send(widgetJs));
  return app;
}
