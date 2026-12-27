<script lang="ts">
  import { untrack } from "svelte";
  import Icon from "../components/Icon.svelte";
  import { api } from "../lib/api.ts";
  import { i18n } from "../lib/i18n.svelte.ts";
  import { renderMarkdown } from "../lib/markdown.ts";
  import { modalDialog } from "../lib/modal.ts";
  import type { Adr, GlossaryTerm, Project, Retrospective } from "../lib/types.ts";

  let {
    project,
    initialTab = "glossary",
  }: {
    project: Project | null;
    initialTab?: "glossary" | "adrs" | "retros";
  } = $props();

  let tab = $state<"glossary" | "adrs" | "retros">("glossary");
  let globalTerms = $state<GlossaryTerm[]>([]);
  let projectTerms = $state<GlossaryTerm[]>([]);
  let adrs = $state<Adr[]>([]);
  let retros = $state<Retrospective[]>([]);
  let search = $state("");
  let busy = $state(false);
  let error = $state("");

  // --- Glossary Modal State ---
  let termModalOpen = $state(false);
  let editTermId = $state<string | null>(null);
  let termScope = $state<"global" | "project">("project");
  let termName = $state("");
  let termDef = $state("");
  let termAliases = $state("");

  // --- ADR Modal State ---
  let adrModalOpen = $state(false);
  let editAdrId = $state<string | null>(null);
  let adrTitle = $state("");
  let adrStatus = $state<Adr["status"]>("proposed");
  let adrContext = $state("");
  let adrDecision = $state("");
  let adrConsequences = $state("");

  function matchesSearch(t: GlossaryTerm): boolean {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      t.term.toLowerCase().includes(q) ||
      t.definition.toLowerCase().includes(q) ||
      t.aliases.some((a) => a.toLowerCase().includes(q))
    );
  }

  let filteredGlobal = $derived(globalTerms.filter(matchesSearch));
  let filteredProject = $derived(projectTerms.filter(matchesSearch));

  async function load() {
    const projectId = project?.id;
    error = "";
    try {
      globalTerms = await api<GlossaryTerm[]>("/api/v1/glossary");
      if (project) {
        const [pt, a, r] = await Promise.all([
          api<GlossaryTerm[]>(`/api/v1/projects/${project.id}/glossary`),
          api<Adr[]>(`/api/v1/projects/${project.id}/adrs`),
          api<Retrospective[]>(`/api/v1/projects/${project.id}/retros`),
        ]);
        if (projectId !== project?.id) return;
        projectTerms = pt;
        adrs = a;
        retros = r;
      } else {
        projectTerms = [];
        adrs = [];
        retros = [];
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  $effect(() => {
    project?.id;
    tab = initialTab;
    untrack(() => void load());
  });

  // --- Glossary CRUD ---
  function openCreateTerm(defaultScope: "global" | "project" = project ? "project" : "global") {
    error = "";
    editTermId = null;
    termScope = defaultScope;
    termName = "";
    termDef = "";
    termAliases = "";
    termModalOpen = true;
  }

  function openEditTerm(t: GlossaryTerm) {
    error = "";
    editTermId = t.id;
    termScope = t.projectId ? "project" : "global";
    termName = t.term;
    termDef = t.definition;
    termAliases = t.aliases.join(", ");
    termModalOpen = true;
  }

  async function saveTerm(e: Event) {
    e.preventDefault();
    error = "";
    busy = true;
    try {
      const body = {
        term: termName,
        definition: termDef,
        aliases: termAliases.split(",").map((s) => s.trim()).filter(Boolean),
      };
      if (editTermId) {
        await api(`/api/v1/glossary/${editTermId}`, { method: "PATCH", body });
      } else {
        const path = termScope === "global" || !project ? "/api/v1/glossary" : `/api/v1/projects/${project.id}/glossary`;
        await api(path, { method: "POST", body });
      }
      termModalOpen = false;
      await load();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }

  async function deleteTerm(t: GlossaryTerm) {
    if (!confirm(`Delete glossary term "${t.term}"?`)) return;
    error = "";
    try {
      await api(`/api/v1/glossary/${t.id}`, { method: "DELETE" });
      await load();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  // --- ADR CRUD ---
  function openCreateAdr() {
    error = "";
    editAdrId = null;
    adrTitle = "";
    adrStatus = "proposed";
    adrContext = "";
    adrDecision = "";
    adrConsequences = "";
    adrModalOpen = true;
  }

  function openEditAdr(a: Adr) {
    error = "";
    editAdrId = a.id;
    adrTitle = a.title;
    adrStatus = a.status;
    adrContext = a.contextMd;
    adrDecision = a.decisionMd;
    adrConsequences = a.consequencesMd;
    adrModalOpen = true;
  }

  async function saveAdr(e: Event) {
    e.preventDefault();
    if (!project) return;
    error = "";
    busy = true;
    try {
      const body = {
        title: adrTitle,
        status: adrStatus,
        contextMd: adrContext,
        decisionMd: adrDecision,
        consequencesMd: adrConsequences,
      };
      if (editAdrId) {
        await api(`/api/v1/adrs/${editAdrId}`, { method: "PATCH", body });
      } else {
        await api(`/api/v1/projects/${project.id}/adrs`, { method: "POST", body });
      }
      adrModalOpen = false;
      await load();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }

  async function updateAdrStatus(a: Adr, select: HTMLSelectElement) {
    error = "";
    try {
      await api(`/api/v1/adrs/${a.id}`, { method: "PATCH", body: { status: select.value } });
      await load();
    } catch (err) {
      select.value = a.status;
      error = err instanceof Error ? err.message : String(err);
    }
  }

  async function deleteAdr(a: Adr) {
    if (!confirm(`Delete ADR-${String(a.number).padStart(4, "0")} "${a.title}"?`)) return;
    error = "";
    try {
      await api(`/api/v1/adrs/${a.id}`, { method: "DELETE" });
      await load();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  async function deleteRetro(r: Retrospective) {
    if (!confirm(`Delete retrospective "${r.title}"?`)) return;
    error = "";
    try {
      await api(`/api/v1/retros/${r.id}`, { method: "DELETE" });
      await load();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }
</script>

<section class="kn-wrap">
  <header class="view-head">
    <h1>{i18n.t("knowledge.title")} {project ? `— ${project.name}` : ""}</h1>
    <div class="tabs" role="tablist" aria-label="Knowledge sections">
      <button role="tab" aria-selected={tab === "glossary"} class:active={tab === "glossary"} onclick={() => (tab = "glossary")}><Icon name="book" size={14} /> {i18n.t("nav.glossary")}</button>
      <button role="tab" aria-selected={tab === "adrs"} class:active={tab === "adrs"} onclick={() => (tab = "adrs")}><Icon name="adr" size={14} /> {i18n.t("nav.adrs")} <span class="badge tabular">{adrs.length}</span></button>
      <button role="tab" aria-selected={tab === "retros"} class:active={tab === "retros"} onclick={() => (tab = "retros")}><Icon name="retro" size={14} /> {i18n.t("nav.retros")} <span class="badge tabular">{retros.length}</span></button>
    </div>
  </header>

  {#if error}
    <div class="error-banner" role="alert"><Icon name="alert" size={14} /> <span>{error}</span></div>
  {/if}

  {#if tab === "glossary"}
    <div class="section-bar">
      <div class="search-field">
        <span class="search-ico" aria-hidden="true"><Icon name="search" size={14} /></span>
        <input type="text" bind:value={search} aria-label="Filter glossary" placeholder="Filter glossary terms, aliases, or definitions…" />
      </div>
      <button class="primary" onclick={() => openCreateTerm()}><Icon name="plus" size={14} /> {i18n.t("knowledge.addTerm")}</button>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-head">
          <h3>Global Glossary (<span class="tabular">{filteredGlobal.length}</span>)</h3>
          <button class="sm" onclick={() => openCreateTerm("global")}><Icon name="plus" size={12} /> Global</button>
        </div>
        {#each filteredGlobal as t (t.id)}
          <div class="item-row">
            <div>
              <strong>{t.term}</strong>
              {#if t.aliases.length}<span class="muted"> ({t.aliases.join(", ")})</span>{/if}
              <div class="md-body def">{@html renderMarkdown(t.definition)}</div>
            </div>
            <div class="row-actions">
              <button class="sm" onclick={() => openEditTerm(t)}><Icon name="edit" size={12} /> Edit</button>
              <button class="sm danger" onclick={() => deleteTerm(t)}><Icon name="trash" size={12} /> Delete</button>
            </div>
          </div>
        {:else}
          <div class="empty-state">No global terms found.</div>
        {/each}
      </div>

      <div class="card">
        <div class="card-head">
          <h3>Project Glossary (<span class="tabular">{filteredProject.length}</span>)</h3>
          {#if project}
            <button class="sm" onclick={() => openCreateTerm("project")}><Icon name="plus" size={12} /> Project</button>
          {/if}
        </div>
        {#each filteredProject as t (t.id)}
          <div class="item-row">
            <div>
              <strong>{t.term}</strong>
              {#if t.aliases.length}<span class="muted"> ({t.aliases.join(", ")})</span>{/if}
              <div class="md-body def">{@html renderMarkdown(t.definition)}</div>
            </div>
            <div class="row-actions">
              <button class="sm" onclick={() => openEditTerm(t)}><Icon name="edit" size={12} /> Edit</button>
              <button class="sm danger" onclick={() => deleteTerm(t)}><Icon name="trash" size={12} /> Delete</button>
            </div>
          </div>
        {:else}
          <div class="empty-state">{project ? "No project terms found." : "Select a project first."}</div>
        {/each}
      </div>
    </div>

  {:else if tab === "adrs"}
    {#if !project}
      <div class="empty-state">Select a project to manage Architectural Decision Records.</div>
    {:else}
      <div class="section-bar">
        <h2 style="margin:0;font-size:var(--text-lg);">Architectural Decision Records (<span class="tabular">{adrs.length}</span>)</h2>
        <button class="primary" onclick={openCreateAdr}><Icon name="plus" size={14} /> {i18n.t("knowledge.recordAdr")}</button>
      </div>

      {#each adrs as a (a.id)}
        <div class="card">
          <div class="adr-head">
            <div>
              <span class="badge accent">ADR-{String(a.number).padStart(4, "0")}</span>
              <strong style="margin-left:8px;">{a.title}</strong>
            </div>
            <div class="row-actions">
              <select value={a.status} aria-label={`Status for ADR-${a.number}`} onchange={(e) => updateAdrStatus(a, e.currentTarget)} style="width:auto;">
                <option value="proposed">proposed</option>
                <option value="accepted">accepted</option>
                <option value="deprecated">deprecated</option>
                <option value="superseded">superseded</option>
              </select>
              <button class="sm" onclick={() => openEditAdr(a)}><Icon name="edit" size={12} /> Edit</button>
              <button class="sm danger" onclick={() => deleteAdr(a)}><Icon name="trash" size={12} /> Delete</button>
            </div>
          </div>
          {#if a.contextMd}
            <div class="adr-sec">
              <div class="adr-lbl">Context</div>
              <div class="md-body">{@html renderMarkdown(a.contextMd)}</div>
            </div>
          {/if}
          {#if a.decisionMd}
            <div class="adr-sec">
              <div class="adr-lbl">Decision</div>
              <div class="md-body">{@html renderMarkdown(a.decisionMd)}</div>
            </div>
          {/if}
          {#if a.consequencesMd}
            <div class="adr-sec">
              <div class="adr-lbl">Consequences</div>
              <div class="md-body">{@html renderMarkdown(a.consequencesMd)}</div>
            </div>
          {/if}
        </div>
      {:else}
        <div class="empty-state">No ADRs recorded for {project.name} yet.</div>
      {/each}
    {/if}

  {:else if tab === "retros"}
    {#each retros as r (r.id)}
      <div class="card">
        <div class="adr-head">
          <div>
            <strong>{r.title}</strong>
            <span class="muted tabular" style="margin-left:8px;">{new Date(r.createdAt).toLocaleString()}</span>
          </div>
          <button class="sm danger" onclick={() => deleteRetro(r)}><Icon name="trash" size={12} /> Delete</button>
        </div>
        {#if r.summary}<p class="def">{r.summary}</p>{/if}
        {#if r.findings.length}
          <div class="findings-list">
            {#each r.findings as f}
              <div class="finding-card">
                <div class="finding-head">
                  <span class="badge" class:danger={f.severity === "high"} class:warn={f.severity === "medium"}>{f.severity}</span>
                  <span class="badge">{f.category}</span>
                  <strong>{f.title}</strong>
                </div>
                {#if f.recommendation}
                  <div class="md-body finding-rec">{@html renderMarkdown(f.recommendation)}</div>
                {/if}
              </div>
            {/each}
          </div>
        {/if}
        {#if r.markdown}
          <details style="margin-top:10px;">
            <summary style="cursor:pointer;font-size:var(--text-xs);color:var(--ink-2);">Full Markdown Report</summary>
            <div class="md-body" style="margin-top:8px;">{@html renderMarkdown(r.markdown)}</div>
          </details>
        {/if}
      </div>
    {:else}
      <div class="empty-state">No retrospectives generated yet. Completed tasks automatically produce a retrospective in the `retro` stage.</div>
    {/each}
  {/if}
</section>

<!-- Glossary Term Create/Edit Modal -->
{#if termModalOpen}
  <div
    class="modal-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label={editTermId ? "Edit Glossary Term" : "Add Glossary Term"}
    use:modalDialog={{
      onClose: () => (termModalOpen = false),
      isDirty: () => Boolean(termName.trim() || termDef.trim()),
    }}
  >
    <form class="modal-panel" style="width:min(580px, 100%);" onsubmit={saveTerm}>
      <div class="modal-head">
        <h2 style="margin:0;font-size:var(--text-lg);">{editTermId ? "Edit Glossary Term" : "Add Glossary Term"}</h2>
        <button type="button" class="ghost icon-btn" onclick={() => (termModalOpen = false)} aria-label="Close"><Icon name="close" size={16} /></button>
      </div>
      <div class="modal-body form-col">
        {#if error}<div class="error-banner" role="alert"><Icon name="alert" size={14} /> <span>{error}</span></div>{/if}
        {#if !editTermId}
          <label class="field">
            Scope
            <select bind:value={termScope}>
              {#if project}<option value="project">Project ({project.name})</option>{/if}
              <option value="global">Global</option>
            </select>
          </label>
        {:else}
          <div class="muted">Scope: <span class="badge">{termScope === "global" ? "Global" : `Project (${project?.name ?? ""})`}</span></div>
        {/if}
        <label class="field">Term * <input type="text" bind:value={termName} required placeholder="e.g. Tracer Bullet" /></label>
        <label class="field">Aliases (comma-separated) <input type="text" bind:value={termAliases} placeholder="e.g. vertical slice" /></label>
        <label class="field">Definition * <textarea rows="4" bind:value={termDef} required placeholder="Clear, domain-level definition without implementation details…"></textarea></label>
      </div>
      <div class="modal-foot">
        <span></span>
        <div style="display:flex;gap:8px;">
          <button type="button" onclick={() => (termModalOpen = false)}>Cancel</button>
          <button class="primary" type="submit" disabled={busy}>{editTermId ? "Save Changes" : "Add Term"}</button>
        </div>
      </div>
    </form>
  </div>
{/if}

<!-- ADR Create/Edit Modal -->
{#if adrModalOpen}
  <div
    class="modal-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label={editAdrId ? "Edit ADR" : "Record ADR"}
    use:modalDialog={{
      onClose: () => (adrModalOpen = false),
      isDirty: () => Boolean(adrTitle.trim() || adrContext.trim() || adrDecision.trim()),
    }}
  >
    <form class="modal-panel" style="width:min(680px, 100%);" onsubmit={saveAdr}>
      <div class="modal-head">
        <h2 style="margin:0;font-size:var(--text-lg);">{editAdrId ? "Edit ADR" : "Record Architectural Decision"}</h2>
        <button type="button" class="ghost icon-btn" onclick={() => (adrModalOpen = false)} aria-label="Close"><Icon name="close" size={16} /></button>
      </div>
      <div class="modal-body form-col">
        {#if error}<div class="error-banner" role="alert"><Icon name="alert" size={14} /> <span>{error}</span></div>{/if}
        <div class="grid-2">
          <label class="field">Title * <input type="text" bind:value={adrTitle} required placeholder="e.g. Use PGlite for local embedded persistence" /></label>
          <label class="field">
            Status
            <select bind:value={adrStatus}>
              <option value="proposed">Proposed</option>
              <option value="accepted">Accepted</option>
              <option value="deprecated">Deprecated</option>
              <option value="superseded">Superseded</option>
            </select>
          </label>
        </div>
        <label class="field">Context <textarea rows="3" bind:value={adrContext}></textarea></label>
        <label class="field">Decision <textarea rows="3" bind:value={adrDecision}></textarea></label>
        <label class="field">Consequences <textarea rows="3" bind:value={adrConsequences}></textarea></label>
      </div>
      <div class="modal-foot">
        <span></span>
        <div style="display:flex;gap:8px;">
          <button type="button" onclick={() => (adrModalOpen = false)}>Cancel</button>
          <button class="primary" type="submit" disabled={busy}>{editAdrId ? "Save Changes" : "Record ADR"}</button>
        </div>
      </div>
    </form>
  </div>
{/if}

<style>
  .kn-wrap { display: flex; flex-direction: column; gap: var(--sp-4); }
  .view-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: var(--sp-3); }
  .view-head h1 { margin: 0; font-size: var(--text-xl); }
  .section-bar { display: flex; justify-content: space-between; align-items: center; gap: var(--sp-3); flex-wrap: wrap; }
  .search-field { position: relative; flex: 1; max-width: 360px; }
  .search-ico { position: absolute; left: 10px; top: 50%; transform: translateY(-50%); color: var(--ink-3); pointer-events: none; display: inline-flex; }
  .search-field input { padding-left: 32px; }
  .adr-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
  .row-actions { display: flex; gap: 6px; align-items: center; flex-shrink: 0; }
  /* Glossary rows: Edit/Delete appear on hover or keyboard focus (pointer devices), so a long list is not
     a column of red Delete buttons. Touch devices keep them visible. */
  @media (hover: hover) and (pointer: fine) {
    .item-row .row-actions { opacity: 0; transition: opacity var(--t-fast); }
    .item-row:hover .row-actions,
    .item-row:focus-within .row-actions { opacity: 1; }
  }
  .card-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
  .tabs { display: flex; gap: 6px; }
  .tabs button.active { background: var(--accent-soft); border-color: var(--accent-line); color: var(--accent); }
  .form-col { display: flex; flex-direction: column; gap: var(--sp-3); }
  .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: var(--sp-3); }
  .item-row { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; padding: 10px 0; border-bottom: 1px solid var(--border-subtle); }
  .item-row:last-child { border-bottom: 0; }
  .def { margin: 4px 0 0; font-size: var(--text-sm); color: var(--ink-1); }
  .def :global(p:first-child) { margin-top: 0; }
  .def :global(p:last-child) { margin-bottom: 0; }
  .adr-sec { margin-top: 10px; }
  .adr-lbl { font-size: var(--text-xs); font-weight: 600; color: var(--ink-2); margin-bottom: 2px; }
  .adr-sec :global(.md-body p:first-child) { margin-top: 0; }
  .adr-sec :global(.md-body p:last-child) { margin-bottom: 0; }
  .muted { font-size: var(--text-xs); color: var(--ink-2); }
  .findings-list { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
  .finding-card { padding: 8px 10px; border-radius: var(--radius-sm); background: var(--bg-elevated); border: 1px solid var(--border-subtle); }
  .finding-head { font-size: var(--text-xs); display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .finding-rec { margin-top: 4px; font-size: var(--text-xs); color: var(--ink-2); }
  .finding-rec :global(p:first-child) { margin-top: 0; }
  .finding-rec :global(p:last-child) { margin-bottom: 0; }
  h3 { margin: 0; font-size: var(--text-base); }
</style>
