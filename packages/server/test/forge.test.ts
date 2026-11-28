import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type ServerContext } from "../src/app.ts";

describe("Private Forge end-to-end API", () => {
  let ctx: ServerContext;
  let tmpDir: string;
  let adminCookie = "";
  let adminCsrf = "";
  let memberCookie = "";
  let memberCsrf = "";
  let memberId = "";
  let projectId = "";

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(os.tmpdir(), "pforge-test-"));
    ctx = await createServer(
      {
        port: 0,
        host: "127.0.0.1",
        databaseUrl: "memory://",
        dataDir: join(tmpDir, "data"),
        masterKey: "test-master-key-32-bytes-long-value",
        defaultLlmUrl: "http://127.0.0.1:9999",
        defaultLlmName: "Test LLM",
        defaultLlmKind: "llamacpp",
        webDir: join(tmpDir, "no-web"),
        skillsDir: resolve(process.cwd(), "skills"),
      },
      { startBackground: false },
    );
  });

  afterAll(async () => {
    await ctx.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("loads bundled mattpocock SKILL.md files", () => {
    const names = ctx.skills.list().map((s) => s.name);
    expect(names).toContain("grill-with-docs");
    expect(names).toContain("to-spec");
    expect(names).toContain("to-tickets");
    expect(names).toContain("implement");
    expect(names).toContain("code-review");
    expect(names).toContain("retro");
  });

  it("sets up first admin, creates member user, and enforces CSRF", async () => {
    const st = await ctx.app.inject({ method: "GET", url: "/api/v1/auth/status" });
    expect(st.json().needsSetup).toBe(true);

    const setup = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", displayName: "Admin", password: "password123" },
    });
    expect(setup.statusCode).toBe(200);
    adminCsrf = setup.json().csrfToken;
    adminCookie = setup.headers["set-cookie"]!.toString().split(";")[0]!;

    // Missing CSRF should fail on POST
    const noCsrf = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/users",
      headers: { cookie: adminCookie },
      payload: { username: "alice", displayName: "Alice", password: "password123" },
    });
    expect(noCsrf.statusCode).toBe(403);

    // With CSRF succeeds
    const createMember = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/users",
      headers: { cookie: adminCookie, "x-csrf-token": adminCsrf },
      payload: { username: "alice", displayName: "Alice", password: "password123", role: "member" },
    });
    expect(createMember.statusCode).toBe(200);
    memberId = createMember.json().id;

    const loginMember = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "alice", password: "password123" },
    });
    expect(loginMember.statusCode).toBe(200);
    memberCsrf = loginMember.json().csrfToken;
    memberCookie = loginMember.headers["set-cookie"]!.toString().split(";")[0]!;
  });

  it("enforces docsFolder XOR hiveConfig and initializes git repo on project creation", async () => {
    const repoDir = join(tmpDir, "repo-1");
    const docsDir = join(repoDir, "docs");

    // Neither set -> 400
    const badNone = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers: { cookie: adminCookie, "x-csrf-token": adminCsrf },
      payload: { name: "Bad None", workingDir: repoDir },
    });
    expect(badNone.statusCode).toBe(400);

    // Both set -> 400
    const badBoth = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers: { cookie: adminCookie, "x-csrf-token": adminCsrf },
      payload: {
        name: "Bad Both",
        workingDir: repoDir,
        docsFolder: docsDir,
        hiveConfig: { url: "http://localhost:3700", slug: "bad" },
      },
    });
    expect(badBoth.statusCode).toBe(400);

    // Valid (docsFolder only) -> 200 and git initialized
    const ok = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/projects",
      headers: { cookie: adminCookie, "x-csrf-token": adminCsrf },
      payload: {
        name: "Demo App",
        codePrefix: "DEMO",
        workingDir: repoDir,
        docsFolder: docsDir,
      },
    });
    expect(ok.statusCode).toBe(200);
    projectId = ok.json().id;
    expect(existsSync(join(repoDir, ".git"))).toBe(true);
  });

  it("enforces per-project ACL for members", async () => {
    // Alice has no access yet -> 403
    const denied = await ctx.app.inject({
      method: "GET",
      url: `/api/v1/projects/${projectId}/tasks`,
      headers: { cookie: memberCookie },
    });
    expect(denied.statusCode).toBe(403);

    // Grant viewer role -> can read, cannot create task
    await ctx.app.inject({
      method: "PUT",
      url: `/api/v1/projects/${projectId}/members/${memberId}`,
      headers: { cookie: adminCookie, "x-csrf-token": adminCsrf },
      payload: { role: "viewer" },
    });

    const canRead = await ctx.app.inject({
      method: "GET",
      url: `/api/v1/projects/${projectId}/tasks`,
      headers: { cookie: memberCookie },
    });
    expect(canRead.statusCode).toBe(200);

    const cantWrite = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/projects/${projectId}/tasks`,
      headers: { cookie: memberCookie, "x-csrf-token": memberCsrf },
      payload: { title: "Unauthorized task" },
    });
    expect(cantWrite.statusCode).toBe(403);

    // Upgrade to contributor -> can create task
    await ctx.app.inject({
      method: "PUT",
      url: `/api/v1/projects/${projectId}/members/${memberId}`,
      headers: { cookie: adminCookie, "x-csrf-token": adminCsrf },
      payload: { role: "contributor" },
    });
  });

  it("manages global/project glossary, ADRs, tasks, subtasks, pause & cancel", async () => {
    const g1 = await ctx.app.inject({
      method: "POST",
      url: "/api/v1/glossary",
      headers: { cookie: adminCookie, "x-csrf-token": adminCsrf },
      payload: { term: "Tracer Bullet", definition: "End-to-end vertical slice through all layers." },
    });
    expect(g1.statusCode).toBe(200);

    const adr = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/projects/${projectId}/adrs`,
      headers: { cookie: memberCookie, "x-csrf-token": memberCsrf },
      payload: { title: "Use PGlite for local dev", status: "accepted", decisionMd: "Zero external DB setup." },
    });
    expect(adr.statusCode).toBe(200);
    expect(adr.json().number).toBe(1);

    const taskRes = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/projects/${projectId}/tasks`,
      headers: { cookie: memberCookie, "x-csrf-token": memberCsrf },
      payload: { title: "Add dark mode toggle", priority: "high", labels: ["ui"], todoMd: "# Goal\nAdd theme toggle." },
    });
    expect(taskRes.statusCode).toBe(200);
    const taskId = taskRes.json().id;
    expect(taskRes.json().status).toBe("new");

    const subRes = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/projects/${projectId}/tasks`,
      headers: { cookie: memberCookie, "x-csrf-token": memberCsrf },
      payload: {
        parentId: taskId,
        title: "Persist theme in localStorage",
        todoMd: "Save preference.",
        acceptanceCriteria: ["Theme persists across reload", "Respects system preference"],
      },
    });
    expect(subRes.statusCode).toBe(200);
    expect(subRes.json().code).toBe("DEMO-1.1");
    expect(subRes.json().acceptanceCriteria).toEqual(["Theme persists across reload", "Respects system preference"]);

    // Move to todo, pause, resume, cancel
    const moved = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/tasks/${taskId}/move`,
      headers: { cookie: memberCookie, "x-csrf-token": memberCsrf },
      payload: { status: "todo" },
    });
    expect(moved.json().status).toBe("todo");

    const paused = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/tasks/${taskId}/pause`,
      headers: { cookie: memberCookie, "x-csrf-token": memberCsrf },
      payload: {},
    });
    expect(paused.json().paused).toBe(true);

    const cancelled = await ctx.app.inject({
      method: "POST",
      url: `/api/v1/tasks/${taskId}/cancel`,
      headers: { cookie: memberCookie, "x-csrf-token": memberCsrf },
      payload: {},
    });
    expect(cancelled.json().status).toBe("cancelled");
  });
});
