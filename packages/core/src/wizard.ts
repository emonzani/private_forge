import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { LLM_PRIORITY, type ChatMessage, type ChatRequest, type ChatResponse, type LlmService } from "@pforge/llm";
import { badRequest } from "@pforge/shared";
import type { KnowledgeService } from "./knowledge.ts";
import type { ProjectService } from "./projects.ts";
import type { SkillRegistry } from "./skills.ts";
import type { Task, TaskChatMessage, TaskService } from "./tasks.ts";

const NO_TOOLS_DIRECTIVE =
  "CRITICAL: You have NO tools in this step. NEVER emit `<tool_call>`, `<function=...>`, `<parameter=...>`, or any XML tool tags, and NEVER attempt to call read_file, bash, or terminal. All repository context, glossary, ADRs, and docs available to you are already provided below. Produce the final requested output directly.";

function hasHallucinatedToolCall(text: string): boolean {
  return /<tool_call\b|<function\s*=/i.test(text);
}

function stripToolCallXml(text: string): string {
  return text
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, "")
    .replace(/<tool_call>[\s\S]*$/i, "") // unterminated trailing tool call
    .replace(/<function\s*=[\s\S]*?<\/function>/gi, "")
    .trim();
}

/**
 * Powers the 9-Step New Task Creation Wizard:
 * - Step 3: Interactive `grill-with-docs` chat + rewrite `todo_md`
 * - Step 5: `to-spec` specification generation
 * - Step 7: `to-tickets` vertical-slice subtask generation
 */
export class WizardService {
  constructor(
    private llm: LlmService,
    private projects: ProjectService,
    private tasks: TaskService,
    private knowledge: KnowledgeService,
    private skills: SkillRegistry,
  ) {}

  private async buildProjectContext(projectId: string, extraFiles: string[]): Promise<string> {
    const project = await this.projects.get(projectId);
    const [glossary, adrs, docs] = await Promise.all([
      this.knowledge.formatGlossaryPrompt(projectId),
      this.knowledge.formatAdrsPrompt(projectId),
      this.projects.readProjectDocs(projectId, 10_000),
    ]);

    const root = resolve(project.workingDir);
    const filesList = this.sampleRepoTree(root);
    const extraContent: string[] = [];
    for (const rel of extraFiles.slice(0, 8)) {
      const clean = rel.trim().replace(/^[/\\]+/, "");
      if (!clean) continue;
      const full = resolve(root, clean);
      const r = relative(root, full);
      if (isAbsolute(r) || r.startsWith("..") || r.split(/[/\\]/).includes(".git")) continue;
      if (existsSync(full)) {
        try {
          const text = readFileSync(full, "utf8").slice(0, 6000);
          extraContent.push(`### File: ${clean}\n\`\`\`\n${text}\n\`\`\``);
        } catch {
          /* skip */
        }
      }
    }

    return [
      `## Project: ${project.name} (${project.codePrefix})`,
      project.description ? `Description: ${project.description}` : "",
      `Main branch: ${project.mainBranch}`,
      `## Repository Files\n${filesList}`,
      `## Glossary (Global + Project — stored in Private Forge DB)\n${glossary}`,
      `## Project ADRs (stored in Private Forge DB)\n${adrs}`,
      `Note: Project Glossary and ADRs are stored in Private Forge's Knowledge Base database (the implement agent has built-in \`glossary_upsert\` and \`adr_create\` tools). Specify glossary/ADR updates for Private Forge's Knowledge Base rather than creating standalone \`GLOSSARY.md\` or \`docs/adr/*.md\` files.`,
      docs ? `## Project Documentation\n${docs}` : "",
      extraContent.length ? `## Additional Referenced Files\n${extraContent.join("\n\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  private sampleRepoTree(dir: string): string {
    if (!existsSync(dir)) return "(directory empty)";
    const out: string[] = [];
    const walk = (d: string, prefix = "", depth = 0) => {
      if (depth > 2 || out.length > 80) return;
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.name === ".git" || e.name === "node_modules" || e.name === "dist") continue;
        out.push(`${prefix}${e.name}${e.isDirectory() ? "/" : ""}`);
        if (e.isDirectory()) walk(resolve(d, e.name), prefix + "  ", depth + 1);
      }
    };
    walk(dir);
    return out.join("\n") || "(empty)";
  }

  private async chatNoTools(req: ChatRequest): Promise<ChatResponse> {
    let res = await this.llm.chat(req);
    if (hasHallucinatedToolCall(res.content)) {
      const retryMessages: ChatMessage[] = [
        ...req.messages,
        { role: "assistant", content: res.content },
        {
          role: "user",
          content:
            "ERROR: You emitted `<tool_call>` / `<function=...>` XML, which is NOT available in this step because no tools are attached. Do NOT call any tools or read files. Write the complete requested output directly using ONLY the context already provided above.",
        },
      ];
      res = await this.llm.chat({ ...req, messages: retryMessages });
      if (hasHallucinatedToolCall(res.content)) {
        res = { ...res, content: stripToolCallXml(res.content) };
      }
    }
    if (!res.content.trim()) {
      throw badRequest("The LLM returned no usable output (only tool-call markup). Please retry this step.");
    }
    return res;
  }

  /** Step 3: Start or continue the interactive `grill-with-docs` chat. */
  async grillChat(taskId: string, userMessage?: string): Promise<{ message: TaskChatMessage; history: TaskChatMessage[] }> {
    const task = await this.tasks.get(taskId);
    const project = await this.projects.get(task.projectId);
    const ctx = await this.buildProjectContext(task.projectId, task.extraFiles);
    const skillPrompt = this.skills.compose("grill-with-docs");

    if (userMessage && userMessage.trim()) {
      await this.tasks.addChat(task.id, task.projectId, "user", userMessage.trim(), null, "grill");
    }

    const history = await this.tasks.listChats(task.id);
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: [
          skillPrompt,
          "You are conducting Step 3 (grill-with-docs) of Private Forge's task creation wizard.",
          NO_TOOLS_DIRECTIVE,
          "Start immediately with Round 1 of the grilling interview: ask focused, numbered design-tree questions (❓ **Q1**, ❓ **Q2**, ...) each with your recommended answer (➡️) so the user can confirm or adjust.",
          "Also call out any glossary conflicts, vague terms, or candidate ADRs.",
          "When all branches of the design tree are resolved, tell the user you have reached shared understanding and they can click 'Finalize Grill & Rewrite Task'.",
          ctx,
        ].join("\n\n"),
      },
      {
        role: "user",
        content: `Task Title: ${task.title}\nPriority: ${task.priority}\nLabels: ${task.labels.join(", ") || "none"}\nBase Branch: ${task.baseBranch || project.mainBranch}\n\nInitial Task Description (todo):\n${task.todoMd || "(empty)"}`,
      },
      ...history.map((m) => ({ role: m.role, content: m.content })),
    ];

    const res = await this.chatNoTools({
      endpointId: project.llmEndpointId ?? undefined,
      messages,
      priority: LLM_PRIORITY.INTERACTIVE,
      purpose: "wizard:grill-with-docs",
      projectId: task.projectId,
      taskId: task.id,
      temperature: 0.4,
    });

    const saved = await this.tasks.addChat(task.id, task.projectId, "assistant", res.content, res.reasoning || null, "grill");
    if (task.wizardStep < 3) {
      await this.tasks.update(task.id, { wizardStep: 3 }, "wizard");
    }
    return { message: saved, history: [...history, saved] };
  }

  /** End of Step 3 → Step 4: Rewrite `todo_md` from the grill conversation. */
  async finalizeGrill(taskId: string): Promise<Task> {
    const task = await this.tasks.get(taskId);
    const project = await this.projects.get(task.projectId);
    const history = await this.tasks.listChats(task.id);
    const glossary = await this.knowledge.formatGlossaryPrompt(task.projectId);

    const transcript = history.map((m) => `**${m.role.toUpperCase()}**: ${m.content}`).join("\n\n");
    const res = await this.chatNoTools({
      endpointId: project.llmEndpointId ?? undefined,
      messages: [
        {
          role: "system",
          content: [
            NO_TOOLS_DIRECTIVE,
            "Synthesize the original task description and the grill-with-docs Q&A into a crisp, complete, unambiguous Markdown task description (todo). Use the project glossary terminology. Return ONLY the rewritten Markdown task description.",
          ].join("\n\n"),
        },
        {
          role: "user",
          content: `Glossary:\n${glossary}\n\nOriginal Task (${task.title}):\n${task.todoMd}\n\nGrill Conversation:\n${transcript}`,
        },
      ],
      priority: LLM_PRIORITY.INTERACTIVE,
      purpose: "wizard:grill-rewrite",
      projectId: task.projectId,
      taskId: task.id,
      temperature: 0.2,
    });

    return this.tasks.update(task.id, { todoMd: res.content, wizardStep: 4 }, "wizard");
  }

  /** Step 5: Generate Specification using `to-spec` skill. */
  async generateSpec(taskId: string): Promise<Task> {
    const task = await this.tasks.get(taskId);
    if (!task.todoMd.trim()) throw badRequest("Task description (todo) is required before generating a spec");
    const project = await this.projects.get(task.projectId);
    const ctx = await this.buildProjectContext(task.projectId, task.extraFiles);
    const skillPrompt = this.skills.compose("to-spec");
    const history = await this.tasks.listChats(task.id);
    const transcript = history.map((m) => `${m.role}: ${m.content}`).join("\n\n");

    const res = await this.chatNoTools({
      endpointId: project.llmEndpointId ?? undefined,
      messages: [
        {
          role: "system",
          content: [
            skillPrompt,
            NO_TOOLS_DIRECTIVE,
            "Do NOT ask questions and do NOT attempt to inspect or read files. Output ONLY the complete Markdown Specification following the <spec-template>.",
            ctx,
          ].join("\n\n"),
        },
        {
          role: "user",
          content: `Task: ${task.title}\n\nRefined Task Description:\n${task.todoMd}\n\nGrill Notes:\n${transcript || "(none)"}`,
        },
      ],
      priority: LLM_PRIORITY.INTERACTIVE,
      purpose: "wizard:to-spec",
      projectId: task.projectId,
      taskId: task.id,
      temperature: 0.25,
    });

    return this.tasks.update(task.id, { specMd: res.content, wizardStep: 6 }, "wizard");
  }

  /** Step 7: Break Specification into tracer-bullet subtasks using `to-tickets` skill. */
  async generateTickets(taskId: string): Promise<Task> {
    const task = await this.tasks.get(taskId);
    if (!task.specMd.trim() && !task.todoMd.trim()) {
      throw badRequest("Specification or task description is required before generating subtasks");
    }
    const project = await this.projects.get(task.projectId);
    const ctx = await this.buildProjectContext(task.projectId, task.extraFiles);
    const skillPrompt = this.skills.compose("to-tickets");

    const res = await this.chatNoTools({
      endpointId: project.llmEndpointId ?? undefined,
      messages: [
        {
          role: "system",
          content: [
            skillPrompt,
            NO_TOOLS_DIRECTIVE,
            "Break this specification into vertical-slice tracer-bullet subtasks.",
            "Return ONLY a valid JSON array (no markdown fence needed, or inside ```json ... ```) of objects with shape:",
            `[{"title": "short title", "todoMd": "what to build end-to-end", "acceptanceCriteria": ["criterion 1", "criterion 2"], "blockedBy": []}]`,
            "Where `blockedBy` is an array of 0-based indices (as strings like \"0\", \"1\") of earlier tickets in this array that must complete first.",
            ctx,
          ].join("\n\n"),
        },
        {
          role: "user",
          content: `Task: ${task.title}\n\nSpecification:\n${task.specMd || task.todoMd}`,
        },
      ],
      priority: LLM_PRIORITY.INTERACTIVE,
      purpose: "wizard:to-tickets",
      projectId: task.projectId,
      taskId: task.id,
      temperature: 0.2,
    });

    const parsed = parseTicketsJson(res.content);
    await this.tasks.clearSubtasks(task.id);

    const createdIds: string[] = [];
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i]!;
      const blockedByIds = (item.blockedBy ?? [])
        .map((ref) => {
          const idx = Number(ref);
          return Number.isInteger(idx) && idx >= 0 && idx < createdIds.length ? createdIds[idx]! : null;
        })
        .filter((x): x is string => Boolean(x));

      const sub = await this.tasks.create({
        projectId: task.projectId,
        parentId: task.id,
        title: item.title,
        priority: task.priority,
        todoMd: item.todoMd,
        acceptanceCriteria: item.acceptanceCriteria ?? [],
        blockedBy: blockedByIds,
        status: "todo",
        createdBy: task.createdBy,
      });
      createdIds.push(sub.id);
    }

    return this.tasks.update(task.id, { wizardStep: 8 }, "wizard");
  }
}

function parseTicketsJson(raw: string): Array<{ title: string; todoMd: string; acceptanceCriteria?: string[]; blockedBy?: string[] }> {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start >= 0 && end > start) {
    try {
      const arr = JSON.parse(cleaned.slice(start, end + 1)) as unknown[];
      if (Array.isArray(arr) && arr.length > 0) {
        return arr.map((x, idx) => {
          const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
          return {
            title: String(o.title || `Subtask ${idx + 1}`),
            todoMd: String(o.todoMd || o.description || o.whatToBuild || ""),
            acceptanceCriteria: Array.isArray(o.acceptanceCriteria) ? o.acceptanceCriteria.map(String) : [],
            blockedBy: Array.isArray(o.blockedBy) ? o.blockedBy.map(String) : [],
          };
        });
      }
    } catch {
      /* fallback below */
    }
  }
  return [{ title: "Implement full task", todoMd: raw.slice(0, 4000), acceptanceCriteria: ["All requirements satisfied"] }];
}
