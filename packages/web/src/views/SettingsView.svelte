<script lang="ts">
  import { untrack } from "svelte";
  import Icon from "../components/Icon.svelte";
  import { api } from "../lib/api.ts";
  import { i18n } from "../lib/i18n.svelte.ts";
  import { modalDialog } from "../lib/modal.ts";
  import type { LlmEndpoint, MergePolicy, Project, User } from "../lib/types.ts";

  let {
    user,
    projects,
    initialTab = "projects",
    onProjectsChanged,
  }: {
    user: User;
    projects: Project[];
    initialTab?: "projects" | "llm" | "users";
    onProjectsChanged: () => void;
  } = $props();

  let tab = $state<"projects" | "llm" | "users">("projects");
  let users = $state<User[]>([]);
  let endpoints = $state<LlmEndpoint[]>([]);
  let members = $state<Array<{ userId: string; username: string; displayName: string; role: string }>>([]);
  let aclProjectId = $state<string>("");
  let aclUserId = $state("");
  let aclRole = $state("contributor");
  let busy = $state(false);
  let error = $state("");
  let okMsg = $state("");

  // --- Project Modal State ---
  let projModalOpen = $state(false);
  let editProjId = $state<string | null>(null);
  let pName = $state("");
  let pPrefix = $state("");
  let pDesc = $state("");
  let pWorkDir = $state("");
  let pRemoteUrl = $state("");
  let pMainBranch = $state("main");
  let pFeaturePrefix = $state("feature-");
  let pMergeTarget = $state<MergePolicy["target"]>("local");
  let pMergeStrategy = $state<MergePolicy["strategy"]>("merge");
  let pMergeApproval = $state<MergePolicy["approval"]>("human");
  let pDeleteBranch = $state(true);
  let pDocType = $state<"folder" | "hive">("folder");
  let pDocsFolder = $state("");
  let pHiveUrl = $state("");
  let pHiveSlug = $state("");
  let pHiveKey = $state("");
  let pLlmEndpointId = $state("");

  // --- LLM Modal State ---
  let llmModalOpen = $state(false);
  let editLlmId = $state<string | null>(null);
  let lName = $state("");
  let lKind = $state<LlmEndpoint["kind"]>("llamacpp");
  let lUrl = $state("http://localhost:8000");
  let lApiKey = $state("");
  let lModelId = $state("");
  let lConcurrency = $state<number | null>(null);
  let lReasoningEffort = $state<"low" | "medium" | "xhigh">("medium");
  let lMaxTokens = $state(8192);
  let lIsDefault = $state(false);
  let lEnabled = $state(true);

  // --- User Modal State ---
  let userModalOpen = $state(false);
  let editUserId = $state<string | null>(null);
  let uName = $state("");
  let uDisplay = $state("");
  let uPass = $state("");
  let uRole = $state<"member" | "admin">("member");
  let uActive = $state(true);

  async function load() {
    error = "";
    try {
      const [u, eps] = await Promise.all([api<User[]>("/api/v1/users"), api<LlmEndpoint[]>("/api/v1/llm/endpoints")]);
      users = u;
      endpoints = eps;
      if (!projects.some((p) => p.id === aclProjectId)) aclProjectId = projects[0]?.id ?? "";
      if (aclProjectId) {
        members = await api(`/api/v1/projects/${aclProjectId}/members`);
      } else {
        members = [];
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  // Also runs when a project is created or deleted, so the ACL section follows the list.
  $effect(() => {
    projects;
    untrack(() => void load());
  });
  $effect(() => {
    tab = initialTab;
  });

  // --- Project CRUD ---
  function openCreateProject() {
    error = "";
    editProjId = null;
    pName = "";
    pPrefix = "";
    pDesc = "";
    pWorkDir = "";
    pRemoteUrl = "";
    pMainBranch = "main";
    pFeaturePrefix = "feature-";
    pMergeTarget = "local";
    pMergeStrategy = "merge";
    pMergeApproval = "human";
    pDeleteBranch = true;
    pDocType = "folder";
    pDocsFolder = "";
    pHiveUrl = "";
    pHiveSlug = "";
    pHiveKey = "";
    pLlmEndpointId = "";
    projModalOpen = true;
  }

  function openEditProject(p: Project) {
    error = "";
    editProjId = p.id;
    pName = p.name;
    pPrefix = p.codePrefix;
    pDesc = p.description;
    pWorkDir = p.workingDir;
    pRemoteUrl = p.remoteUrl ?? "";
    pMainBranch = p.mainBranch;
    pFeaturePrefix = p.featurePrefix;
    pMergeTarget = p.mergePolicy.target;
    pMergeStrategy = p.mergePolicy.strategy;
    pMergeApproval = p.mergePolicy.approval;
    pDeleteBranch = p.mergePolicy.deleteBranch;
    pDocType = p.docSourceType;
    pDocsFolder = p.docsFolder ?? "";
    pHiveUrl = p.hiveConfig?.url ?? "";
    pHiveSlug = p.hiveConfig?.slug ?? "";
    pHiveKey = "";
    pLlmEndpointId = p.llmEndpointId ?? "";
    projModalOpen = true;
  }

  async function saveProject(e: Event) {
    e.preventDefault();
    error = "";
    okMsg = "";
    busy = true;
    try {
      const body: Record<string, unknown> = {
        name: pName,
        description: pDesc,
        workingDir: pWorkDir,
        remoteUrl: pRemoteUrl || null,
        mainBranch: pMainBranch || "main",
        featurePrefix: pFeaturePrefix || "feature-",
        mergePolicy: {
          target: pMergeTarget,
          strategy: pMergeStrategy,
          approval: pMergeApproval,
          deleteBranch: pDeleteBranch,
        },
        docsFolder: pDocType === "folder" ? pDocsFolder : null,
        hiveConfig:
          pDocType === "hive"
            ? { url: pHiveUrl, slug: pHiveSlug, ...(pHiveKey ? { apiKey: pHiveKey } : {}) }
            : null,
        llmEndpointId: pLlmEndpointId || null,
      };
      if (!editProjId && pPrefix.trim()) body.codePrefix = pPrefix.trim();

      if (editProjId) {
        await api(`/api/v1/projects/${editProjId}`, { method: "PATCH", body });
        okMsg = "Project updated.";
      } else {
        await api("/api/v1/projects", { method: "POST", body });
        okMsg = "Project created and git repository verified.";
      }
      projModalOpen = false;
      onProjectsChanged();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }

  async function deleteProject(p: Project) {
    if (!confirm(`Delete project "${p.name}" (${p.codePrefix}) and all its tasks, ADRs, and retrospectives?`)) return;
    error = "";
    try {
      await api(`/api/v1/projects/${p.id}`, { method: "DELETE" });
      okMsg = `Project "${p.name}" deleted.`;
      onProjectsChanged();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  async function assignMember(e: Event) {
    e.preventDefault();
    if (!aclProjectId || !aclUserId) return;
    error = "";
    try {
      await api(`/api/v1/projects/${aclProjectId}/members/${aclUserId}`, { method: "PUT", body: { role: aclRole } });
      members = await api(`/api/v1/projects/${aclProjectId}/members`);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  async function removeMember(userId: string) {
    error = "";
    try {
      await api(`/api/v1/projects/${aclProjectId}/members/${userId}`, { method: "DELETE" });
      members = await api(`/api/v1/projects/${aclProjectId}/members`);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  // --- LLM Server CRUD ---
  function openCreateLlm() {
    error = "";
    editLlmId = null;
    lName = "";
    lKind = "llamacpp";
    lUrl = "http://localhost:8000";
    lApiKey = "";
    lModelId = "";
    lConcurrency = null;
    lReasoningEffort = "medium";
    lMaxTokens = 8192;
    lIsDefault = endpoints.length === 0;
    lEnabled = true;
    llmModalOpen = true;
  }

  function openEditLlm(ep: LlmEndpoint) {
    error = "";
    editLlmId = ep.id;
    lName = ep.name;
    lKind = ep.kind;
    lUrl = ep.baseUrl;
    lApiKey = "";
    lModelId = ep.modelId ?? "";
    lConcurrency = ep.maxConcurrency || null;
    lReasoningEffort = ep.reasoningEffort ?? "medium";
    lMaxTokens = ep.maxTokens ?? 8192;
    lIsDefault = ep.isDefault;
    lEnabled = ep.enabled;
    llmModalOpen = true;
  }

  async function saveLlm(e: Event) {
    e.preventDefault();
    error = "";
    okMsg = "";
    busy = true;
    try {
      const body: Record<string, unknown> = {
        name: lName,
        kind: lKind,
        baseUrl: lUrl,
        modelId: lModelId.trim() || null,
        maxConcurrency: lConcurrency || null,
        reasoningEffort: lReasoningEffort,
        maxTokens: Number(lMaxTokens) || 8192,
        isDefault: lIsDefault,
        enabled: lEnabled,
      };
      if (lApiKey.trim()) body.apiKey = lApiKey.trim();

      if (editLlmId) {
        await api(`/api/v1/llm/endpoints/${editLlmId}`, { method: "PATCH", body });
        okMsg = "LLM server updated.";
      } else {
        await api("/api/v1/llm/endpoints", { method: "POST", body });
        okMsg = "LLM server added.";
      }
      llmModalOpen = false;
      await load();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }

  async function deleteLlm(ep: LlmEndpoint) {
    if (!confirm(`Delete LLM server "${ep.name}"?`)) return;
    error = "";
    try {
      await api(`/api/v1/llm/endpoints/${ep.id}`, { method: "DELETE" });
      okMsg = `LLM server "${ep.name}" deleted.`;
      await load();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  async function probeEndpoint(id: string) {
    error = "";
    try {
      await api(`/api/v1/llm/endpoints/${id}/probe`, { method: "POST", body: {} });
      await load();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  // --- User CRUD ---
  function openCreateUser() {
    error = "";
    editUserId = null;
    uName = "";
    uDisplay = "";
    uPass = "";
    uRole = "member";
    uActive = true;
    userModalOpen = true;
  }

  function openEditUser(u: User) {
    error = "";
    editUserId = u.id;
    uName = u.username;
    uDisplay = u.displayName;
    uPass = "";
    uRole = u.role;
    uActive = u.active;
    userModalOpen = true;
  }

  async function saveUser(e: Event) {
    e.preventDefault();
    error = "";
    okMsg = "";
    busy = true;
    try {
      if (editUserId) {
        const body: Record<string, unknown> = {
          displayName: uDisplay.trim() || uName,
          role: uRole,
          active: uActive,
        };
        if (uPass.trim()) body.password = uPass;
        await api(`/api/v1/users/${editUserId}`, { method: "PATCH", body });
        okMsg = "User updated.";
      } else {
        await api("/api/v1/users", {
          method: "POST",
          body: { username: uName, displayName: uDisplay.trim() || uName, password: uPass, role: uRole },
        });
        okMsg = "User created.";
      }
      userModalOpen = false;
      await load();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }

  async function deleteUser(u: User) {
    if (!confirm(`Delete user "@${u.username}"?`)) return;
    error = "";
    try {
      await api(`/api/v1/users/${u.id}`, { method: "DELETE" });
      okMsg = `User "@${u.username}" deleted.`;
      await load();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }
</script>

<section class="set-wrap">
  <header class="view-head">
    <h1>{i18n.t("settings.title")}</h1>
    <div class="tabs" role="tablist" aria-label="Settings sections">
      <button role="tab" aria-selected={tab === "projects"} class:active={tab === "projects"} onclick={() => (tab = "projects")}><Icon name="folder" size={14} /> {i18n.t("nav.projects")}</button>
      <button role="tab" aria-selected={tab === "llm"} class:active={tab === "llm"} onclick={() => (tab = "llm")}><Icon name="cpu" size={14} /> {i18n.t("nav.llm")}</button>
      {#if user.role === "admin"}
        <button role="tab" aria-selected={tab === "users"} class:active={tab === "users"} onclick={() => (tab = "users")}><Icon name="users" size={14} /> {i18n.t("nav.users")}</button>
      {/if}
    </div>
  </header>

  {#if error}<div class="error-banner" role="alert"><Icon name="alert" size={14} /> <span>{error}</span></div>{/if}
  {#if okMsg}<div class="ok-banner" role="status"><Icon name="check" size={14} /> <span>{okMsg}</span></div>{/if}

  {#if tab === "projects"}
    <div class="section-bar">
      <h2 class="h-title">Projects (<span class="tabular">{projects.length}</span>)</h2>
      {#if user.role === "admin"}
        <button class="primary" onclick={openCreateProject}><Icon name="plus" size={14} /> {i18n.t("action.newProject")}</button>
      {/if}
    </div>

    {#each projects as p (p.id)}
      <div class="card row-item">
        <div>
          <div class="row-wrap">
            <span class="badge accent">{p.codePrefix}</span>
            <strong>{p.name}</strong>
            <span class="badge">{p.docSourceType === "folder" ? "Docs Folder" : "HiveVault"}</span>
            <span class="badge info">{p.mergePolicy.target} ({p.mergePolicy.approval})</span>
          </div>
          <dl class="proj-meta">
            <dt>Working dir</dt>
            <dd title={p.workingDir}><code>{p.workingDir}</code></dd>
            <dt>Branch</dt>
            <dd><code>{p.mainBranch}</code> · prefix <code>{p.featurePrefix}</code></dd>
            {#if p.docSourceType === "folder"}
              <dt>Docs</dt>
              <dd title={p.docsFolder ?? ""}><code>{p.docsFolder}</code></dd>
            {:else}
              <dt>HiveVault</dt>
              <dd><code>{p.hiveConfig?.slug}</code></dd>
            {/if}
          </dl>
        </div>
        <div class="row-actions">
          <button class="sm" onclick={() => openEditProject(p)}><Icon name="edit" size={12} /> Edit</button>
          <button class="sm danger" onclick={() => deleteProject(p)}><Icon name="trash" size={12} /> Delete</button>
        </div>
      </div>
    {:else}
      <div class="empty-state">No projects yet. Click <strong>New Project</strong> to create one.</div>
    {/each}

    {#if projects.length > 0}
      <div class="card form-col mt-2">
        <div class="row-between">
          <h3 class="m-0">Project ACL (Members)</h3>
          <select bind:value={aclProjectId} onchange={() => load()} class="w-auto">
            {#each projects as p}<option value={p.id}>{p.name} ({p.codePrefix})</option>{/each}
          </select>
        </div>
        <form class="row-wrap" onsubmit={assignMember}>
          <select bind:value={aclUserId} class="grow">
            <option value="">Select user…</option>
            {#each users as u}<option value={u.id}>{u.displayName} (@{u.username})</option>{/each}
          </select>
          <select bind:value={aclRole} class="w-auto">
            <option value="viewer">viewer</option>
            <option value="contributor">contributor</option>
            <option value="maintainer">maintainer</option>
            <option value="owner">owner</option>
          </select>
          <button class="primary sm" type="submit">Assign Role</button>
        </form>
        {#each members as m}
          <div class="row-sub">
            <span><strong>{m.displayName}</strong> <span class="muted">@{m.username}</span></span>
            <div class="row-gap">
              <span class="badge">{m.role}</span>
              <button class="sm ghost" onclick={() => removeMember(m.userId)}>Remove</button>
            </div>
          </div>
        {/each}
      </div>
    {/if}

  {:else if tab === "llm"}
    <div class="section-bar">
      <h2 class="h-title">LLM Servers (<span class="tabular">{endpoints.length}</span>)</h2>
      {#if user.role === "admin"}
        <button class="primary" onclick={openCreateLlm}><Icon name="plus" size={14} /> {i18n.t("settings.addLlm")}</button>
      {/if}
    </div>

    {#each endpoints as ep (ep.id)}
      <div class="card row-item">
        <div>
          <div class="row-wrap">
            <strong>{ep.name}</strong>
            <span class="badge">{ep.kind}</span>
            {#if ep.isDefault}<span class="badge accent">Default</span>{/if}
            {#if !ep.enabled}<span class="badge warn">Disabled</span>{/if}
            <span class="badge" class:ok={ep.lastStatus === "ok"} class:danger={ep.lastStatus === "error"}>{ep.lastStatus}</span>
          </div>
          <div class="muted tabular mt-1">
            <code>{ep.baseUrl}</code> · Model: <code>{ep.modelId ?? "auto"}</code> ·
            Slots: <strong>{ep.detectedSlots}</strong>{ep.maxConcurrency ? ` (cap ${ep.maxConcurrency})` : ""} ·
            Reasoning: <code>{ep.reasoningEffort ?? "medium"}</code> ·
            Max tokens: <code>{ep.maxTokens ?? 8192}</code> ·
            Ctx: {ep.detectedCtx.toLocaleString()}
          </div>
        </div>
        <div class="row-actions">
          <button class="sm" onclick={() => probeEndpoint(ep.id)}><Icon name="refresh" size={12} /> {i18n.t("action.probe")}</button>
          {#if user.role === "admin"}
            <button class="sm" onclick={() => openEditLlm(ep)}><Icon name="edit" size={12} /> Edit</button>
            <button class="sm danger" onclick={() => deleteLlm(ep)}><Icon name="trash" size={12} /> Delete</button>
          {/if}
        </div>
      </div>
    {:else}
      <div class="empty-state">No LLM servers configured.</div>
    {/each}

  {:else if tab === "users" && user.role === "admin"}
    <div class="section-bar">
      <h2 class="h-title">Users (<span class="tabular">{users.length}</span>)</h2>
      <button class="primary" onclick={openCreateUser}><Icon name="plus" size={14} /> {i18n.t("settings.newUser")}</button>
    </div>

    {#each users as u (u.id)}
      <div class="card row-item">
        <div class="row-wrap">
          <strong>{u.displayName}</strong>
          <span class="muted">@{u.username}</span>
          <span class="badge" class:accent={u.role === "admin"}>{u.role}</span>
          {#if !u.active}<span class="badge warn">Disabled</span>{/if}
        </div>
        <div class="row-actions">
          <button class="sm" onclick={() => openEditUser(u)}><Icon name="edit" size={12} /> Edit</button>
          <button class="sm danger" disabled={u.id === user.id} onclick={() => deleteUser(u)}><Icon name="trash" size={12} /> Delete</button>
        </div>
      </div>
    {/each}
  {/if}
</section>

<!-- Project Create/Edit Modal -->
{#if projModalOpen}
  <div
    class="modal-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label={editProjId ? "Edit Project" : "New Project"}
    use:modalDialog={{
      onClose: () => (projModalOpen = false),
      isDirty: () => !editProjId && Boolean(pName.trim() || pWorkDir.trim()),
    }}
  >
    <form class="modal-panel" onsubmit={saveProject}>
      <div class="modal-head">
        <h2 class="h-title">{editProjId ? "Edit Project" : "Create Project"}</h2>
        <button type="button" class="ghost icon-btn" onclick={() => (projModalOpen = false)} aria-label="Close"><Icon name="close" size={16} /></button>
      </div>
      <div class="modal-body form-col">
        {#if error}<div class="error-banner" role="alert"><Icon name="alert" size={14} /> <span>{error}</span></div>{/if}
        <div class="grid-3">
          <label class="field">Name * <input type="text" bind:value={pName} required /></label>
          <label class="field">
            Code Prefix {editProjId ? "(locked)" : "(optional)"}
            <input type="text" bind:value={pPrefix} disabled={Boolean(editProjId)} placeholder="e.g. APP" />
          </label>
          <label class="field">Working Directory (git auto-init) * <input type="text" bind:value={pWorkDir} required placeholder="D:\repos\my-app" /></label>
        </div>
        <label class="field">Description <input type="text" bind:value={pDesc} /></label>
        <div class="grid-3">
          <label class="field">Remote Git URL (optional) <input type="text" bind:value={pRemoteUrl} placeholder="https://..." /></label>
          <label class="field">Main Branch <input type="text" bind:value={pMainBranch} /></label>
          <label class="field">Feature Branch Prefix <input type="text" bind:value={pFeaturePrefix} /></label>
        </div>
        <div class="grid-3">
          <label class="field">
            Merge Target
            <select bind:value={pMergeTarget}>
              <option value="local">Local</option>
              <option value="remote-direct">Remote Direct</option>
              <option value="remote-pr">Remote PR (GitHub)</option>
              <option value="remote-mr">Remote MR (GitLab)</option>
            </select>
          </label>
          <label class="field">
            Merge Strategy
            <select bind:value={pMergeStrategy}>
              <option value="merge">Merge commit</option>
              <option value="squash">Squash</option>
            </select>
          </label>
          <label class="field">
            Merge Approval
            <select bind:value={pMergeApproval}>
              <option value="human">Human approval</option>
              <option value="llm">LLM approval</option>
            </select>
          </label>
        </div>
        <div class="grid-2">
          <label class="field">
            LLM Server (optional override)
            <select bind:value={pLlmEndpointId}>
              <option value="">Use default server</option>
              {#each endpoints as ep}<option value={ep.id}>{ep.name} ({ep.baseUrl})</option>{/each}
            </select>
          </label>
          <label class="check-field">
            <input type="checkbox" bind:checked={pDeleteBranch} /> Delete feature branch after merge
          </label>
        </div>

        <div class="xor-box">
          <div class="sub-label">
            Documentation Source (exactly one required — XOR)
          </div>
          <div class="radio-row">
            <label><input type="radio" bind:group={pDocType} value="folder" /> Local Docs Folder</label>
            <label><input type="radio" bind:group={pDocType} value="hive" /> Company Brain HiveVault</label>
          </div>
          {#if pDocType === "folder"}
            <label class="field">Docs Folder Path * <input type="text" bind:value={pDocsFolder} required placeholder="D:\repos\my-app\docs" /></label>
          {:else}
            <div class="grid-3">
              <label class="field">HiveVault URL * <input type="url" bind:value={pHiveUrl} required placeholder="http://localhost:3700" /></label>
              <label class="field">Project Slug * <input type="text" bind:value={pHiveSlug} required placeholder="my-project" /></label>
              <label class="field">API Key {editProjId ? "(leave blank to keep)" : "(optional)"} <input type="password" bind:value={pHiveKey} /></label>
            </div>
          {/if}
        </div>
      </div>
      <div class="modal-foot">
        <span></span>
        <div class="row-gap">
          <button type="button" onclick={() => (projModalOpen = false)}>Cancel</button>
          <button class="primary" type="submit" disabled={busy}>{editProjId ? "Save Changes" : "Create Project"}</button>
        </div>
      </div>
    </form>
  </div>
{/if}

<!-- LLM Server Create/Edit Modal -->
{#if llmModalOpen}
  <div
    class="modal-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label={editLlmId ? "Edit LLM Server" : "Add LLM Server"}
    use:modalDialog={{
      onClose: () => (llmModalOpen = false),
      isDirty: () => !editLlmId && Boolean(lName.trim()),
    }}
  >
    <form class="modal-panel w-640" onsubmit={saveLlm}>
      <div class="modal-head">
        <h2 class="h-title">{editLlmId ? "Edit LLM Server" : "Add LLM Server"}</h2>
        <button type="button" class="ghost icon-btn" onclick={() => (llmModalOpen = false)} aria-label="Close"><Icon name="close" size={16} /></button>
      </div>
      <div class="modal-body form-col">
        {#if error}<div class="error-banner" role="alert"><Icon name="alert" size={14} /> <span>{error}</span></div>{/if}
        <div class="grid-2">
          <label class="field">Name * <input type="text" bind:value={lName} required placeholder="e.g. Lab llama.cpp" /></label>
          <label class="field">
            Backend
            <select bind:value={lKind}>
              <option value="llamacpp">llama.cpp</option>
              <option value="strata">strata</option>
              <option value="ninfer">ninfer</option>
              <option value="ollama">ollama</option>
              <option value="openai">OpenAI-compatible</option>
            </select>
          </label>
        </div>
        <label class="field">Base URL * <input type="url" bind:value={lUrl} required /></label>
        <div class="grid-2">
          <label class="field">Model ID (optional, auto-detected if blank) <input type="text" bind:value={lModelId} /></label>
          <label class="field">Max Concurrency Override (blank = /props total_slots) <input type="number" min="1" bind:value={lConcurrency} /></label>
        </div>
        <div class="grid-3">
          <label class="field">
            Reasoning Effort
            <select bind:value={lReasoningEffort}>
              <option value="low">low (fast)</option>
              <option value="medium">medium (balanced, default)</option>
              <option value="xhigh">xhigh (deep thinking)</option>
            </select>
          </label>
          <label class="field">Max Tokens <input type="number" min="256" step="256" bind:value={lMaxTokens} /></label>
          <label class="field">API Key {editLlmId ? "(leave blank to keep)" : "(optional)"} <input type="password" bind:value={lApiKey} /></label>
        </div>
        <div class="check-row">
          <label class="check"><input type="checkbox" bind:checked={lIsDefault} /> Default server</label>
          <label class="check"><input type="checkbox" bind:checked={lEnabled} /> Enabled</label>
        </div>
      </div>
      <div class="modal-foot">
        <span></span>
        <div class="row-gap">
          <button type="button" onclick={() => (llmModalOpen = false)}>Cancel</button>
          <button class="primary" type="submit" disabled={busy}>{editLlmId ? "Save Changes" : "Add Server"}</button>
        </div>
      </div>
    </form>
  </div>
{/if}

<!-- User Create/Edit Modal -->
{#if userModalOpen}
  <div
    class="modal-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label={editUserId ? "Edit User" : "Create User"}
    use:modalDialog={{
      onClose: () => (userModalOpen = false),
      isDirty: () => !editUserId && Boolean(uName.trim() || uPass.trim()),
    }}
  >
    <form class="modal-panel w-520" onsubmit={saveUser}>
      <div class="modal-head">
        <h2 class="h-title">{editUserId ? `Edit User (@${uName})` : "Create User"}</h2>
        <button type="button" class="ghost icon-btn" onclick={() => (userModalOpen = false)} aria-label="Close"><Icon name="close" size={16} /></button>
      </div>
      <div class="modal-body form-col">
        {#if error}<div class="error-banner" role="alert"><Icon name="alert" size={14} /> <span>{error}</span></div>{/if}
        {#if !editUserId}
          <label class="field">Username * <input type="text" bind:value={uName} required /></label>
        {/if}
        <label class="field">Display Name <input type="text" bind:value={uDisplay} /></label>
        <label class="field">
          {editUserId ? "New Password (leave blank to keep current)" : "Password (min 8 chars) *"}
          <input type="password" bind:value={uPass} required={!editUserId} minlength={editUserId && !uPass ? undefined : 8} />
        </label>
        <div class="grid-2">
          <label class="field">
            Global Role
            <select bind:value={uRole}>
              <option value="member">member</option>
              <option value="admin">admin</option>
            </select>
          </label>
          {#if editUserId}
            <label class="check-field">
              <input type="checkbox" bind:checked={uActive} /> Account active
            </label>
          {/if}
        </div>
      </div>
      <div class="modal-foot">
        <span></span>
        <div class="row-gap">
          <button type="button" onclick={() => (userModalOpen = false)}>Cancel</button>
          <button class="primary" type="submit" disabled={busy}>{editUserId ? "Save Changes" : "Create User"}</button>
        </div>
      </div>
    </form>
  </div>
{/if}

<style>

  /* Layout helpers (token-based, replace former inline styles). */
  .h-title { margin: 0; font-size: var(--text-lg); }
  .m-0 { margin: 0; }
  .mt-1 { margin-top: var(--sp-1); }
  .mt-2 { margin-top: var(--sp-2); }
  .row-gap { display: flex; align-items: center; gap: var(--sp-2); }
  .row-wrap { display: flex; align-items: center; gap: var(--sp-2); flex-wrap: wrap; }
  .row-between { display: flex; justify-content: space-between; align-items: center; gap: var(--sp-3); }
  .grow { flex: 1; min-width: 160px; }
  .w-auto { width: auto; }
  .w-640 { width: min(640px, 100%); }
  .w-520 { width: min(520px, 100%); }
  .check { display: inline-flex; align-items: center; gap: 6px; }
  .check-row { display: flex; gap: var(--sp-5); font-size: var(--text-sm); }
  .check-field { display: flex; align-items: center; gap: var(--sp-2); font-size: var(--text-sm); padding-top: 18px; }
  .sub-label { font-size: var(--text-xs); font-weight: 600; color: var(--ink-2); margin-bottom: var(--sp-2); }
  .radio-row { display: flex; gap: var(--sp-4); margin-bottom: var(--sp-3); font-size: var(--text-sm); }
  .set-wrap { display: flex; flex-direction: column; gap: var(--sp-4); }
  .view-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: var(--sp-3); }
  .view-head h1 { margin: 0; font-size: var(--text-xl); }
  .section-bar { display: flex; justify-content: space-between; align-items: center; gap: var(--sp-3); }
  .tabs { display: flex; gap: 6px; }
  .tabs button.active { background: var(--accent-soft); border-color: var(--accent-line); color: var(--accent); }
  .form-col { display: flex; flex-direction: column; gap: var(--sp-3); }
  .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: var(--sp-3); }
  .grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: var(--sp-3); }
  .xor-box { padding: var(--sp-3); border: 1px solid var(--border-default); border-radius: var(--radius-sm); background: var(--bg-elevated); }
  .row-item { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 12px 16px; }
  .row-actions { display: flex; gap: 6px; flex-shrink: 0; }
  .row-item > div:first-child { min-width: 0; flex: 1; }
  .proj-meta {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 2px var(--sp-3);
    margin: var(--sp-2) 0 0;
    font-size: var(--text-xs);
  }
  .proj-meta dt { color: var(--ink-3); }
  .proj-meta dd { margin: 0; color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row-sub { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 8px 0; border-top: 1px solid var(--border-subtle); }
  .muted { font-size: var(--text-xs); color: var(--ink-2); }
</style>
