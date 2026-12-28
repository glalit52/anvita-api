import { buildApp } from "./app.js";
import { config } from "./config.js";
import { closeDb } from "./db/client.js";
import { runMigrations } from "./db/migrate.js";
import { registerJobHandlers, schedulerTick } from "./jobs/handlers.js";
import { JobRunner } from "./jobs/queue.js";
import { ensureListening } from "./services/events.js";
import { CONNECTORS } from "./connectors/providers.js";
import { oauthConfigured } from "./connectors/oauth.js";
import { ssoCredentials } from "./services/sso.js";

async function main() {
  const app = await buildApp();
  const log = app.log;
  if (process.env.MIGRATE_ON_START !== "false") await runMigrations();

  let runner: JobRunner | null = null;
  let scheduler: NodeJS.Timeout | null = null;
  if (config.ROLE !== "api") {
    registerJobHandlers();
    runner = new JobRunner(log.child({ component: "jobs" }));
    await runner.start();
    if (config.SCHEDULER_ENABLED) {
      const tick = () =>
        schedulerTick(log.child({ component: "scheduler" })).catch((err) =>
          log.error({ err }, "scheduler tick failed"),
        );
      // Align to the start of each minute.
      setTimeout(
        () => {
          void tick();
          scheduler = setInterval(tick, 60_000);
        },
        60_000 - (Date.now() % 60_000) + 500,
      );
    }
  }
  if (config.ROLE !== "worker") {
    await ensureListening();
    await app.listen({ host: config.HOST, port: config.PORT });
  }
  // Every process that runs tools must hold the same OAuth clients: the API connects apps, the
  // worker renews their tokens mid-run. Say which are missing so a half-configured service shows up
  // in the deploy logs instead of as a failed Gmail search an hour after connecting.
  const oauthEnvs = [...new Set(CONNECTORS.map((c) => c.oauth?.env).filter((e): e is string => !!e))];
  const oauthReady = oauthEnvs.filter(oauthConfigured);
  // Which OAuth client each sign-in button uses: its own ("login"), the connectors' ("shared"), or none.
  const signIn = Object.fromEntries(
    (["google", "microsoft"] as const).map((p) => {
      const c = ssoCredentials(p);
      return [p, c.id && c.secret ? c.source : "off"];
    }),
  );
  log.info(
    { role: config.ROLE, env: config.NODE_ENV, oauthClients: oauthReady, signIn, model: config.ANTHROPIC_API_KEY ? "server key" : "workspace keys only" },
    "anvita backend started",
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, "shutting down");
    if (scheduler) clearInterval(scheduler);
    await app.close(); // stop accepting requests, finish in-flight ones
    await runner?.stop();
    await closeDb();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
