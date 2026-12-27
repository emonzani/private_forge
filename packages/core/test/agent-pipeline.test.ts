import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { connect, migrate, type Db } from "@pforge/db";
import type { ChatRequest, LlmService } from "@pforge/llm";
import { SecretBox } from "@pforge/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runAgent } from "../src/agent.ts";
import { AuthService, type User } from "../src/auth.ts";
import { EventBus } from "../src/events.ts";
import { KnowledgeService } from "../src/knowledge.ts";
import { TaskPipeline } from "../src/pipeline.ts";
import { ProjectService } from "../src/projects.ts";
import { runInSandbox } from "../src/sandbox.ts";
import { SkillRegistry } from "../src/skills.ts";
import { TaskService } from "../src/tasks.ts";

interface Reply {
  content?: string;
  tool?: { name: string; args: unknown };
}

/** LLM stub that plays back scripted replies and records the requests it received. */
function scriptedLlm(replies: Reply[]): { llm: LlmService; requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  const llm = {
    chat: async (req: ChatRequest) => {
      requests.push({ ...req, messages: [...req.messages] });
      const r = replies[Math.min(requests.length, replies.length) - 1]!;
      return {
        content: r.content ?? "",
        reasoning: "",
        toolCalls: r.tool
          ? [
              {
                id: `call_${requests.length}`,
                type: "function",
                function: { name: r.tool.name, arguments: typeof r.tool.args === "string" ? r.tool.args : JSON.stringify(r.tool.args) },
              },
            ]
          : [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    },
  };
  return { llm: llm as unknown as LlmService, requests };
}

const lastToolOutput = (req: ChatRequest): string => String(req.messages.filter((m) => m.role === "tool").at(-1)?.content);

describe("agent and pipeline", () => {
  let tmp: string;
  let repo: string;
  let db: Db;
  let events: EventBus;
  let projects: ProjectService;
  let tasks: TaskService;
  let pipeline: TaskPipeline;
  let user: User;
  let projectId: string;
  let taskId: string;

  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" }).trim();

  const agent = (llm: LlmService, over: Partial<Parameters<typeof runAgent>[0]> = {}) =>
    runAgent({
      db,
      llm,
      events,
      dataDir: join(tmp, "data"),
      projectId,
      taskId,
      stage: "test",
      workDir: repo,
      systemPrompt: "s",
      userPrompt: "u",
      allowWrite: true,
      ...over,
    });

  const awaitingMerge = async (title: string) => {
    const t = await tasks.create({ projectId, title, status: "todo" });
    return tasks.update(t.id, { status: "completed", mergeStatus: "awaiting_human" });
  };

  beforeAll(async () => {
    tmp = mkdtempSync(join(os.tmpdir(), "pforge-agent-"));
    repo = join(tmp, "repo");
    db = await connect("memory://");
    await migrate(db);
    events = new EventBus();
    projects = new ProjectService(db, new SecretBox("k"), events);
    tasks = new TaskService(db, projects, events);
    user = await new AuthService(db).createUser({ username: "admin", displayName: "A", password: "password123", role: "admin" });
    const project = await projects.create({ name: "P", codePrefix: "P", workingDir: repo, docsFolder: join(repo, "docs") }, user);
    projectId = project.id;
    taskId = (await tasks.create({ projectId, title: "Agent task" })).id;
    pipeline = new TaskPipeline(
      db,
      scriptedLlm([{}]).llm,
      projects,
      tasks,
      new KnowledgeService(db, events),
      new SkillRegistry(join(tmp, "no-skills")),
      events,
      join(tmp, "data"),
    );
  });

  afterAll(async () => {
    await db.query("update tasks set paused = true");
    await vi.waitFor(() => expect(pipeline.getActiveTaskIds()).toEqual([]), 10_000);
    await db.close();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it("keeps tracked files whose name looks like a debug file, and drops new ones", async () => {
    writeFileSync(join(repo, "app.ts"), "1\n");
    writeFileSync(join(repo, "debug.ts"), "export const v = 1;\n");
    git("add", "-A");
    git("commit", "-m", "add debug module");
    writeFileSync(join(repo, "app.ts"), "2\n");
    writeFileSync(join(repo, "debug.ts"), "export const v = 2;\n");
    writeFileSync(join(repo, "tmp-probe.js"), "x\n");
    await agent(scriptedLlm([{ tool: { name: "finish", args: { ok: true, summary: "done" } } }]).llm);
    expect(git("show", "HEAD:debug.ts")).toBe("export const v = 2;");
    expect(existsSync(join(repo, "tmp-probe.js"))).toBe(false);
  });

  it("does not treat the string \"false\" as a passing verdict", async () => {
    const res = await agent(scriptedLlm([{ tool: { name: "finish", args: { ok: "false", summary: "broken" } } }]).llm, { allowWrite: false });
    expect(res.ok).toBe(false);
  });

  it("asks a reviewer without a verdict to call finish, then fails closed", async () => {
    const { llm, requests } = scriptedLlm([{ content: "Let me look at the diff." }]);
    const res = await agent(llm, { allowWrite: false });
    expect(res.ok).toBe(false);
    expect(requests).toHaveLength(2);

    const recovered = scriptedLlm([{ content: "" }, { tool: { name: "finish", args: { ok: true, summary: "fine" } } }]);
    expect((await agent(recovered.llm, { allowWrite: false })).ok).toBe(true);
  });

  it("reports malformed tool arguments instead of running the tool without them", async () => {
    const before = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "pending.txt"), "x\n");
    const { llm, requests } = scriptedLlm([
      { tool: { name: "git_commit", args: '{"message": "trunc' } },
      { tool: { name: "finish", args: { ok: true, summary: "done" } } },
    ]);
    await agent(llm, { allowWrite: true });
    expect(lastToolOutput(requests[1]!)).toMatch(/not valid JSON/);
    expect(git("log", "--format=%s", `${before}..HEAD`)).toBe("feat(test): done");
  });

  it("survives tool output with NUL bytes and split surrogate pairs", async () => {
    writeFileSync(join(repo, "binary.bin"), `a\0b${"x".repeat(493)}\u{1F600}tail`);
    const { llm } = scriptedLlm([
      { tool: { name: "read_file", args: { path: "binary.bin" } } },
      { tool: { name: "finish", args: { ok: true, summary: "read\0 it" } } },
    ]);
    expect((await agent(llm)).ok).toBe(true);
  });

  it("blocks .git in any case and links that leave the workspace", async () => {
    const outside = join(tmp, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "top secret\n");
    symlinkSync(outside, join(repo, "link"), "junction");
    const run = async (name: string, args: unknown) => {
      const { llm, requests } = scriptedLlm([{ tool: { name, args } }, { tool: { name: "finish", args: { ok: true, summary: "x" } } }]);
      await agent(llm, { allowWrite: name === "write_file" });
      return lastToolOutput(requests[1]!);
    };
    try {
      expect(await run("read_file", { path: ".GIT/config" })).toMatch(/^ERROR/);
      expect(await run("read_file", { path: "link/secret.txt" })).toMatch(/^ERROR/);
      expect(await run("write_file", { path: "link/new.txt", content: "x" })).toMatch(/^ERROR/);
      expect(existsSync(join(outside, "new.txt"))).toBe(false);
      expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("top secret\n");
    } finally {
      rmSync(join(repo, "link"), { recursive: true, force: true });
    }
  });

  it("does not overwrite a concurrent update with stale columns", async () => {
    const t = await tasks.create({ projectId, title: "Old", status: "todo" });
    await Promise.all([tasks.update(t.id, { status: "in_progress" }), tasks.update(t.id, { title: "New" }, "alice")]);
    const after = await tasks.get(t.id);
    expect(after.status).toBe("in_progress");
    expect(after.title).toBe("New");
  });

  it("rejects invalid blockers when a subtask is created", async () => {
    const parent = await tasks.create({ projectId, title: "Parent" });
    await expect(tasks.create({ projectId, parentId: parent.id, title: "S", blockedBy: ["nope"] })).rejects.toThrow(/blockedBy/);
  });

  it("rejects unknown merge policy values", async () => {
    await expect(projects.update(projectId, { mergePolicy: { approval: "none" as never } })).rejects.toThrow(/approval/);
    await expect(projects.update(projectId, { mergePolicy: { target: "remote" as never } })).rejects.toThrow(/target/);
  });

  it("sends a task back with human feedback", async () => {
    const t = await awaitingMerge("Send back");
    const updated = await pipeline.requestChangesFromCompleted(t.id, "rename it", user);
    expect(updated.status).toBe("in_progress");
    expect(updated.subtasks?.map((s) => s.todoMd)).toEqual(["rename it"]);
    await tasks.update(t.id, { status: "cancelled" });
  });

  it("runs one merge when the approval is submitted twice", async () => {
    const t = await awaitingMerge("Double approve");
    let merges = 0;
    const p = pipeline as unknown as { performMergeAndAdvance: (task: { id: string }) => Promise<void> };
    const original = p.performMergeAndAdvance;
    p.performMergeAndAdvance = async (task) => {
      merges++;
      await tasks.update(task.id, { status: "done", mergeStatus: "merged" });
    };
    try {
      const res = await Promise.allSettled([pipeline.approveMerge(t.id, "a"), pipeline.approveMerge(t.id, "a")]);
      expect(res.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(merges).toBe(1);
      expect((await tasks.get(t.id)).mergeStatus).toBe("merged");
    } finally {
      p.performMergeAndAdvance = original;
    }
  });

  it("returns a merge interrupted by a crash to human approval", async () => {
    const t = await awaitingMerge("Crash while merging");
    await tasks.update(t.id, { mergeStatus: "merging" });
    await (pipeline as unknown as { recoverInterruptedRuns(): Promise<void> }).recoverInterruptedRuns();
    expect((await tasks.get(t.id)).mergeStatus).toBe("awaiting_human");
  });

  it("never drives a task twice when it is resumed while the paused run is still stopping", async () => {
    await db.query("update tasks set paused = true");
    const t = await tasks.create({ projectId, title: "Pause race", status: "todo" });
    const p = pipeline as unknown as { driveTask: () => Promise<void>; tick(): Promise<void> };
    const original = p.driveTask;
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    p.driveTask = async () => {
      maxActive = Math.max(maxActive, ++active);
      await gate;
      active--;
    };
    try {
      await p.tick();
      expect(active).toBe(1);
      await pipeline.pauseTask(t.id, "a");
      await tasks.update(t.id, { paused: false }, "a");
      await p.tick();
      expect(maxActive).toBe(1);
    } finally {
      release();
      p.driveTask = original;
      await tasks.update(t.id, { status: "cancelled" });
    }
  });

  it("does not turn a finished task into a cancelled one", async () => {
    const t = await tasks.create({ projectId, title: "Finished", status: "todo" });
    await tasks.update(t.id, { status: "done" });
    await expect(pipeline.cancelTask(t.id, "a")).rejects.toThrow(/done/);
  });
});

describe("runInSandbox without a backend", () => {
  const off = { mode: "off", backend: "auto", allowNetwork: true, maxMemoryMb: 512, maxProcesses: 16, extraRoPaths: [], extraRwPaths: [] } as const;
  const config = { ...off, extraRoPaths: [], extraRwPaths: [] };

  it("returns 130 when the signal is already aborted", async () => {
    const res = await runInSandbox({ cwd: os.tmpdir(), command: process.execPath, args: ["-e", ""], timeoutMs: 5000, config, signal: AbortSignal.abort() });
    expect(res.code).toBe(130);
  });

  it("returns on timeout even if a grandchild keeps the output open", async () => {
    const dir = mkdtempSync(join(os.tmpdir(), "pforge-hang-"));
    writeFileSync(join(dir, "hang.js"), "setTimeout(() => {}, 15000);\n");
    const [command, args] =
      process.platform === "win32" ? ["cmd.exe", ["/d", "/c", "node hang.js"]] : ["/bin/sh", ["-c", "node hang.js; true"]];
    const started = Date.now();
    const res = await runInSandbox({ cwd: dir, command: command as string, args: args as string[], timeoutMs: 1500, config });
    expect(res.code).toBe(124);
    expect(Date.now() - started).toBeLessThan(10_000);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
});
