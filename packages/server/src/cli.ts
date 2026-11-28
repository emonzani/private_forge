import { connect, migrate } from "@pforge/db";
import { loadConfig } from "@pforge/shared";

const cmd = process.argv[2];
const config = loadConfig();

if (cmd === "migrate") {
  const db = await connect(config.databaseUrl);
  const applied = await migrate(db);
  console.log(applied.length ? `Applied migrations: ${applied.join(", ")}` : "Database is up to date.");
  await db.close();
} else {
  console.log("Usage: tsx packages/server/src/cli.ts migrate");
}
