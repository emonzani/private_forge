import { execFile } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { badRequest, Mutex } from "@pforge/shared";

/** Validates a git branch/ref name to prevent argument injection (e.g. leading '-'). */
export function assertSafeGitRef(ref: string, label = "git branch"): string {
  const clean = ref.trim();
  if (!clean || clean.startsWith("-") || clean.includes("..") || /[\s~^:?*[\]\\@{}\x00-\x1f\x7f]/.test(clean) || clean.endsWith(".") || clean.endsWith("/")) {
    throw badRequest(`Invalid ${label} name: "${ref}"`);
  }
  return clean;
}

const execFileAsync = promisify(execFile);

export interface MergePolicy {
  target: "local" | "remote-direct" | "remote-pr" | "remote-mr";
  strategy: "merge" | "squash";
  approval: "human" | "llm";
  deleteBranch: boolean;
}

export interface MergeResult {
  ok: boolean;
  target: MergePolicy["target"];
  strategy: MergePolicy["strategy"];
  commitSha?: string;
  prUrl?: string;
  message: string;
}

const projectLocks = new Map<string, Mutex>();
function getLock(key: string): Mutex {
  let m = projectLocks.get(key);
  if (!m) {
    m = new Mutex();
    projectLocks.set(key, m);
  }
  return m;
}

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    SYSTEMROOT: process.env.SYSTEMROOT,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

/** gh/glab need their own config directory, token and proxy variables, or they behave as if the user never logged in. */
function remoteCliEnv(): NodeJS.ProcessEnv {
  const env = sanitizedGitEnv();
  for (const key of [
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "GH_CONFIG_DIR",
    "GH_HOST",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GLAB_CONFIG_DIR",
    "GITLAB_HOST",
    "GITLAB_TOKEN",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

/** Runs git with hardened flags (hooks disabled, fsmonitor off, no interactive prompts). */
export async function runGit(cwd: string, args: string[], timeoutMs = 60_000): Promise<{ stdout: string; stderr: string }> {
  const hardened = [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "protocol.ext.allow=never",
    ...args,
  ];
  const { stdout, stderr } = await execFileAsync("git", hardened, {
    cwd,
    env: sanitizedGitEnv(),
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

/**
 * Ensures workingDir exists and is an initialized git repository with at least one commit
 * on `mainBranch`, so feature branches and worktrees can always be created cleanly.
 */
export async function ensureGitRepo(workingDir: string, mainBranch = "main", remoteUrl?: string | null): Promise<void> {
  const safeMain = assertSafeGitRef(mainBranch, "main branch");
  const dir = resolve(workingDir);
  mkdirSync(dir, { recursive: true });
  const isRepo = existsSync(resolve(dir, ".git"));
  if (!isRepo) {
    await runGit(dir, ["init", "-b", safeMain]);
    await runGit(dir, ["config", "user.name", "Private Forge"]);
    await runGit(dir, ["config", "user.email", "forge@local"]);
  }

  // Ensure at least one commit exists so branches & worktrees work
  let hasHead = true;
  try {
    await runGit(dir, ["rev-parse", "--verify", "HEAD"]);
  } catch {
    hasHead = false;
  }
  if (!hasHead) {
    await runGit(dir, ["commit", "--allow-empty", "-m", "chore: initialize repository"]);
  }

  if (remoteUrl && remoteUrl.trim()) {
    try {
      const { stdout } = await runGit(dir, ["remote"]);
      if (stdout.split(/\r?\n/).includes("origin")) {
        await runGit(dir, ["remote", "set-url", "origin", remoteUrl.trim()]);
      } else {
        await runGit(dir, ["remote", "add", "origin", remoteUrl.trim()]);
      }
    } catch {
      /* ignore remote config failure */
    }
  }
}

/** Repos whose one-time dependency install already ran (success or failure), to avoid retrying on every task. */
const attemptedDependencyInstalls = new Set<string>();

/**
 * If the main repo has a `package.json` with dependencies/devDependencies but no `node_modules`,
 * runs a one-time host-side `npm install` (serialized per repo) before linking into worktrees.
 * Lifecycle scripts are disabled (`--ignore-scripts`) because this runs outside the OS sandbox.
 */
async function ensureRepoDependencies(repoDir: string): Promise<void> {
  const pkgPath = resolve(repoDir, "package.json");
  const nmPath = resolve(repoDir, "node_modules");
  if (!existsSync(pkgPath) || existsSync(nmPath) || attemptedDependencyInstalls.has(repoDir)) return;

  let hasDeps = false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    hasDeps =
      Object.keys(pkg.dependencies ?? {}).length > 0 ||
      Object.keys(pkg.devDependencies ?? {}).length > 0;
  } catch {
    return;
  }
  if (!hasDeps) return;

  await getLock(`deps:${repoDir}`).run(async () => {
    if (existsSync(nmPath) || attemptedDependencyInstalls.has(repoDir)) return;
    attemptedDependencyInstalls.add(repoDir);
    const npmArgs = ["install", "--no-audit", "--no-fund", "--ignore-scripts"];
    // On Windows, `npm` is a .cmd shim: execFile cannot spawn .cmd/.bat directly (EINVAL since CVE-2024-27980).
    const [bin, args] =
      process.platform === "win32"
        ? [process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `npm ${npmArgs.join(" ")}`]]
        : ["npm", npmArgs];
    try {
      await execFileAsync(bin, args, {
        cwd: repoDir,
        timeout: 180_000,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
      });
    } catch {
      /* non-fatal: worktree still proceeds if offline or npm unavailable */
    }
  });
}

/** Adds `/node_modules` to the repo-local `.git/info/exclude` so a linked junction is never staged by `git add -A`. */
function excludeNodeModules(repoDir: string): void {
  const gitDir = resolve(repoDir, ".git");
  try {
    if (!statSync(gitDir).isDirectory()) return;
    const infoDir = resolve(gitDir, "info");
    mkdirSync(infoDir, { recursive: true });
    const excludeFile = resolve(infoDir, "exclude");
    const current = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : "";
    if (current.split(/\r?\n/).some((l) => l.trim() === "/node_modules" || l.trim() === "node_modules" || l.trim() === "node_modules/")) return;
    appendFileSync(excludeFile, `${current && !current.endsWith("\n") ? "\n" : ""}/node_modules\n`, "utf8");
  } catch {
    /* ignore */
  }
}

/**
 * Pre-links `node_modules` from the main repo into a worktree using an OS junction/symlink
 * so sandboxed agents can run tests immediately without calling `npm install`.
 */
function linkWorktreeDependencies(repoDir: string, wtDir: string): void {
  const src = resolve(repoDir, "node_modules");
  const dst = resolve(wtDir, "node_modules");
  if (!existsSync(src) || existsSync(dst)) return;
  try {
    excludeNodeModules(repoDir);
    symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
  } catch {
    /* non-fatal if symlink/junction cannot be created */
  }
}

export async function createWorktree(opts: {
  repoDir: string;
  worktreeRoot: string;
  baseBranch: string;
  featureBranch: string;
}): Promise<string> {
  const baseBranch = assertSafeGitRef(opts.baseBranch, "base branch");
  const featureBranch = assertSafeGitRef(opts.featureBranch, "feature branch");
  const repo = resolve(opts.repoDir);
  const wtDir = resolve(opts.worktreeRoot, featureBranch.replace(/[^a-zA-Z0-9._-]/g, "_"));
  mkdirSync(resolve(opts.worktreeRoot), { recursive: true });

  await ensureRepoDependencies(repo);

  if (existsSync(wtDir)) {
    linkWorktreeDependencies(repo, wtDir);
    return wtDir;
  }

  // Check if branch already exists
  let branchExists = false;
  try {
    await runGit(repo, ["rev-parse", "--verify", `refs/heads/${featureBranch}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }

  // Forget worktrees whose directory is gone, otherwise git refuses to add the same path again.
  await runGit(repo, ["worktree", "prune"]);
  if (branchExists) {
    await runGit(repo, ["worktree", "add", wtDir, featureBranch]);
  } else {
    await runGit(repo, ["worktree", "add", "-b", featureBranch, wtDir, baseBranch]);
  }
  linkWorktreeDependencies(repo, wtDir);
  return wtDir;
}

function samePath(a: string, b: string): boolean {
  const na = resolve(a);
  const nb = resolve(b);
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/** True when `wt` is a linked worktree of `repo` (excludes the main working tree itself). */
async function isRegisteredWorktree(repo: string, wt: string): Promise<boolean> {
  if (samePath(repo, wt)) return false;
  try {
    const { stdout } = await runGit(repo, ["worktree", "list", "--porcelain"]);
    return stdout
      .split(/\r?\n/)
      .filter((l) => l.startsWith("worktree "))
      .some((l) => samePath(l.slice("worktree ".length), wt));
  } catch {
    return false;
  }
}

export async function removeWorktree(repoDir: string, worktreePath: string): Promise<void> {
  const repo = resolve(repoDir);
  const wt = resolve(worktreePath);
  if (!existsSync(wt)) return;
  // Never delete a directory that git does not list as a worktree of this repo.
  if (!(await isRegisteredWorktree(repo, wt))) {
    await runGit(repo, ["worktree", "prune"]).catch(() => {});
    return;
  }
  // Unlink pre-linked node_modules junction/symlink first so removal never traverses into main repo
  const nm = resolve(wt, "node_modules");
  try {
    if (lstatSync(nm).isSymbolicLink()) unlinkSync(nm);
  } catch {
    /* ignore if absent */
  }
  try {
    await runGit(repo, ["worktree", "remove", "--force", wt]);
  } catch {
    rmSync(wt, { recursive: true, force: true });
    await runGit(repo, ["worktree", "prune"]).catch(() => {});
  }
}

export async function commitAll(cwd: string, message: string): Promise<string | null> {
  await runGit(cwd, ["add", "-A"]);
  const { stdout: status } = await runGit(cwd, ["status", "--porcelain"]);
  if (!status) return null;
  await runGit(cwd, ["-c", "user.name=Private Forge", "-c", "user.email=forge@local", "commit", "-m", message]);
  const { stdout: sha } = await runGit(cwd, ["rev-parse", "HEAD"]);
  return sha;
}

export async function branchDiff(cwd: string, baseBranch: string, maxChars = 40_000): Promise<string> {
  try {
    const { stdout } = await runGit(cwd, ["diff", `${baseBranch}...HEAD`]);
    if (stdout.length > maxChars) return stdout.slice(0, maxChars) + "\n… (diff truncated)";
    return stdout;
  } catch {
    const { stdout } = await runGit(cwd, ["diff", "HEAD"]).catch(() => ({ stdout: "" }));
    return stdout.slice(0, maxChars);
  }
}

export async function diffStat(cwd: string, baseBranch: string): Promise<string> {
  try {
    const { stdout } = await runGit(cwd, ["diff", "--stat", `${baseBranch}...HEAD`]);
    return stdout;
  } catch {
    return "";
  }
}

export async function executeMerge(opts: {
  projectId: string;
  repoDir: string;
  baseBranch: string;
  featureBranch: string;
  policy: MergePolicy;
  title: string;
  body: string;
}): Promise<MergeResult> {
  const baseBranch = assertSafeGitRef(opts.baseBranch, "base branch");
  const featureBranch = assertSafeGitRef(opts.featureBranch, "feature branch");
  const lock = getLock(opts.projectId);
  return lock.run(async () => {
    const repo = resolve(opts.repoDir);
    const { policy } = opts;

    if (policy.target === "local" || policy.target === "remote-direct") {
      // The merge runs in the user's working directory: refuse if tracked files have uncommitted
      // changes, so the abort/reset below can only ever discard merge debris, never user work.
      const { stdout: dirty } = await runGit(repo, ["status", "--porcelain", "--untracked-files=no"]);
      if (dirty) {
        throw new Error(
          `Working directory ${repo} has uncommitted changes; commit or stash them, then approve the merge again.`,
        );
      }
      const { stdout: originalRef } = await runGit(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
      const { stdout: originalSha } = await runGit(repo, ["rev-parse", "HEAD"]);
      const restoreOriginal = async () => {
        if (originalRef === baseBranch) return;
        await runGit(repo, ["checkout", originalRef === "HEAD" ? originalSha : originalRef]).catch(() => {});
      };

      await runGit(repo, ["checkout", baseBranch]);
      try {
        if (policy.strategy === "squash") {
          await runGit(repo, ["merge", "--squash", featureBranch]);
          // Nothing staged means an earlier attempt already squashed the branch (e.g. its push failed): go on to the push.
          const { stdout: staged } = await runGit(repo, ["diff", "--cached", "--name-only"]);
          if (staged) {
            await runGit(repo, ["-c", "user.name=Private Forge", "-c", "user.email=forge@local", "commit", "-m", opts.title]);
          }
        } else {
          await runGit(repo, [
            "-c",
            "user.name=Private Forge",
            "-c",
            "user.email=forge@local",
            "merge",
            "--no-ff",
            featureBranch,
            "-m",
            `Merge ${featureBranch}: ${opts.title}`,
          ]);
        }
      } catch (err) {
        await runGit(repo, ["merge", "--abort"]).catch(() => {});
        await runGit(repo, ["reset", "--hard", "HEAD"]).catch(() => {});
        await restoreOriginal();
        throw new Error(`Merge conflict or failure: ${err instanceof Error ? err.message : String(err)}`);
      }

      const { stdout: sha } = await runGit(repo, ["rev-parse", "HEAD"]);

      try {
        if (policy.target === "remote-direct") {
          await runGit(repo, ["push", "origin", baseBranch]);
        }
      } finally {
        await restoreOriginal();
      }

      if (policy.deleteBranch) {
        await runGit(repo, ["branch", "-D", featureBranch]).catch(() => {});
      }

      return {
        ok: true,
        target: policy.target,
        strategy: policy.strategy,
        commitSha: sha,
        message: `Merged ${featureBranch} into ${baseBranch} (${sha.slice(0, 8)})`,
      };
    }

    // remote-pr (GitHub gh CLI) or remote-mr (GitLab glab CLI)
    await runGit(repo, ["push", "-u", "origin", featureBranch]);
    const cli = policy.target === "remote-pr" ? "gh" : "glab";
    const args =
      policy.target === "remote-pr"
        ? ["pr", "create", "--base", baseBranch, "--head", featureBranch, "--title", opts.title, "--body", opts.body]
        : ["mr", "create", "--target-branch", baseBranch, "--source-branch", featureBranch, "--title", opts.title, "--description", opts.body, "--yes"];

    try {
      const { stdout } = await execFileAsync(cli, args, { cwd: repo, env: remoteCliEnv(), timeout: 30_000 });
      const urlMatch = stdout.match(/https?:\/\/\S+/);
      return {
        ok: true,
        target: policy.target,
        strategy: policy.strategy,
        prUrl: urlMatch?.[0],
        message: `${policy.target.toUpperCase()} created: ${urlMatch?.[0] ?? stdout.trim()}`,
      };
    } catch (err) {
      return {
        ok: true,
        target: policy.target,
        strategy: policy.strategy,
        message: `Branch ${featureBranch} pushed to origin; ${cli} CLI unavailable (${err instanceof Error ? err.message : String(err)}). Open PR/MR manually.`,
      };
    }
  });
}
