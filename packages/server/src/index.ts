import { loadConfig, logger } from "@pforge/shared";
import { createServer } from "./app.ts";

const log = logger("main");

async function main() {
  const config = loadConfig();
  const ctx = await createServer(config);
  await ctx.app.listen({ port: config.port, host: config.host });
  log.info("Private Forge server listening", {
    url: `http://localhost:${config.port}`,
    db: config.databaseUrl.startsWith("pglite://") ? "pglite" : "postgres",
    defaultLlm: config.defaultLlmUrl,
  });

  const shutdown = async () => {
    log.info("Shutting down...");
    await ctx.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  log.error("Fatal startup error", { err: err instanceof Error ? err.stack : String(err) });
  process.exit(1);
});
