import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { Db } from "@pforge/db";
import { LLM_PRIORITY, type ChatMessage, type LlmService, type ToolDef } from "@pforge/llm";
import { logger, newId, type SandboxConfig } from "@pforge/shared";
import type { EventBus } from "./events.ts";
import { commitAll, runGit } from "./git.ts";
import type { AdrStatus, KnowledgeService } from "./knowledge.ts";
import { runInSandbox } from "./sandbox.ts";
import { resolveInWorkspace } from "./workspace-path.ts";

const log = logger("agent");

export interface AgentRunInput {
  db: Db;
  llm: LlmService;
  events: EventBus;
  knowledge?: KnowledgeService;
  dataDir: string;
  projectId: string;
  taskId: string;
  subtaskId?: string | null;
  endpointId?: string | null;
  stage: string;
  workDir: string;
  trustedRepoRoot?: string;
  systemPrompt: string;
  userPrompt: string;
  allowWrite: boolean;
  readDocs?: () => Promise<string>;
  maxSteps?: number;
  signal?: AbortSignal;
  sandboxConfig?: SandboxConfig;
}

export interface AgentRunResult {
  runId: string;
  ok: boolean;
  summary: string;
  details: string;
  newSubtasks?: Array<{ title: string; todoMd: string; acceptanceCriteria?: string[] }>;
  transcriptPath: string;
}

/** Parses the arguments of a tool call; null when the model sent something that is not a JSON object (e.g. cut by max_tokens). */
export function parseToolArgs(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return {};
  try {
    const args: unknown = JSON.parse(raw);
    return args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export const INVALID_TOOL_ARGS = "ERROR: the tool arguments are not valid JSON (possibly truncated). Nothing was executed; send the call again.";

function buildTools(allowWrite: boolean, hasKnowledge = false): ToolDef[] {
  const base: ToolDef[] = [
    {
      type: "function",
      function: {
        name: "list_files",
        description: "List files and directories under a relative path inside the workspace.",
        parameters: {
          type: "object",
          properties: { path: { type: "string", description: "Relative directory path (default '.')" } },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read a text file inside the workspace (supports startLine/endLine).",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string" },
            startLine: { type: "number" },
            endLine: { type: "number" },
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "grep",
        description: "Search for a substring across text files in the workspace.",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string" },
            path: { type: "string" },
          },
          required: ["pattern"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "git_status",
        description: "Show git status of the working tree.",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "git_diff",
        description: "Show git diff (optional ref like main...HEAD).",
        parameters: {
          type: "object",
          properties: { ref: { type: "string" } },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "docs_read",
        description: "Read the project documentation (Docs Folder or HiveVault).",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "bash",
        description: "Run a build, typecheck, or test command in the workspace.",
        parameters: {
          type: "object",
          properties: { command: { type: "string" } },
          required: ["command"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "finish",
        description: "Signal completion of this stage with a structured verdict.",
        parameters: {
          type: "object",
          properties: {
            ok: { type: "boolean", description: "true if implementation/review succeeded, false if changes/fixes needed" },
            summary: { type: "string", description: "Short summary of outcome" },
            details: { type: "string", description: "Detailed notes or review findings" },
            newSubtasks: {
              type: "array",
              description: "Optional list of correction subtasks to open if review failed",
              items: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  todoMd: { type: "string" },
                  acceptanceCriteria: { type: "array", items: { type: "string" } },
                },
                required: ["title", "todoMd"],
              },
            },
          },
          required: ["ok", "summary"],
        },
      },
    },
  ];

  if (allowWrite) {
    base.push(
      {
        type: "function",
        function: {
          name: "write_file",
          description: "Create or overwrite a file in the workspace.",
          parameters: {
            type: "object",
            properties: { path: { type: "string" }, content: { type: "string" } },
            required: ["path", "content"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "edit_file",
          description: "Replace an exact target snippet in a file with replacement text.",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string" },
              target: { type: "string" },
              replacement: { type: "string" },
            },
            required: ["path", "target", "replacement"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "delete_file",
          description: "Delete a file in the workspace.",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "git_commit",
          description:
            "Stage all changes and commit them to the current feature branch. Optionally pass `untrackPaths` (e.g. ['node_modules']) to run `git rm -r --cached` on already-tracked paths before committing.",
          parameters: {
            type: "object",
            properties: {
              message: { type: "string" },
              untrackPaths: {
                type: "array",
                items: { type: "string" },
                description: "Optional relative paths to remove from git index (git rm -r --cached) before committing.",
              },
            },
            required: ["message"],
          },
        },
      },
    );
    if (hasKnowledge) {
      base.push(
        {
          type: "function",
          function: {
            name: "glossary_upsert",
            description:
              "Create or update a domain term in this project's glossary in Private Forge's Knowledge Base database. Use this instead of writing a GLOSSARY.md file.",
            parameters: {
              type: "object",
              properties: {
                term: { type: "string", description: "Canonical domain term name" },
                definition: { type: "string", description: "Clear, domain-level definition" },
                aliases: { type: "array", items: { type: "string" }, description: "Optional synonyms/aliases" },
              },
              required: ["term", "definition"],
            },
          },
        },
        {
          type: "function",
          function: {
            name: "adr_create",
            description:
              "Record a new Architectural Decision Record (ADR) in Private Forge's Knowledge Base database. Use this instead of writing standalone docs/adr/*.md files.",
            parameters: {
              type: "object",
              properties: {
                title: { type: "string", description: "Short ADR title" },
                status: { type: "string", enum: ["proposed", "accepted", "deprecated", "superseded"], description: "Default 'accepted'" },
                contextMd: { type: "string", description: "Context & forces (Markdown)" },
                decisionMd: { type: "string", description: "Architectural decision (Markdown)" },
                consequencesMd: { type: "string", description: "Tradeoffs & consequences (Markdown)" },
              },
              required: ["title", "contextMd", "decisionMd"],
            },
          },
        },
      );
    }
  }
  return base;
}

/** Tools the interactive wizard may use: read the repo and docs, record glossary terms and ADRs. Never writes files. */
const WIZARD_TOOL_NAMES = new Set(["list_files", "read_file", "grep", "docs_read", "glossary_upsert", "adr_create"]);

export function buildWizardTools(): ToolDef[] {
  return buildTools(true, true).filter((t) => WIZARD_TOOL_NAMES.has(t.function.name));
}

export async function executeWizardTool(
  name: string,
  args: Record<string, unknown>,
  ctx: { workDir: string; dataDir: string; projectId: string; knowledge: KnowledgeService; readDocs?: () => Promise<string> },
): Promise<string> {
  if (!WIZARD_TOOL_NAMES.has(name)) return `ERROR: tool "${name}" is not available in the wizard`;
  try {
    const out = await executeTool(name, args, { ...ctx, allowWrite: true });
    return out.length > 12_000 ? `${out.slice(0, 12_000)}\n… (output truncated)` : out;
  } catch (err) {
    return `ERROR: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function isTempDebugFile(relPath: string): boolean {
  const base = basename(relPath);
  return /^(?:tmp[-_.]|debug[-_.]|probe[-_.])/i.test(base) || /\.(?:tmp|bak)(?:\.[^.]+)?$/i.test(base);
}

/** New (untracked or just added) temp/debug files. Files the repo already tracks, such as a real `debug.ts`, are never listed. */
async function listTempDebugFiles(workDir: string): Promise<string[]> {
  const { stdout } = await runGit(workDir, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  const tempFiles: string[] = [];
  const entries = stdout.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const statusCode = entry.slice(0, 2);
    if (/^[RC]/.test(statusCode)) i++; // with -z the old path of a rename is a separate entry
    if (statusCode !== "??" && !/^A[ M]$/.test(statusCode)) continue;
    const relPath = entry.slice(3);
    if (isTempDebugFile(relPath)) tempFiles.push(relPath);
  }
  return tempFiles;
}

/** Auto-commit helper used at end-of-run; removes untracked temp/debug files before committing so they never leak. */
async function safeAutoCommit(workDir: string, message: string): Promise<void> {
  const tempFiles = await listTempDebugFiles(workDir).catch(() => []);
  for (const rel of tempFiles) {
    try {
      const full = resolveInWorkspace(workDir, rel);
      if (existsSync(full)) unlinkSync(full);
    } catch {
      /* ignore */
    }
  }
  await commitAll(workDir, message).catch((err) => log.warn("auto-commit failed", { workDir, err: String(err) }));
}

const REPLAY_SAFE_TOOLS = new Set(["list_files", "read_file", "grep", "git_status", "git_diff", "docs_read"]);

/**
 * Durable coding agent loop (pi.dev + pi-durable + crowds_dpts WAL pattern).
 * Every turn and tool call is persisted to `run_checkpoints` and a JSONL transcript.
 */
export async function runAgent(input: AgentRunInput): Promise<AgentRunResult> {
  const runId = newId("run");
  const transcriptsDir = resolve(input.dataDir, "transcripts");
  mkdirSync(transcriptsDir, { recursive: true });
  const transcriptPath = resolve(transcriptsDir, `${runId}.jsonl`);

  const appendWal = (rec: Record<string, unknown>) => {
    appendFileSync(transcriptPath, JSON.stringify({ ts: new Date().toISOString(), ...rec }) + "\n", "utf8");
  };

  await input.db.query(
    `insert into runs (id, project_id, task_id, subtask_id, stage, status, transcript_path)
     values ($1,$2,$3,$4,$5,'running',$6)`,
    [runId, input.projectId, input.taskId, input.subtaskId ?? null, input.stage, transcriptPath],
  );
  input.events.emit({
    type: "run.started",
    projectId: input.projectId,
    taskId: input.taskId,
    runId,
    data: { stage: input.stage, subtaskId: input.subtaskId ?? null },
  });

  const hasNodeModules = existsSync(resolve(input.workDir, "node_modules"));
  const depsNote = hasNodeModules
    ? "Dependencies are already pre-linked in `node_modules` — do NOT run `npm install`."
    : "Do NOT attempt `npm install` or package installs (blocked by sandbox EPERM); use the project's existing runtime and built-in modules.";

  const kbNote =
    input.allowWrite && input.knowledge
      ? "- Knowledge Base: Project Glossary and ADRs are stored in Private Forge's database (NOT in standalone `GLOSSARY.md` or `docs/adr/*.md` files). ALWAYS use `glossary_upsert` and `adr_create` to record glossary terms and ADRs."
      : "";

  const osHint =
    process.platform === "win32"
      ? [
          "## Runtime Environment",
          "- OS: Windows (`cmd.exe` inside `win-restricted` OS sandbox). Your current working directory is already the workspace root — NEVER use Linux paths like `/workspace` or Unix-only commands (`ls`, `head`, `tail`, `cat`, `grep`, `wc`).",
          `- Sandbox: ${depsNote} Do NOT write temporary debug/probe files (e.g. \`tmp-*.js\`); they will be rejected by \`git_commit\`.`,
          "- Shell quoting: `cmd.exe` breaks complex inline `node -e \"...\"` quoting; prefer running project test commands (e.g. `npm test`, `node --test`) directly.",
          "- Tools: Use built-in `list_files`, `read_file`, `grep`, `write_file`, `edit_file`, `delete_file`, and `git_commit` (with optional `untrackPaths`) instead of raw shell file/git mutations.",
          kbNote,
        ]
          .filter(Boolean)
          .join("\n")
      : [
          "## Runtime Environment",
          `- OS: ${process.platform} (\`/bin/sh\` inside OS sandbox). Your current working directory is the workspace root.`,
          `- Sandbox: ${depsNote} Do NOT leave temporary debug files (\`tmp-*.js\`); they will be rejected by \`git_commit\`.`,
          "- Tools: Prefer built-in file tools (`list_files`, `read_file`, `grep`, `write_file`, `edit_file`, `delete_file`) and `git_commit` (with optional `untrackPaths`) for git mutations.",
          kbNote,
        ]
          .filter(Boolean)
          .join("\n");

  const messages: ChatMessage[] = [
    { role: "system", content: `${input.systemPrompt}\n\n${osHint}` },
    { role: "user", content: input.userPrompt },
  ];
  appendWal({ kind: "init", stage: input.stage, workDir: input.workDir });

  const tools = buildTools(input.allowWrite, Boolean(input.knowledge));
  const maxSteps = input.maxSteps ?? 20;
  let lastCallSig = "";
  let repeatCount = 0;
  let askedForVerdict = false;

  const checkpoint = async (stepIndex: number, kind: string, payload: Record<string, unknown>, toolName?: string) => {
    await input.db.query(
      `insert into run_checkpoints (id, run_id, step_index, kind, tool_name, replay_safe, payload)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [newId("chk"), runId, stepIndex, kind, toolName ?? null, toolName ? REPLAY_SAFE_TOOLS.has(toolName) : true, payload],
    );
    await input.db.query(`update runs set step_index = $2, updated_at = now() where id = $1`, [runId, stepIndex]);
    appendWal({ kind, stepIndex, toolName, payload });
    input.events.emit({
      type: "run.step",
      projectId: input.projectId,
      taskId: input.taskId,
      runId,
      data: { stepIndex, kind, toolName, summary: typeof payload.summary === "string" ? payload.summary : undefined },
    });
  };

  try {
    for (let step = 1; step <= maxSteps; step++) {
      if (input.signal?.aborted) throw new Error("Run aborted");

      const res = await input.llm.chat({
        endpointId: input.endpointId ?? undefined,
        messages,
        tools,
        priority: LLM_PRIORITY.TASK,
        purpose: `agent:${input.stage}`,
        projectId: input.projectId,
        taskId: input.taskId,
        runId,
        signal: input.signal,
      });

      messages.push({
        role: "assistant",
        content: res.content || (res.toolCalls.length ? null : ""),
        reasoning_content: res.reasoning || undefined,
        tool_calls: res.toolCalls.length ? res.toolCalls : undefined,
      });
      await checkpoint(step, "assistant", {
        content: res.content.slice(0, 2000),
        toolCalls: res.toolCalls.map((t) => t.function.name),
        usage: res.usage,
      });

      if (!res.toolCalls.length) {
        // Reviews gate the merge: prose without a verdict (or an empty reply) must not count as a pass.
        const undecided = !input.allowWrite && !hasExplicitVerdict(res.content);
        if (undecided && !askedForVerdict && step < maxSteps) {
          askedForVerdict = true;
          messages.push({ role: "user", content: "You did not call `finish`. Continue the review if needed, then call `finish` with ok=true or ok=false." });
          continue;
        }
        const verdict = undecided
          ? { ok: false, summary: "The reviewer ended without an explicit verdict", details: res.content }
          : parseFallbackVerdict(res.content);
        if (input.allowWrite) await safeAutoCommit(input.workDir, `chore(${input.stage}): save progress`);
        await markRun(input.db, runId, "completed");
        input.events.emit({ type: "run.finished", projectId: input.projectId, taskId: input.taskId, runId, data: verdict });
        return { runId, ...verdict, transcriptPath };
      }

      for (const tc of res.toolCalls) {
        const name = tc.function.name;
        const sig = `${name}:${tc.function.arguments}`;
        if (sig === lastCallSig) repeatCount++;
        else {
          lastCallSig = sig;
          repeatCount = 1;
        }
        if (repeatCount >= 4) {
          throw new Error(`Agent stuck repeating identical tool call: ${name}`);
        }

        const args = parseToolArgs(tc.function.arguments);
        if (!args) {
          messages.push({ role: "tool", tool_call_id: tc.id, name, content: INVALID_TOOL_ARGS });
          await checkpoint(step, "tool", { args: {}, outputPreview: INVALID_TOOL_ARGS }, name);
          continue;
        }

        if (name === "finish") {
          // Local models may send booleans as strings: Boolean("false") would be a pass.
          const ok = args.ok === true || String(args.ok).toLowerCase() === "true";
          const summary = String(args.summary ?? (ok ? "Completed" : "Needs fixes"));
          const details = String(args.details ?? "");
          const newSubtasks = Array.isArray(args.newSubtasks)
            ? (args.newSubtasks as Array<{ title: string; todoMd: string; acceptanceCriteria?: string[] }>)
            : undefined;
          if (input.allowWrite) await safeAutoCommit(input.workDir, `feat(${input.stage}): ${summary.slice(0, 72)}`);
          await checkpoint(step, "finish", { ok, summary, details });
          await markRun(input.db, runId, "completed");
          input.events.emit({ type: "run.finished", projectId: input.projectId, taskId: input.taskId, runId, data: { ok, summary } });
          return { runId, ok, summary, details, newSubtasks, transcriptPath };
        }

        let output: string;
        try {
          output = await executeTool(name, args, {
            workDir: input.workDir,
            trustedRepoRoot: input.trustedRepoRoot,
            dataDir: input.dataDir,
            projectId: input.projectId,
            knowledge: input.knowledge,
            allowWrite: input.allowWrite,
            readDocs: input.readDocs,
            signal: input.signal,
            sandboxConfig: input.sandboxConfig,
          });
        } catch (err) {
          output = `ERROR: ${err instanceof Error ? err.message : String(err)}`;
        }
        if (output.length > 16_000) output = output.slice(0, 16_000) + "\n… (output truncated)";

        messages.push({ role: "tool", tool_call_id: tc.id, name, content: output });
        await checkpoint(step, "tool", { args, outputPreview: output.slice(0, 500) }, name);
      }
    }

    if (input.allowWrite) await safeAutoCommit(input.workDir, `chore(${input.stage}): max steps reached`);
    await markRun(input.db, runId, "completed");
    const verdict = { ok: false, summary: `Max steps (${maxSteps}) reached`, details: "" };
    input.events.emit({ type: "run.finished", projectId: input.projectId, taskId: input.taskId, runId, data: verdict });
    return { runId, ...verdict, transcriptPath };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const aborted = input.signal?.aborted || msg.toLowerCase().includes("abort");
    await markRun(input.db, runId, aborted ? "cancelled" : "failed", msg);
    input.events.emit({
      type: "run.finished",
      projectId: input.projectId,
      taskId: input.taskId,
      runId,
      data: { ok: false, error: msg, status: aborted ? "cancelled" : "failed" },
    });
    throw err;
  }
}

async function markRun(db: Db, runId: string, status: string, error?: string): Promise<void> {
  await db.query(
    `update runs set status = $2, error = $3, finished_at = now(), updated_at = now() where id = $1`,
    [runId, status, error ?? null],
  );
}

const KO_VERDICT = /\b(verdict:\s*ko|status:\s*fail|needs?\s+fixes|changes?\s+requested|blocking\s+issue)\b/i;
const OK_VERDICT = /\bverdict\W*(ok|pass|passed|approved)\b/i;

function hasExplicitVerdict(text: string): boolean {
  return KO_VERDICT.test(text) || OK_VERDICT.test(text);
}

function parseFallbackVerdict(text: string): { ok: boolean; summary: string; details: string } {
  const ko = KO_VERDICT.test(text);
  const firstLine = text.split(/\r?\n/).find((l) => l.trim())?.slice(0, 160) || "Completed";
  return { ok: !ko, summary: firstLine, details: text };
}

async function executeTool(
  name: string,
  args: Record<string, unknown>,
  ctx: {
    workDir: string;
    trustedRepoRoot?: string;
    dataDir: string;
    projectId: string;
    knowledge?: KnowledgeService;
    allowWrite: boolean;
    readDocs?: () => Promise<string>;
    signal?: AbortSignal;
    sandboxConfig?: SandboxConfig;
  },
): Promise<string> {
  const { workDir, allowWrite, readDocs } = ctx;
  switch (name) {
    case "list_files": {
      const target = resolveInWorkspace(workDir, String(args.path ?? "."), ctx.trustedRepoRoot);
      if (!existsSync(target)) return "(directory does not exist)";
      const entries = readdirSync(target, { withFileTypes: true })
        .filter((e) => e.name !== ".git" && e.name !== "node_modules")
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
      return entries.join("\n") || "(empty)";
    }
    case "read_file": {
      const full = resolveInWorkspace(workDir, String(args.path ?? ""), ctx.trustedRepoRoot);
      if (!existsSync(full)) return "ERROR: file not found";
      const lines = readFileSync(full, "utf8").split(/\r?\n/);
      const start = Math.max(1, Number(args.startLine ?? 1));
      const end = Math.min(lines.length, Number(args.endLine ?? start + 250));
      return lines
        .slice(start - 1, end)
        .map((l, i) => `${start + i}: ${l}`)
        .join("\n");
    }
    case "grep": {
      const pattern = String(args.pattern ?? "");
      if (!pattern) return "ERROR: pattern required";
      const root = resolveInWorkspace(workDir, String(args.path ?? "."), ctx.trustedRepoRoot);
      const hits: string[] = [];
      const walk = (dir: string, depth = 0) => {
        if (depth > 5 || hits.length >= 60) return;
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (e.name === ".git" || e.name === "node_modules" || e.name === "dist" || e.isSymbolicLink()) continue;
          const full = resolve(dir, e.name);
          if (e.isDirectory()) walk(full, depth + 1);
          else {
            try {
              const txt = readFileSync(full, "utf8");
              const lines = txt.split(/\r?\n/);
              for (let i = 0; i < lines.length; i++) {
                if (lines[i]!.includes(pattern)) {
                  hits.push(`${relative(workDir, full).replace(/\\/g, "/")}:${i + 1}: ${lines[i]!.trim().slice(0, 140)}`);
                  if (hits.length >= 60) return;
                }
              }
            } catch {
              /* skip binary/unreadable */
            }
          }
        }
      };
      walk(root);
      return hits.join("\n") || "(no matches)";
    }
    case "write_file": {
      if (!allowWrite) return "ERROR: write tools disabled in this stage";
      const full = resolveInWorkspace(workDir, String(args.path ?? ""));
      mkdirSync(resolve(full, ".."), { recursive: true });
      writeFileSync(full, String(args.content ?? ""), "utf8");
      return `Wrote ${args.path}`;
    }
    case "edit_file": {
      if (!allowWrite) return "ERROR: write tools disabled in this stage";
      const full = resolveInWorkspace(workDir, String(args.path ?? ""));
      if (!existsSync(full)) return "ERROR: file not found";
      const cur = readFileSync(full, "utf8");
      const target = String(args.target ?? "");
      if (!target) return "ERROR: target text not found in file";
      const at = cur.indexOf(target);
      if (at < 0) return "ERROR: target text not found in file";
      if (cur.indexOf(target, at + target.length) >= 0) {
        return "ERROR: target text matches more than once; include more surrounding lines so it is unique";
      }
      // Slice instead of String.replace: a string replacement would expand `$&`, `$'`, `$$` in the new code.
      writeFileSync(full, cur.slice(0, at) + String(args.replacement ?? "") + cur.slice(at + target.length), "utf8");
      return `Edited ${args.path}`;
    }
    case "delete_file": {
      if (!allowWrite) return "ERROR: write tools disabled in this stage";
      const full = resolveInWorkspace(workDir, String(args.path ?? ""));
      if (existsSync(full)) unlinkSync(full);
      return `Deleted ${args.path}`;
    }
    case "git_status": {
      const { stdout } = await runGit(workDir, ["status", "--short"]);
      return stdout || "(clean)";
    }
    case "git_diff": {
      const rawRef = typeof args.ref === "string" ? args.ref.trim() : "";
      if (rawRef && (rawRef.startsWith("-") || /[\s\x00-\x1f\x7f]/.test(rawRef))) {
        return `ERROR: invalid git ref "${rawRef}"`;
      }
      const refArgs = rawRef ? [rawRef, "--"] : [];
      const { stdout } = await runGit(workDir, ["diff", ...refArgs]);
      return stdout || "(no diff)";
    }
    case "git_commit": {
      if (!allowWrite) return "ERROR: write tools disabled in this stage";
      const untrack = Array.isArray(args.untrackPaths)
        ? (args.untrackPaths as unknown[]).map((p) => String(p).trim()).filter((p) => p && !p.includes("..") && !isAbsolute(p))
        : [];
      if (untrack.length > 0) {
        await runGit(workDir, ["rm", "-r", "--cached", "--ignore-unmatch", "--", ...untrack]);
      }
      const tempFiles = await listTempDebugFiles(workDir);
      if (tempFiles.length > 0) {
        return `ERROR: Refusing to commit temporary/debug file(s): ${tempFiles.join(", ")}. Delete them with delete_file first, then call git_commit again.`;
      }
      const sha = await commitAll(workDir, String(args.message ?? "chore: commit changes"));
      return sha ? `Committed ${sha.slice(0, 8)}` : "(nothing to commit)";
    }
    case "docs_read": {
      return readDocs ? (await readDocs()) || "(no project docs)" : "(no project docs)";
    }
    case "glossary_upsert": {
      if (!allowWrite || !ctx.knowledge) return "ERROR: glossary_upsert is not available in this stage";
      // Agents read untrusted repo content, so they may only write their own project's glossary;
      // global terms reach every project's prompts and are admin-only.
      const scope = "project";
      const aliases = Array.isArray(args.aliases) ? args.aliases.map((a) => String(a).trim()).filter(Boolean) : undefined;
      const res = await ctx.knowledge.upsertGlossaryTerm({
        projectId: ctx.projectId,
        term: String(args.term ?? ""),
        definition: String(args.definition ?? ""),
        aliases,
        userId: null,
      });
      return `Glossary term "${res.term.term}" ${res.action} in ${scope} Knowledge Base (id=${res.term.id})`;
    }
    case "adr_create": {
      if (!allowWrite || !ctx.knowledge) return "ERROR: adr_create is not available in this stage";
      const rawStatus = typeof args.status === "string" ? args.status : "accepted";
      const status: AdrStatus = (["proposed", "accepted", "deprecated", "superseded"].includes(rawStatus)
        ? rawStatus
        : "accepted") as AdrStatus;
      const { adr, action } = await ctx.knowledge.upsertAdr({
        projectId: ctx.projectId,
        title: String(args.title ?? ""),
        status,
        contextMd: String(args.contextMd ?? ""),
        decisionMd: String(args.decisionMd ?? ""),
        consequencesMd: String(args.consequencesMd ?? ""),
        userId: null,
      });
      return `ADR-${String(adr.number).padStart(4, "0")} "${adr.title}" [${adr.status}] ${action} in Knowledge Base (id=${adr.id})`;
    }
    case "bash": {
      const cmd = String(args.command ?? "").trim();
      if (!cmd) return "ERROR: command required";
      const isWin = process.platform === "win32";
      const bin = isWin ? process.env.ComSpec || "cmd.exe" : "/bin/sh";
      const shellArgs = isWin ? ["/d", "/s", "/c", cmd] : ["-c", cmd];
      const res = await runInSandbox({
        cwd: workDir,
        command: bin,
        args: shellArgs,
        timeoutMs: 120_000,
        readOnly: !allowWrite,
        config: ctx.sandboxConfig,
        // Read-only stages never get network; write stages follow SANDBOX_ALLOW_NETWORK.
        allowNetwork: allowWrite ? undefined : false,
        trustedRepoRoot: ctx.trustedRepoRoot,
        // bwrap only sees mounted paths: without this the worktree's linked node_modules is a dangling link.
        extraRoPaths: process.platform === "linux" && ctx.trustedRepoRoot ? [join(ctx.trustedRepoRoot, "node_modules")] : undefined,
        cacheDir: resolve(ctx.dataDir, "sandbox-bin"),
        signal: ctx.signal,
      });
      const combined = [res.stdout, res.stderr].filter(Boolean).join("\n");
      if (!res.sandboxed) log.warn("agent command ran without OS sandbox", { backend: res.backend, cwd: workDir });
      if (res.code !== 0) {
        return `EXIT ${res.code} (sandbox=${res.backend}):\n${combined}`;
      }
      return combined || `(exit 0, sandbox=${res.backend})`;
    }
    default:
      return `ERROR: unknown tool "${name}"`;
  }
}
