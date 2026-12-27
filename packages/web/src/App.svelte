<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import Icon from "./components/Icon.svelte";
  import TaskDetailModal from "./components/TaskDetailModal.svelte";
  import TaskWizardModal from "./components/TaskWizardModal.svelte";
  import { api, setCsrfToken } from "./lib/api.ts";
  import { i18n } from "./lib/i18n.svelte.ts";
  import { themeStore } from "./lib/theme.svelte.ts";
  import type { Project, Task, User } from "./lib/types.ts";
  import DashboardsView from "./views/DashboardsView.svelte";
  import KanbanView from "./views/KanbanView.svelte";
  import KnowledgeView from "./views/KnowledgeView.svelte";
  import LoginView from "./views/LoginView.svelte";
  import RunsView from "./views/RunsView.svelte";
  import SettingsView from "./views/SettingsView.svelte";

  type NavPage =
    | "kanban"
    | "runs"
    | "glossary"
    | "adrs"
    | "retros"
    | "dashboards"
    | "projects"
    | "llm"
    | "users";

  let loading = $state(true);
  let needsSetup = $state(false);
  let user = $state<User | null>(null);
  let page = $state<NavPage>("kanban");
  let projects = $state<Project[]>([]);
  let activeProjectId = $state<string>("");
  let tasks = $state<Task[]>([]);
  let sseLive = $state(false);
  let liveTick = $state(0);
  let wizardOpen = $state(false);
  let selectedTaskId = $state<string | null>(null);
  let streamContent = $state("");
  let streamReasoning = $state("");
  /** Draft task currently driven by the wizard: only its `wizard:*` LLM tokens are streamed into the modal. */
  let wizardTaskId = $state<string | null>(null);

  /** True between a tool call and the next model tokens (the wizard grill reading the repo). */
  let streamUsingTools = $state(false);

  function resetStream() {
    streamContent = "";
    streamReasoning = "";
    streamUsingTools = false;
  }

  let es: EventSource | null = null;
  let activeProject = $derived(
    projects.find((p) => p.id === activeProjectId) ?? null,
  );
  let userInitials = $derived(
    (user?.displayName || user?.username || "?")
      .split(/\s+/)
      .map((w) => w[0]?.toUpperCase() ?? "")
      .join("")
      .slice(0, 2),
  );

  async function initAuth() {
    loading = true;
    try {
      const st = await api<{
        needsSetup: boolean;
        user: User | null;
        csrfToken: string | null;
      }>("/api/v1/auth/status");
      needsSetup = st.needsSetup;
      user = st.user;
      setCsrfToken(st.csrfToken);
      if (user) {
        await loadProjects();
        connectSse();
      }
    } finally {
      loading = false;
    }
  }

  async function loadProjects() {
    projects = await api<Project[]>("/api/v1/projects");
    if (!activeProjectId && projects.length > 0) {
      activeProjectId = projects[0]!.id;
    } else if (
      activeProjectId &&
      !projects.some((p) => p.id === activeProjectId)
    ) {
      activeProjectId = projects[0]?.id ?? "";
    }
    if (activeProjectId) await loadTasks();
  }

  async function loadTasks() {
    if (!activeProjectId) {
      tasks = [];
      return;
    }
    const projectId = activeProjectId;
    const list = await api<Task[]>(`/api/v1/projects/${projectId}/tasks`);
    // Another project may have been selected meanwhile: its board must not show these tasks.
    if (projectId === activeProjectId) tasks = list;
  }

  // A running pipeline emits bursts of task.* events; coalesce them into one board reload.
  let reloadTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleTaskReload() {
    if (reloadTimer) return;
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      void loadTasks();
    }, 400);
  }

  function connectSse() {
    es?.close();
    es = new EventSource("/api/v1/events");
    let missedEvents = false;
    es.addEventListener("hello", () => {
      sseLive = true;
      // Events sent while the stream was down are lost: catch up with one reload.
      if (missedEvents) scheduleTaskReload();
      missedEvents = false;
    });
    es.addEventListener("forge", (ev) => {
      try {
        const parsed = JSON.parse((ev as MessageEvent).data) as {
          type: string;
          projectId?: string;
          data?: Record<string, unknown>;
        };
        if (parsed.type === "llm.token" && parsed.data) {
          // Ignore tokens from background pipeline runs, other tasks or other users' wizards
          if (
            !wizardOpen ||
            !wizardTaskId ||
            String(parsed.data.taskId ?? "") !== wizardTaskId ||
            !String(parsed.data.purpose ?? "").startsWith("wizard:")
          ) {
            return;
          }
          const delta = String(parsed.data.delta ?? "");
          const kind = String(parsed.data.kind ?? "content");
          // A tool call ends the current model round: the next tokens belong to a new answer, so the
          // bubble restarts instead of gluing the intermediate "I'll read X" text to the final reply.
          if (kind === "tool_call") {
            streamUsingTools = true;
            return;
          }
          if (streamUsingTools) {
            streamUsingTools = false;
            streamContent = "";
            streamReasoning = "";
          }
          if (kind === "reasoning") {
            streamReasoning += delta;
          } else if (kind === "content") {
            streamContent += delta;
          }
        } else if (
          parsed.type.startsWith("task.") &&
          (!parsed.projectId || parsed.projectId === activeProjectId)
        ) {
          scheduleTaskReload();
        } else if (parsed.type.startsWith("run.")) {
          liveTick++;
        } else if (parsed.type === "project.updated") {
          void loadProjects();
        }
      } catch {}
    });
    es.onerror = () => {
      sseLive = false;
      missedEvents = true;
    };
  }

  async function logout() {
    try {
      await api("/api/v1/auth/logout", { method: "POST", body: {} });
    } finally {
      es?.close();
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = null;
      // The next user of this tab must not see the data of the previous one.
      projects = [];
      tasks = [];
      activeProjectId = "";
      selectedTaskId = null;
      wizardOpen = false;
      wizardTaskId = null;
      page = "kanban";
      resetStream();
      user = null;
      setCsrfToken(null);
    }
  }

  onMount(initAuth);
  onDestroy(() => {
    es?.close();
    if (reloadTimer) clearTimeout(reloadTimer);
  });
</script>

{#if loading}
  <div class="loading-state" role="status" style="min-height:100vh;">
    <span class="spinner" aria-hidden="true"></span>
    <span>Loading Private Forge…</span>
  </div>
{:else if !user}
  <LoginView
    {needsSetup}
    onAuthenticated={async (u) => {
      user = u;
      needsSetup = false;
      await loadProjects();
      connectSse();
    }}
  />
{:else}
  <a class="skip-link" href="#main-content">Skip to main content</a>
  <div class="shell">
    <aside class="sidebar" aria-label="Primary navigation">
      <div class="brand-row">
        <span class="brand-mark"><Icon name="sparkle" size={14} /></span>
        <span class="brand-name">{i18n.t("app.title")}</span>
      </div>

      <div class="proj-picker">
        <label class="field">
          Project
          <select bind:value={activeProjectId} onchange={() => loadTasks()}>
            {#if projects.length === 0}
              <option value="">No projects yet</option>
            {/if}
            {#each projects as p}
              <option value={p.id}>{p.name} ({p.codePrefix})</option>
            {/each}
          </select>
        </label>
      </div>

      <nav class="nav-list" aria-label="Primary navigation">
        <div class="nav-group">{i18n.t("nav.group.workspace")}</div>
        <button
          class:active={page === "kanban"}
          aria-current={page === "kanban" ? "page" : undefined}
          onclick={() => (page = "kanban")}
        >
          <Icon name="kanban" size={14} />
          {i18n.t("nav.kanban")}
        </button>
        <button
          class:active={page === "runs"}
          aria-current={page === "runs" ? "page" : undefined}
          onclick={() => (page = "runs")}
        >
          <Icon name="trajectory" size={14} />
          {i18n.t("nav.runs")}
        </button>
        <button
          class:active={page === "dashboards"}
          aria-current={page === "dashboards" ? "page" : undefined}
          onclick={() => (page = "dashboards")}
        >
          <Icon name="dashboard" size={14} />
          {i18n.t("nav.dashboards")}
        </button>

        <div class="nav-group">{i18n.t("nav.group.knowledge")}</div>
        <button
          class:active={page === "glossary"}
          aria-current={page === "glossary" ? "page" : undefined}
          onclick={() => (page = "glossary")}
        >
          <Icon name="book" size={14} />
          {i18n.t("nav.glossary")}
        </button>
        <button
          class:active={page === "adrs"}
          aria-current={page === "adrs" ? "page" : undefined}
          onclick={() => (page = "adrs")}
        >
          <Icon name="adr" size={14} />
          {i18n.t("nav.adrs")}
        </button>
        <button
          class:active={page === "retros"}
          aria-current={page === "retros" ? "page" : undefined}
          onclick={() => (page = "retros")}
        >
          <Icon name="retro" size={14} />
          {i18n.t("nav.retros")}
        </button>

        <div class="nav-group">{i18n.t("nav.group.settings")}</div>
        <button
          class:active={page === "projects"}
          aria-current={page === "projects" ? "page" : undefined}
          onclick={() => (page = "projects")}
        >
          <Icon name="folder" size={14} />
          {i18n.t("nav.projects")}
        </button>
        <button
          class:active={page === "llm"}
          aria-current={page === "llm" ? "page" : undefined}
          onclick={() => (page = "llm")}
        >
          <Icon name="cpu" size={14} />
          {i18n.t("nav.llm")}
        </button>
        {#if user.role === "admin"}
          <button
            class:active={page === "users"}
            aria-current={page === "users" ? "page" : undefined}
            onclick={() => (page = "users")}
          >
            <Icon name="users" size={14} />
            {i18n.t("nav.users")}
          </button>
        {/if}
      </nav>

      <div class="side-foot">
        <div class="foot-controls">
          <span
            class="sse-pill"
            class:live={sseLive}
            title={sseLive
              ? "Server-Sent Events connected"
              : "Reconnecting to server"}
          >
            <span class="dot"></span>
            {sseLive ? i18n.t("status.live") : i18n.t("status.offline")}
          </span>
          <div style="display:flex;gap:4px;">
            <button
              class="sm icon-btn"
              onclick={() => themeStore.toggle()}
              aria-label="Toggle color theme"
              title="Toggle theme"
            >
              <Icon
                name={themeStore.current === "dark" ? "sun" : "moon"}
                size={14}
              />
            </button>
            <button
              class="sm"
              onclick={() => i18n.setLang(i18n.lang === "en" ? "it" : "en")}
              aria-label="Switch language"
            >
              <Icon name="globe" size={12} />
              {i18n.lang.toUpperCase()}
            </button>
          </div>
        </div>
        <div class="user-row">
          <div class="user-chip">
            <span class="avatar" aria-hidden="true">{userInitials}</span>
            <div class="user-meta">
              <span class="user-name">{user.displayName}</span>
              <span class="user-role">{user.role}</span>
            </div>
          </div>
          <button
            class="sm ghost icon-btn"
            onclick={logout}
            aria-label={i18n.t("action.logout")}
            title={i18n.t("action.logout")}
          >
            <Icon name="logout" size={14} />
          </button>
        </div>
      </div>
    </aside>

    <main id="main-content" class="content">
      {#if page === "kanban"}
        {#if activeProject}
          <KanbanView
            project={activeProject}
            {tasks}
            onOpenWizard={() => {
              resetStream();
              wizardTaskId = null;
              wizardOpen = true;
            }}
            onOpenTask={(id) => (selectedTaskId = id)}
            onReload={loadTasks}
          />
        {:else}
          <div class="empty-state">
            <Icon name="folder" size={28} />
            <strong>No project selected</strong>
            <span
              >Create your first project to start using the Kanban board.</span
            >
            <button
              class="primary"
              style="margin-top:8px;"
              onclick={() => (page = "projects")}
            >
              <Icon name="plus" size={14} />
              {i18n.t("action.newProject")}
            </button>
          </div>
        {/if}
      {:else if page === "runs"}
        <RunsView project={activeProject} {liveTick} />
      {:else if page === "glossary" || page === "adrs" || page === "retros"}
        <KnowledgeView project={activeProject} initialTab={page} />
      {:else if page === "dashboards"}
        <DashboardsView />
      {:else}
        <SettingsView
          {user}
          {projects}
          initialTab={page}
          onProjectsChanged={loadProjects}
        />
      {/if}
    </main>
  </div>

  {#if wizardOpen && activeProject}
    <TaskWizardModal
      project={activeProject}
      {streamContent}
      {streamReasoning}
      {streamUsingTools}
      onResetStream={resetStream}
      onTaskBound={(id) => (wizardTaskId = id)}
      onClose={() => {
        wizardOpen = false;
        wizardTaskId = null;
      }}
      onCompleted={() => {
        wizardOpen = false;
        wizardTaskId = null;
        void loadTasks();
      }}
    />
  {/if}

  {#if selectedTaskId}
    <TaskDetailModal
      taskId={selectedTaskId}
      onClose={() => (selectedTaskId = null)}
      onSelectTask={(id) => (selectedTaskId = id)}
      onChanged={loadTasks}
    />
  {/if}
{/if}

<style>
  .shell {
    display: grid;
    grid-template-columns: 244px 1fr;
    min-height: 100vh;
  }
  .sidebar {
    background: var(--bg-surface);
    border-right: 1px solid var(--border-subtle);
    padding: var(--sp-4);
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
  }
  .brand-row {
    display: flex;
    align-items: center;
    gap: 10px;
    font-weight: 700;
    font-size: var(--text-base);
    letter-spacing: -0.02em;
  }
  .brand-mark {
    width: 26px;
    height: 26px;
    border-radius: 7px;
    background: var(--accent-soft);
    border: 1px solid var(--accent-line);
    color: var(--accent);
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .nav-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: 1;
  }
  .nav-group {
    font-size: var(--text-xs);
    font-weight: 600;
    color: var(--ink-3);
    padding: 12px 10px 4px;
  }
  .nav-group:first-child {
    padding-top: 2px;
  }
  .nav-list button {
    position: relative;
    justify-content: flex-start;
    gap: 9px;
    background: transparent;
    border-color: transparent;
    color: var(--ink-1);
    padding: 8px 10px;
    font-weight: 500;
  }
  .nav-list button:hover {
    background: var(--bg-subtle);
    color: var(--ink-0);
  }
  .nav-list button.active {
    background: var(--accent-soft);
    border-color: var(--accent-line);
    color: var(--accent);
    font-weight: 600;
  }
  .nav-list button.active::before {
    content: "";
    position: absolute;
    left: 0;
    top: 6px;
    bottom: 6px;
    width: 3px;
    border-radius: 0 3px 3px 0;
    background: var(--accent);
  }
  .side-foot {
    display: flex;
    flex-direction: column;
    gap: 10px;
    border-top: 1px solid var(--border-subtle);
    padding-top: var(--sp-3);
  }
  .foot-controls {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 6px;
  }
  .sse-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: var(--text-xs);
    color: var(--ink-2);
  }
  .sse-pill .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--warn);
  }
  .sse-pill.live .dot {
    background: var(--ok);
  }
  .user-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }
  .user-chip {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .avatar {
    width: 28px;
    height: 28px;
    border-radius: 50%;
    background: var(--bg-subtle);
    border: 1px solid var(--border-default);
    color: var(--ink-1);
    font-size: 0.7rem;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .user-meta {
    display: flex;
    flex-direction: column;
    min-width: 0;
    line-height: 1.25;
  }
  .user-name {
    font-size: var(--text-xs);
    font-weight: 600;
    color: var(--ink-0);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .user-role {
    font-size: 0.68rem;
    color: var(--ink-3);
    text-transform: capitalize;
  }
  .content {
    padding: var(--sp-5) var(--sp-6);
    min-width: 0;
    display: flex;
    flex-direction: column;
    min-height: 100vh;
  }

  @media (max-width: 820px) {
    .shell {
      /* minmax(0, …): the nowrap nav row must scroll, not widen the page. */
      grid-template-columns: minmax(0, 1fr);
    }
    .sidebar {
      border-right: 0;
      border-bottom: 1px solid var(--border-subtle);
      gap: var(--sp-3);
    }
    /* One scrollable row of destinations instead of three wrapped rows above the content. */
    .nav-list {
      flex-direction: row;
      flex-wrap: nowrap;
      overflow-x: auto;
      gap: 4px;
      margin: 0 calc(-1 * var(--sp-4));
      padding: 0 var(--sp-4) 2px;
      scrollbar-width: none;
    }
    .nav-list::-webkit-scrollbar {
      display: none;
    }
    .nav-list button {
      flex: 0 0 auto;
      white-space: nowrap;
    }
    .side-foot {
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
      gap: var(--sp-3);
    }
    .user-meta {
      display: none;
    }
    .nav-group {
      display: none;
    }
    .nav-list button.active::before {
      display: none;
    }
    .content {
      padding: var(--sp-4);
      min-height: auto;
    }
  }
</style>
