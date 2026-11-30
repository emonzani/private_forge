import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/app.ts";

describe("shutdown", () => {
  it("close() finishes while an SSE stream is open", async () => {
    const tmp = mkdtempSync(join(os.tmpdir(), "pforge-shutdown-"));
    const ctx = await createServer(
      {
        port: 0,
        host: "127.0.0.1",
        databaseUrl: "memory://",
        dataDir: join(tmp, "data"),
        masterKey: "test-master-key",
        defaultLlmUrl: "http://127.0.0.1:9",
        defaultLlmName: "Test LLM",
        defaultLlmKind: "llamacpp",
        webDir: join(tmp, "no-web"),
        skillsDir: join(tmp, "skills"),
      },
      { startBackground: false },
    );
    try {
      await ctx.app.listen({ port: 0, host: "127.0.0.1" });
      const port = (ctx.app.server.address() as { port: number }).port;
      const setup = await fetch(`http://127.0.0.1:${port}/api/v1/auth/setup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "password123" }),
      });
      const cookie = setup.headers.get("set-cookie")!.split(";")[0]!;

      // Open a stream like a browser tab with the UI open would.
      let streamEnded = false;
      await new Promise<void>((resolve, reject) => {
        const req = http.get({ host: "127.0.0.1", port, path: "/api/v1/events", headers: { cookie } }, (res) => {
          res.once("data", () => resolve());
          res.on("close", () => (streamEnded = true));
          res.on("error", () => {});
        });
        req.on("error", reject);
      });

      const started = Date.now();
      await Promise.race([
        ctx.close(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("close() hung with an open SSE stream")), 5000)),
      ]);
      expect(Date.now() - started).toBeLessThan(5000);
      await new Promise((r) => setTimeout(r, 50));
      expect(streamEnded).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
