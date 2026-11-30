import { loadConfig, logger } from "@pforge/shared";
import { createServer } from "./app.ts";

const log = logger("main");
const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main() {
  const config = loadConfig();
  const ctx = await createServer(config);
  await ctx.app.listen({ port: config.port, host: config.host });
  log.info("Private Forge server listening", {
    url: `http://localhost:${config.port}`,
    db: config.databaseUrl.startsWith("pglite://") ? "pglite" : "postgres",
    defaultLlm: config.defaultLlmUrl,
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("Shutting down...");
    // Safety net: never let a stuck close() run into systemd's SIGKILL, which skips the DB close.
    const guard = setTimeout(() => {
      log.error("Shutdown did not finish in time; closing the database and exiting", { timeoutMs: SHUTDOWN_TIMEOUT_MS });
      void ctx.db
        .close()
        .catch(() => {})
        .finally(() => process.exit(1));
    }, SHUTDOWN_TIMEOUT_MS);
    guard.unref();
    try {
      await ctx.close();
      process.exit(0);
    } catch (err) {
      log.error("Shutdown failed", { err: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    }
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  log.error("Fatal startup error", { err: err instanceof Error ? err.stack : String(err) });
  process.exit(1);
});
