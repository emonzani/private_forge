import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import {
  AuthService,
  branchDiff,
  detectSandbox,
  diffStat,
  EventBus,
  KnowledgeService,
  ProjectService,
  SkillRegistry,
  TaskPipeline,
  TaskService,
  WizardService,
  type AdrStatus,
  type ProjectInput,
  type ProjectRole,
  type TaskPriority,
  type TaskType,
  type TaskStatus,
  type User,
} from "@pforge/core";
import { connect, iso, isoOrNull, json, migrate, type Db } from "@pforge/db";
import { LlmService, type LlmKind } from "@pforge/llm";
import { MetricsService } from "@pforge/metrics";
import {
  AppError,
  badRequest,
  conflict,
  DEFAULT_SANDBOX_CONFIG,
  forbidden,
  logger,
  notFound,
  registry,
  SecretBox,
  unauthorized,
  type AppConfig,
} from "@pforge/shared";

const log = logger("server");
const SESSION_COOKIE = "pforge_session";
const SSE_ACL_RECHECK_MS = 15_000;

const USER_EDITABLE_TASK_FIELDS = [
  "title",
  "type",
  "priority",
  "labels",
  "baseBranch",
  "extraFiles",
  "todoMd",
  "specMd",
  "acceptanceCriteria",
  "blockedBy",
  "wizardStep",
  "boardOrder",
] as const;

/** Statuses a user may move a task to; later stages are reached only through the pipeline. */
const USER_MOVE_STATUSES: TaskStatus[] = ["new", "todo"];

declare module "fastify" {
  interface FastifyRequest {
    authUser?: User;
    csrfToken?: string;
    isApiKey?: boolean;
  }
}

export interface ServerContext {
  app: FastifyInstance;
  db: Db;
  auth: AuthService;
  llm: LlmService;
  projects: ProjectService;
  knowledge: KnowledgeService;
  tasks: TaskService;
  wizard: WizardService;
  pipeline: TaskPipeline;
  metrics: MetricsService;
  events: EventBus;
  skills: SkillRegistry;
  close(): Promise<void>;
}

export async function createServer(config: AppConfig, opts: { startBackground?: boolean } = {}): Promise<ServerContext> {
  const db = await connect(config.databaseUrl);
  await migrate(db);

  if (!config.masterKey) {
    log.warn("MASTER_KEY is not set; using development fallback key");
  }
  const secrets = new SecretBox(config.masterKey);
  const events = new EventBus();
  const auth = new AuthService(db);
  const llm = new LlmService(db, secrets);
  const projects = new ProjectService(db, secrets, events);
  const knowledge = new KnowledgeService(db, events);
  const skills = new SkillRegistry(config.skillsDir);
  const tasks = new TaskService(db, projects, events);
  const wizard = new WizardService(llm, projects, tasks, knowledge, skills);
  const sandboxConfig = config.sandbox ?? DEFAULT_SANDBOX_CONFIG;
  const sandboxCacheDir = resolve(config.dataDir, "sandbox-bin");
  const sandboxStatus = detectSandbox(sandboxConfig, { cacheDir: sandboxCacheDir });
  if (!sandboxStatus.enforced && sandboxConfig.mode !== "strict") {
    log.warn("agent shell commands will run WITHOUT an OS sandbox; set SANDBOX_MODE=strict to refuse them", {
      details: sandboxStatus.details,
    });
  }
  const pipeline = new TaskPipeline(db, llm, projects, tasks, knowledge, skills, events, config.dataDir, sandboxConfig);
  const metrics = new MetricsService(db, llm, pipeline);

  // Forward live LLM token chunks into EventBus so SSE streams them to UI
  const unsubTokens = llm.onToken((chunk) => {
    events.emit({
      type: "llm.token",
      projectId: chunk.projectId,
      taskId: chunk.taskId,
      runId: chunk.runId,
      data: { ...chunk },
    });
  });

  await llm.ensureDefaultEndpoint({
    url: config.defaultLlmUrl,
    name: config.defaultLlmName,
    kind: config.defaultLlmKind,
  });

  if (opts.startBackground !== false) {
    llm.startPolling(30_000);
    await pipeline.start(4000);
    metrics.start(30_000);
  }

  const app = Fastify({ logger: false, bodyLimit: 10 * 1024 * 1024 });
  await app.register(cookie);
  await app.register(rateLimit, { max: 1200, timeWindow: "1 minute" });

  // Error handler
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.statusCode).send({ error: err.code, message: err.message, details: err.details });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    log.error("request error", { status, err: err instanceof Error ? err.message : String(err) });
    return reply.status(status).send({ error: "INTERNAL_ERROR", message: err instanceof Error ? err.message : "Unexpected error" });
  });

  // Auth + CSRF preHandler
  const PUBLIC_PATHS = new Set([
    "/health",
    "/metrics",
    "/api/v1/auth/status",
    "/api/v1/auth/setup",
    "/api/v1/auth/login",
  ]);

  app.addHook("preHandler", async (req) => {
    const path = req.url.split("?")[0]!;
    if (!path.startsWith("/api/")) return;

    const bearer = req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7).trim() : null;
    if (bearer) {
      const user = await auth.authenticateApiKey(bearer);
      if (user) {
        req.authUser = user;
        req.isApiKey = true;
      }
    } else {
      const sid = req.cookies[SESSION_COOKIE];
      if (sid) {
        const sess = await auth.getSession(sid);
        if (sess) {
          req.authUser = sess.user;
          req.csrfToken = sess.csrfToken;
        }
      }
    }

    if (PUBLIC_PATHS.has(path)) return;
    if (!req.authUser) throw unauthorized();

    // Enforce CSRF token for cookie-authenticated state-changing requests
    if (!req.isApiKey && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const hdr = req.headers["x-csrf-token"];
      if (!hdr || hdr !== req.csrfToken) throw forbidden("Invalid or missing CSRF token");
    }
  });

  const requireAdmin = (req: FastifyRequest) => {
    if (req.authUser?.role !== "admin") throw forbidden("Administrator role required");
  };

  /** Wizard steps rewrite todo/spec and replace subtasks: only safe while the task is a draft the pipeline ignores. */
  const requireDraft = (task: { status: TaskStatus; parentId: string | null }) => {
    if (task.parentId || task.status !== "new") {
      throw conflict(`Wizard steps only apply to draft tasks (status "new"); this task is "${task.status}"`);
    }
  };

  /**
   * Host paths and outbound URLs (working dir, docs folder, git remote, HiveVault URL) give the server's
   * filesystem and network to whoever sets them, so only admins may set or change them.
   */
  const requireAdminForHostFields = (
    req: FastifyRequest,
    body: Partial<ProjectInput>,
    cur?: { workingDir: string; docsFolder: string | null; remoteUrl: string | null; hiveConfig: { url: string } | null },
  ) => {
    if (req.authUser?.role === "admin") return;
    const changed = (next: unknown, prev: unknown) => next !== undefined && (next || null) !== (prev || null);
    const touched =
      changed(body.workingDir?.trim(), cur?.workingDir) ||
      changed(body.docsFolder === undefined ? undefined : body.docsFolder?.trim() ?? null, cur?.docsFolder) ||
      changed(body.remoteUrl === undefined ? undefined : body.remoteUrl?.trim() ?? null, cur?.remoteUrl) ||
      changed(body.hiveConfig === undefined ? undefined : body.hiveConfig?.url?.trim() ?? null, cur?.hiveConfig?.url);
    if (touched) throw forbidden("Only administrators can set a project's working directory, docs folder, git remote or HiveVault URL");
  };

  // --- Health & Prometheus ---
  app.get("/health", async () => ({ status: "ok", time: new Date().toISOString() }));
  app.get("/metrics", async (_req, reply) => reply.type("text/plain; version=0.0.4").send(registry.render()));

  // --- Auth ---
  app.get("/api/v1/auth/status", async (req) => ({
    needsSetup: await auth.needsSetup(),
    user: req.authUser ?? null,
    csrfToken: req.csrfToken ?? null,
  }));

  // Password endpoints get a tight per-IP limit on top of the global one (brute force).
  const authRateLimit = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } };

  app.post("/api/v1/auth/setup", authRateLimit, async (req, reply) => {
    const body = (req.body ?? {}) as { username?: string; displayName?: string; password?: string };
    if (!body.username || !body.password) throw badRequest("username and password are required");
    await auth.setupFirstAdmin({ username: body.username, displayName: body.displayName || body.username, password: body.password });
    const sess = await auth.login(body.username, body.password);
    reply.setCookie(SESSION_COOKIE, sess.sessionId, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 7 * 86400 });
    return { user: sess.user, csrfToken: sess.csrfToken };
  });

  app.post("/api/v1/auth/login", authRateLimit, async (req, reply) => {
    const body = (req.body ?? {}) as { username?: string; password?: string };
    if (!body.username || !body.password) throw badRequest("username and password are required");
    const sess = await auth.login(body.username, body.password);
    reply.setCookie(SESSION_COOKIE, sess.sessionId, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 7 * 86400 });
    return { user: sess.user, csrfToken: sess.csrfToken };
  });

  app.post("/api/v1/auth/logout", async (req, reply) => {
    const sid = req.cookies[SESSION_COOKIE];
    if (sid) await auth.logout(sid);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  app.post("/api/v1/auth/api-keys", async (req) => {
    const body = (req.body as { name?: string; scopes?: string[] }) ?? {};
    const scopes = body.scopes ?? ["*"];
    // Scopes are stored but no route checks them: a "restricted" key would silently have full access.
    if (!Array.isArray(scopes) || scopes.length !== 1 || scopes[0] !== "*") {
      throw badRequest('Only the "*" scope is supported: API keys have the full access of their user');
    }
    return auth.createApiKey(req.authUser!.id, body.name ?? "API Key", scopes);
  });

  // --- Users (admin) ---
  app.get("/api/v1/users", async (req) => {
    // Allow listing users so project owners/maintainers can assign ACL members
    return auth.listUsers();
  });

  app.post("/api/v1/users", async (req) => {
    requireAdmin(req);
    const body = req.body as { username: string; displayName: string; password: string; role?: "admin" | "member" };
    return auth.createUser(body);
  });

  app.patch("/api/v1/users/:id", async (req) => {
    requireAdmin(req);
    const { id } = req.params as { id: string };
    const body = req.body as Partial<{ displayName: string; role: "admin" | "member"; active: boolean; password: string }>;
    return auth.updateUser(id, body);
  });

  app.delete("/api/v1/users/:id", async (req) => {
    requireAdmin(req);
    const { id } = req.params as { id: string };
    await auth.deleteUser(id, req.authUser!.id);
    return { ok: true };
  });

  // --- LLM Endpoints ---
  app.get("/api/v1/llm/endpoints", async () => llm.listEndpoints());
  app.get("/api/v1/llm/status", async () => ({ endpoints: await llm.listEndpoints(), runtime: llm.getRuntimeStatus() }));

  app.post("/api/v1/llm/endpoints", async (req) => {
    requireAdmin(req);
    const body = req.body as {
      name: string;
      kind: LlmKind;
      baseUrl: string;
      apiKey?: string | null;
      modelId?: string | null;
      maxConcurrency?: number | null;
      reasoningEffort?: "low" | "medium" | "xhigh";
      maxTokens?: number;
      isDefault?: boolean;
    };
    const ep = await llm.createEndpoint(body);
    await llm.probe(ep.id).catch(() => {});
    return (await llm.getEndpoint(ep.id)) ?? ep;
  });

  app.patch("/api/v1/llm/endpoints/:id", async (req) => {
    requireAdmin(req);
    const { id } = req.params as { id: string };
    return llm.updateEndpoint(id, req.body as Record<string, unknown>);
  });

  app.delete("/api/v1/llm/endpoints/:id", async (req) => {
    requireAdmin(req);
    const { id } = req.params as { id: string };
    await llm.deleteEndpoint(id);
    return { ok: true };
  });

  app.post("/api/v1/llm/endpoints/:id/probe", async (req) => {
    requireAdmin(req);
    const { id } = req.params as { id: string };
    return llm.probe(id);
  });

  // --- Projects & ACL ---
  app.get("/api/v1/projects", async (req) => projects.listForUser(req.authUser!));

  app.post("/api/v1/projects", async (req) => {
    // A project always points the server at a host directory (workingDir), so creating one is admin-only.
    requireAdmin(req);
    return projects.create(req.body as ProjectInput, req.authUser!);
  });

  app.get("/api/v1/projects/:id", async (req) => {
    const { id } = req.params as { id: string };
    const myRole = await auth.requireProjectRole(req.authUser!, id, "viewer");
    const project = await projects.get(id);
    return { ...project, myRole };
  });

  app.patch("/api/v1/projects/:id", async (req) => {
    const { id } = req.params as { id: string };
    await auth.requireProjectRole(req.authUser!, id, "maintainer");
    const body = (req.body ?? {}) as Partial<ProjectInput>;
    requireAdminForHostFields(req, body, await projects.get(id));
    return projects.update(id, body);
  });

  app.delete("/api/v1/projects/:id", async (req) => {
    const { id } = req.params as { id: string };
    await auth.requireProjectRole(req.authUser!, id, "owner");
    await pipeline.stopProjectTasks(id);
    await projects.delete(id);
    return { ok: true };
  });

  app.get("/api/v1/projects/:id/members", async (req) => {
    const { id } = req.params as { id: string };
    await auth.requireProjectRole(req.authUser!, id, "viewer");
    return projects.listMembers(id);
  });

  app.put("/api/v1/projects/:id/members/:userId", async (req) => {
    const { id, userId } = req.params as { id: string; userId: string };
    await auth.requireProjectRole(req.authUser!, id, "owner");
    const { role } = req.body as { role: ProjectRole };
    if (!["viewer", "contributor", "maintainer", "owner"].includes(role)) {
      throw badRequest(`Invalid project role: "${String(role)}"`);
    }
    await projects.upsertMember(id, userId, role);
    return { ok: true };
  });

  app.delete("/api/v1/projects/:id/members/:userId", async (req) => {
    const { id, userId } = req.params as { id: string; userId: string };
    await auth.requireProjectRole(req.authUser!, id, "owner");
    await projects.removeMember(id, userId);
    return { ok: true };
  });

  // --- Glossary (Global & Project) ---
  app.get("/api/v1/glossary", async () => knowledge.listGlossary(null));

  // Global terms are injected into every project's prompts, so only admins may write them.
  app.post("/api/v1/glossary", async (req) => {
    requireAdmin(req);
    const body = req.body as { term: string; definition: string; aliases?: string[] };
    return knowledge.createGlossaryTerm({ projectId: null, ...body, userId: req.authUser!.id });
  });

  app.patch("/api/v1/glossary/:id", async (req) => {
    const { id } = req.params as { id: string };
    const existing = await knowledge.getGlossaryTerm(id);
    if (existing.projectId) {
      await auth.requireProjectRole(req.authUser!, existing.projectId, "contributor");
    } else {
      requireAdmin(req);
    }
    const body = req.body as Partial<{ term: string; definition: string; aliases: string[] }>;
    return knowledge.updateGlossaryTerm(id, body, req.authUser!.id);
  });

  app.delete("/api/v1/glossary/:id", async (req) => {
    const { id } = req.params as { id: string };
    const existing = await knowledge.getGlossaryTerm(id);
    if (existing.projectId) {
      await auth.requireProjectRole(req.authUser!, existing.projectId, "contributor");
    } else {
      requireAdmin(req);
    }
    await knowledge.deleteGlossaryTerm(id);
    return { ok: true };
  });

  app.get("/api/v1/projects/:id/glossary", async (req) => {
    const { id } = req.params as { id: string };
    await auth.requireProjectRole(req.authUser!, id, "viewer");
    const includeGlobal = (req.query as { includeGlobal?: string }).includeGlobal === "true";
    return knowledge.listGlossary(id, includeGlobal);
  });

  app.post("/api/v1/projects/:id/glossary", async (req) => {
    const { id } = req.params as { id: string };
    await auth.requireProjectRole(req.authUser!, id, "contributor");
    const body = req.body as { term: string; definition: string; aliases?: string[] };
    return knowledge.createGlossaryTerm({ projectId: id, ...body, userId: req.authUser!.id });
  });

  // --- ADRs ---
  app.get("/api/v1/projects/:id/adrs", async (req) => {
    const { id } = req.params as { id: string };
    await auth.requireProjectRole(req.authUser!, id, "viewer");
    return knowledge.listAdrs(id);
  });

  app.post("/api/v1/projects/:id/adrs", async (req) => {
    const { id } = req.params as { id: string };
    await auth.requireProjectRole(req.authUser!, id, "contributor");
    const body = req.body as { title: string; status?: AdrStatus; contextMd?: string; decisionMd?: string; consequencesMd?: string };
    return knowledge.createAdr({ projectId: id, ...body, userId: req.authUser!.id });
  });

  app.patch("/api/v1/adrs/:id", async (req) => {
    const { id } = req.params as { id: string };
    const existing = await knowledge.getAdr(id);
    await auth.requireProjectRole(req.authUser!, existing.projectId, "contributor");
    const body = req.body as Partial<{ title: string; status: AdrStatus; contextMd: string; decisionMd: string; consequencesMd: string }>;
    return knowledge.updateAdr(id, body);
  });

  app.delete("/api/v1/adrs/:id", async (req) => {
    const { id } = req.params as { id: string };
    const existing = await knowledge.getAdr(id);
    await auth.requireProjectRole(req.authUser!, existing.projectId, "contributor");
    await knowledge.deleteAdr(id);
    return { ok: true };
  });

  // --- Retrospectives ---
  app.get("/api/v1/projects/:id/retros", async (req) => {
    const { id } = req.params as { id: string };
    await auth.requireProjectRole(req.authUser!, id, "viewer");
    return knowledge.listRetros(id);
  });

  app.delete("/api/v1/retros/:id", async (req) => {
    const { id } = req.params as { id: string };
    const existing = await knowledge.getRetro(id);
    await auth.requireProjectRole(req.authUser!, existing.projectId, "contributor");
    await knowledge.deleteRetro(id);
    return { ok: true };
  });

  // --- Tasks, Subtasks & 9-Step Wizard ---
  app.get("/api/v1/projects/:id/tasks", async (req) => {
    const { id } = req.params as { id: string };
    await auth.requireProjectRole(req.authUser!, id, "viewer");
    return tasks.listBoard(id);
  });

  app.post("/api/v1/projects/:id/tasks", async (req) => {
    const { id } = req.params as { id: string };
    await auth.requireProjectRole(req.authUser!, id, "contributor");
    const body = req.body as {
      parentId?: string | null;
      title: string;
      type?: TaskType;
      priority?: TaskPriority;
      labels?: string[];
      baseBranch?: string | null;
      extraFiles?: string[];
      todoMd?: string;
      specMd?: string;
      acceptanceCriteria?: string[];
      blockedBy?: string[];
      wizardStep?: number;
      status?: TaskStatus;
    };
    // Same rule as /move: a new task cannot start in a pipeline-owned stage (would skip review/merge gate).
    if (body.status !== undefined && !USER_MOVE_STATUSES.includes(body.status)) {
      throw badRequest(`Tasks can only be created as ${USER_MOVE_STATUSES.join(" or ")} (got "${String(body.status)}")`);
    }
    return tasks.create({ ...body, projectId: id, createdBy: req.authUser!.id });
  });

  app.get("/api/v1/tasks/:id", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "viewer");
    return task;
  });

  app.patch("/api/v1/tasks/:id", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "contributor");
    // Only user-editable fields: status/paused have dedicated endpoints, and branch, worktree and merge
    // fields are owned by the pipeline (a client-set worktreePath would redirect agent writes on the host).
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    for (const key of USER_EDITABLE_TASK_FIELDS) {
      if (body[key] !== undefined) patch[key] = body[key];
    }
    return tasks.update(id, patch, req.authUser!.username);
  });

  app.delete("/api/v1/tasks/:id", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "contributor");
    await pipeline.stopAndCleanupTask(id);
    await tasks.delete(id);
    return { ok: true };
  });

  app.delete("/api/v1/tasks/:id/subtasks", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "contributor");
    requireDraft(task);
    await tasks.clearSubtasks(id);
    return tasks.get(id);
  });

  app.get("/api/v1/tasks/:id/chats", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "viewer");
    return tasks.listChats(id);
  });

  app.get("/api/v1/tasks/:id/events", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "viewer");
    return tasks.listEvents(id);
  });

  app.get("/api/v1/tasks/:id/runs", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "viewer");
    return db.query(`select * from runs where task_id = $1 order by started_at desc limit 30`, [id]);
  });

  // Wizard Steps 3, 4, 5, 7
  app.post("/api/v1/tasks/:id/wizard/grill", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "contributor");
    requireDraft(task);
    const { message } = (req.body as { message?: string }) ?? {};
    return wizard.grillChat(id, message);
  });

  app.post("/api/v1/tasks/:id/wizard/finalize-grill", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "contributor");
    requireDraft(task);
    return wizard.finalizeGrill(id);
  });

  app.post("/api/v1/tasks/:id/wizard/to-spec", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "contributor");
    requireDraft(task);
    return wizard.generateSpec(id);
  });

  app.post("/api/v1/tasks/:id/wizard/to-tickets", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "contributor");
    requireDraft(task);
    return wizard.generateTickets(id);
  });

  // Task workflow controls
  app.post("/api/v1/tasks/:id/move", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "contributor");
    const { status } = req.body as { status: TaskStatus };
    if (!status || !USER_MOVE_STATUSES.includes(status)) {
      throw badRequest(`Tasks can only be moved to ${USER_MOVE_STATUSES.join(" or ")} (got "${String(status)}")`);
    }
    return tasks.update(id, { status, paused: false }, req.authUser!.username);
  });

  app.post("/api/v1/tasks/:id/pause", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "contributor");
    return pipeline.pauseTask(id, req.authUser!.username);
  });

  app.post("/api/v1/tasks/:id/resume", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "contributor");
    return pipeline.resumeTask(id, req.authUser!.username);
  });

  app.post("/api/v1/tasks/:id/cancel", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "contributor");
    return pipeline.cancelTask(id, req.authUser!.username);
  });

  app.post("/api/v1/tasks/:id/approve-merge", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "maintainer");
    return pipeline.approveMerge(id, req.authUser!.username);
  });

  app.post("/api/v1/tasks/:id/request-changes", async (req) => {
    const { id } = req.params as { id: string };
    const task = await tasks.get(id);
    await auth.requireProjectRole(req.authUser!, task.projectId, "contributor");
    const { feedback } = req.body as { feedback: string };
    if (!feedback?.trim()) throw badRequest("feedback is required");
    return pipeline.requestChangesFromCompleted(id, feedback.trim(), req.authUser!);
  });

  // --- Dashboards, Sandbox, Runs (Trajectory) & Skills ---
  app.get("/api/v1/sandbox/status", async () => {
    return detectSandbox(sandboxConfig, { cacheDir: sandboxCacheDir });
  });

  app.get("/api/v1/runs", async (req) => {
    const allowed = await auth.accessibleProjectIds(req.authUser!);
    const projectFilter = (req.query as { projectId?: string }).projectId ?? null;
    const rows = await db.query<Record<string, unknown>>(
      `select r.*, t.code as task_code, t.title as task_title, t.feature_branch, p.name as project_name
       from runs r
       join tasks t on t.id = r.task_id
       join projects p on p.id = r.project_id
       where ($1::text[] is null or r.project_id = any($1::text[]))
         and ($2::text is null or r.project_id = $2::text)
       order by r.started_at desc limit 100`,
      [allowed === "all" ? null : [...allowed], projectFilter],
    );
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      projectName: String(r.project_name),
      taskId: String(r.task_id),
      taskCode: String(r.task_code),
      taskTitle: String(r.task_title),
      subtaskId: (r.subtask_id as string | null) ?? null,
      branch: (r.feature_branch as string | null) ?? null,
      stage: String(r.stage),
      status: String(r.status),
      stepIndex: Number(r.step_index ?? 0),
      error: (r.error as string | null) ?? null,
      startedAt: iso(r.started_at),
      finishedAt: isoOrNull(r.finished_at),
    }));
  });

  app.get("/api/v1/runs/:id", async (req) => {
    const { id } = req.params as { id: string };
    const r = await db.one<Record<string, unknown>>(
      `select r.*, t.code as task_code, t.title as task_title, t.feature_branch, p.name as project_name
       from runs r
       join tasks t on t.id = r.task_id
       join projects p on p.id = r.project_id
       where r.id = $1`,
      [id],
    );
    if (!r) throw notFound("Run not found");
    await auth.requireProjectRole(req.authUser!, String(r.project_id), "viewer");

    const checkpoints = await db.query<Record<string, unknown>>(
      `select * from run_checkpoints where run_id = $1 order by step_index asc, created_at asc`,
      [id],
    );

    const transcript: Array<Record<string, unknown>> = [];
    const tPath = r.transcript_path as string | null;
    if (tPath && existsSync(tPath)) {
      for (const line of readFileSync(tPath, "utf8").split(/\r?\n/).filter(Boolean)) {
        try {
          transcript.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          /* skip only this line: the last one is cut when the server dies while writing */
        }
      }
    }

    return {
      id: String(r.id),
      projectId: String(r.project_id),
      projectName: String(r.project_name),
      taskId: String(r.task_id),
      taskCode: String(r.task_code),
      taskTitle: String(r.task_title),
      subtaskId: (r.subtask_id as string | null) ?? null,
      branch: (r.feature_branch as string | null) ?? null,
      stage: String(r.stage),
      status: String(r.status),
      stepIndex: Number(r.step_index ?? 0),
      error: (r.error as string | null) ?? null,
      startedAt: iso(r.started_at),
      finishedAt: isoOrNull(r.finished_at),
      checkpoints: checkpoints.map((c) => ({
        id: String(c.id),
        stepIndex: Number(c.step_index),
        kind: String(c.kind),
        toolName: (c.tool_name as string | null) ?? null,
        replaySafe: Boolean(c.replay_safe),
        payload: json<Record<string, unknown>>(c.payload, {}),
        createdAt: iso(c.created_at),
      })),
      transcript,
    };
  });

  app.get("/api/v1/runs/:id/diff", async (req) => {
    const { id } = req.params as { id: string };
    const r = await db.one<{ project_id: string; task_id: string }>(`select project_id, task_id from runs where id = $1`, [id]);
    if (!r) return { available: false, branch: null, stat: "", diff: "" };
    await auth.requireProjectRole(req.authUser!, r.project_id, "viewer");
    const task = await tasks.get(r.task_id);
    const project = await projects.get(r.project_id);
    const workDir = task.worktreePath && existsSync(task.worktreePath) ? task.worktreePath : project.workingDir;
    const baseBranch = task.baseBranch || project.mainBranch;
    const [stat, diff] = await Promise.all([diffStat(workDir, baseBranch), branchDiff(workDir, baseBranch, 32_000)]);
    return { available: Boolean(diff || stat), branch: task.featureBranch ?? baseBranch, stat, diff };
  });

  app.post("/api/v1/runs/:id/cancel", async (req) => {
    const { id } = req.params as { id: string };
    const r = await db.one<{ project_id: string; task_id: string; status: string }>(
      `select project_id, task_id, status from runs where id = $1`,
      [id],
    );
    if (!r) throw notFound("Run not found");
    await auth.requireProjectRole(req.authUser!, r.project_id, "contributor");
    // Cancelling cancels the whole task: an old, finished run must not stop the work in progress.
    if (r.status !== "running") throw conflict(`Run is not running (status=${r.status})`);
    await pipeline.cancelTask(r.task_id, req.authUser!.username);
    return { ok: true };
  });

  app.get("/api/v1/dashboards/overview", async (req) => {
    const rawMins = Number((req.query as { minutes?: string }).minutes);
    const mins = Number.isFinite(rawMins) ? Math.min(1440, Math.max(5, Math.floor(rawMins))) : 120;
    const allowed = await auth.accessibleProjectIds(req.authUser!);
    return metrics.getOverview(mins, allowed);
  });

  app.get("/api/v1/skills", async () => skills.list());

  // --- SSE (ACL-filtered per user) ---
  /** End functions of the open SSE streams, so close() can terminate them before app.close(). */
  const sseStreams = new Set<() => void>();
  app.get("/api/v1/events", async (req, reply) => {
    const user = req.authUser!;
    let allowed = await auth.accessibleProjectIds(user);
    const sessionId = req.isApiKey ? null : (req.cookies[SESSION_COOKIE] ?? null);
    const bearer = req.isApiKey ? (req.headers.authorization ?? "").slice(7).trim() : null;

    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });

    let closed = false;
    let ping: ReturnType<typeof setInterval> | null = null;
    let recheck: ReturnType<typeof setInterval> | null = null;
    let unsub: (() => void) | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      sseStreams.delete(endStream);
      if (ping) {
        clearInterval(ping);
        ping = null;
      }
      if (recheck) {
        clearInterval(recheck);
        recheck = null;
      }
      unsub?.();
      unsub = null;
    };
    /** Ends this stream from the server side (shutdown): a hijacked reply is never closed by Fastify. */
    const endStream = () => {
      cleanup();
      if (!reply.raw.writableEnded) reply.raw.end();
      reply.raw.socket?.destroy();
    };
    sseStreams.add(endStream);

    const safeWrite = (chunk: string) => {
      if (closed || reply.raw.writableEnded || reply.raw.destroyed) {
        cleanup();
        return;
      }
      try {
        reply.raw.write(chunk);
      } catch {
        cleanup();
      }
    };

    safeWrite(`event: hello\ndata: ${JSON.stringify({ user: user.username, ts: new Date().toISOString() })}\n\n`);

    unsub = events.subscribe((ev) => {
      if (allowed !== "all" && ev.projectId && !allowed.has(ev.projectId)) return;
      safeWrite(`event: forge\ndata: ${JSON.stringify(ev)}\n\n`);
    });

    ping = setInterval(() => {
      safeWrite(`: ping\n\n`);
    }, 25_000);

    // The stream outlives the request: re-check the session and project ACL so logout, disabled users
    // and revoked memberships stop receiving events within seconds instead of at reconnect.
    recheck = setInterval(() => {
      void (async () => {
        try {
          const current = sessionId
            ? (await auth.getSession(sessionId))?.user ?? null
            : bearer
              ? await auth.authenticateApiKey(bearer)
              : null;
          if (!current) {
            cleanup();
            reply.raw.end();
            return;
          }
          allowed = await auth.accessibleProjectIds(current);
        } catch {
          /* keep the previous ACL on transient DB errors */
        }
      })();
    }, SSE_ACL_RECHECK_MS);

    req.raw.on("close", cleanup);
    reply.raw.on("close", cleanup);
    reply.raw.on("error", cleanup);
  });

  // --- Static Web SPA (production) ---
  if (existsSync(config.webDir)) {
    await app.register(fastifyStatic, { root: config.webDir, prefix: "/" });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.status(404).send({ error: "NOT_FOUND" });
      return reply.sendFile("index.html", resolve(config.webDir));
    });
  }

  return {
    app,
    db,
    auth,
    llm,
    projects,
    knowledge,
    tasks,
    wizard,
    pipeline,
    metrics,
    events,
    skills,
    async close() {
      unsubTokens();
      metrics.stop();
      pipeline.stop();
      llm.stopPolling();
      // Open SSE streams would keep app.close() waiting forever (one per browser tab with the UI open).
      for (const end of [...sseStreams]) end();
      await app.close();
      await db.close();
    },
  };
}
