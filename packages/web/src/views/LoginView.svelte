<script lang="ts">
  import Icon from "../components/Icon.svelte";
  import { api, setCsrfToken } from "../lib/api.ts";
  import { themeStore } from "../lib/theme.svelte.ts";
  import { i18n } from "../lib/i18n.svelte.ts";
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
      <button type="button" class="sm ghost icon-btn" onclick={() => themeStore.toggle()} aria-label={i18n.t("login.toggleTheme")}>
        <Icon name={themeStore.current === "dark" ? "sun" : "moon"} size={14} />
      </button>
    </div>
    <h1>{needsSetup ? i18n.t("login.setupTitle") : i18n.t("login.signIn")}</h1>
    <p class="sub">
      {needsSetup ? i18n.t("login.setupSub") : i18n.t("login.signInSub")}
    </p>

    {#if error}
      <div class="error-banner" role="alert"><Icon name="alert" size={14} /> {error}</div>
    {/if}

    <label class="field">
      {i18n.t("login.username")}
      <input type="text" bind:value={username} required autocomplete="username" />
    </label>
    {#if needsSetup}
      <label class="field">
        {i18n.t("login.displayName")}
        <input type="text" bind:value={displayName} placeholder={i18n.t("login.displayNamePh")} />
      </label>
    {/if}
    <label class="field">
      {i18n.t("login.password")}
      <input type="password" bind:value={password} required autocomplete={needsSetup ? "new-password" : "current-password"} />
    </label>

    <button class="primary" type="submit" disabled={busy} style="margin-top:4px;">
      {#if busy}<span class="spinner" aria-hidden="true"></span>{/if}
      {busy ? i18n.t("common.pleaseWait") : needsSetup ? i18n.t("login.initialize") : i18n.t("login.signIn")}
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
  .brand { display: inline-flex; align-items: center; gap: 6px; font-size: var(--text-sm); font-weight: 600; color: var(--ink-1); }
  .brand :global(svg) { color: var(--accent); }
  h1 { margin: 0; font-size: var(--text-xl); }
  .sub { margin: 0; font-size: var(--text-sm); color: var(--ink-2); }
</style>
