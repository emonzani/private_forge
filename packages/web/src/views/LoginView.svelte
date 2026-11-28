<script lang="ts">
  import Icon from "../components/Icon.svelte";
  import { api, setCsrfToken } from "../lib/api.ts";
  import { themeStore } from "../lib/theme.svelte.ts";
  import type { User } from "../lib/types.ts";

  let {
    needsSetup,
    onAuthenticated,
  }: {
    needsSetup: boolean;
    onAuthenticated: (user: User) => void;
  } = $props();

  let username = $state("");
  let displayName = $state("");
  let password = $state("");
  let busy = $state(false);
  let error = $state("");

  async function submit(e: Event) {
    e.preventDefault();
    error = "";
    busy = true;
    try {
      const path = needsSetup ? "/api/v1/auth/setup" : "/api/v1/auth/login";
      const body = needsSetup ? { username, displayName, password } : { username, password };
      const res = await api<{ user: User; csrfToken: string }>(path, { method: "POST", body });
      setCsrfToken(res.csrfToken);
      onAuthenticated(res.user);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      busy = false;
    }
  }
</script>

<main class="auth-wrap">
  <form class="card auth-card" onsubmit={submit}>
    <div class="auth-top">
      <div class="brand"><Icon name="sparkle" size={14} /> Private Forge</div>
      <button type="button" class="sm ghost icon-btn" onclick={() => themeStore.toggle()} aria-label="Toggle color theme">
        <Icon name={themeStore.current === "dark" ? "sun" : "moon"} size={14} />
      </button>
    </div>
    <h1>{needsSetup ? "Create Administrator Account" : "Sign in"}</h1>
    <p class="sub">
      {needsSetup
        ? "Set up the initial administrator account for your local LLM workbench."
        : "Sign in to access your projects, Kanban boards, and observability dashboards."}
    </p>

    {#if error}
      <div class="error-banner" role="alert"><Icon name="alert" size={15} /> {error}</div>
    {/if}

    <label class="field">
      Username
      <input type="text" bind:value={username} required autocomplete="username" />
    </label>
    {#if needsSetup}
      <label class="field">
        Display Name
        <input type="text" bind:value={displayName} placeholder="e.g. Claudio" />
      </label>
    {/if}
    <label class="field">
      Password
      <input type="password" bind:value={password} required autocomplete={needsSetup ? "new-password" : "current-password"} />
    </label>

    <button class="primary" type="submit" disabled={busy} style="margin-top:4px;">
      {#if busy}<span class="spinner" aria-hidden="true"></span>{/if}
      {busy ? "Please wait…" : needsSetup ? "Initialize Private Forge" : "Sign in"}
    </button>
  </form>
</main>

<style>
  .auth-wrap {
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--sp-6);
  }
  .auth-card {
    width: min(410px, 100%);
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    padding: var(--sp-6);
  }
  .auth-top { display: flex; justify-content: space-between; align-items: center; }
  .brand { display: inline-flex; align-items: center; gap: 6px; font-size: var(--text-xs); font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--accent); }
  h1 { margin: 0; font-size: var(--text-xl); }
  .sub { margin: 0; font-size: var(--text-sm); color: var(--ink-2); }
</style>
