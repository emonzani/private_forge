import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { connect, migrate, type Db } from "@pforge/db";
import { SecretBox } from "@pforge/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LlmService } from "../src/service.ts";

describe("LlmService against a local server", () => {
  let db: Db;
  let llm: LlmService;
  let server: Server;
  let endpointId: string;

  beforeAll(async () => {
    db = await connect("memory://");
    await migrate(db);
    llm = new LlmService(db, new SecretBox("k"));
    server = createServer((req, res) => {
      if (req.url === "/props") {
        res.end(JSON.stringify({ total_slots: 4, default_generation_settings: { n_ctx: 8192 } }));
      } else if (req.url === "/v1/chat/completions") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"error":{"code":500,"message":"slot crashed"}}\n\n');
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const ep = await llm.createEndpoint({
      name: "local",
      kind: "llamacpp",
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      isDefault: true,
    });
    endpointId = ep.id;
  });

  afterAll(async () => {
    server.close();
    await db.close();
  });

  it("turns an error sent inside the stream into a failed call", async () => {
    await expect(llm.chat({ messages: [{ role: "user", content: "hi" }], purpose: "test" })).rejects.toThrow(/slot crashed/);
  });

  it("keeps the detected slots and context when the server stops answering", async () => {
    await llm.probe(endpointId);
    await new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections();
    });
    await llm.probe(endpointId);
    const ep = await llm.getEndpoint(endpointId);
    expect(ep?.lastStatus).toBe("error");
    expect(ep?.detectedSlots).toBe(4);
    expect(ep?.detectedCtx).toBe(8192);
  });
});
