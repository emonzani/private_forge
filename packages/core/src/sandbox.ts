import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_SANDBOX_CONFIG, type SandboxBackend, type SandboxConfig } from "@pforge/shared";

export type ResolvedSandboxBackend = Exclude<SandboxBackend, "auto">;

export interface SandboxFeatures {
  fsWriteIsolation: boolean;
  fsReadIsolation: boolean;
  networkIsolation: boolean;
  processTreeKill: boolean;
  memoryLimit: boolean;
  pidNamespace: boolean;
}

export interface SandboxStatus {
  platform: NodeJS.Platform;
  configuredMode: SandboxConfig["mode"];
  configuredBackend: SandboxBackend;
  activeBackend: ResolvedSandboxBackend;
  availableBackends: ResolvedSandboxBackend[];
  enforced: boolean;
  helperPath: string | null;
  details: string;
  features: SandboxFeatures;
}

export interface SandboxRunSpec {
  cwd: string;
  command: string;
  args: string[];
  timeoutMs: number;
  config?: SandboxConfig;
  /** Override network access for this invocation (e.g. external CLI adapters need cloud API egress). */
  allowNetwork?: boolean;
  /** When true, even the worktree is mounted/kept read-only. */
  readOnly?: boolean;
  /** Additional read-only host directories for this invocation. */
  extraRoPaths?: string[];
  /** Additional read-write host directories for this invocation. */
  extraRwPaths?: string[];
  /** Additional environment variables merged into the sanitized sandbox environment. */
  extraEnv?: Record<string, string>;
  /** Optional stdin payload written and closed immediately after spawn. */
  stdinData?: string;
  /** AbortSignal to cancel the sandboxed process tree. */
  signal?: AbortSignal;
  /** Trusted project repository root used to constrain linked git worktree metadata paths. */
  trustedRepoRoot?: string;
  /** Directory where compiled sandbox helpers (Windows) are cached. */
  cacheDir?: string;
  /** Max stdout bytes kept (default 24_000, higher for external CLI full output). */
  maxStdout?: number;
  /** Max stderr bytes kept (default 12_000). */
  maxStderr?: number;
}

export interface SandboxRunResult {
  code: number;
  stdout: string;
  stderr: string;
  backend: ResolvedSandboxBackend;
  sandboxed: boolean;
  timedOut: boolean;
}

const SAFE_ENV_KEYS = [
  "PATH",
  "Path",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "SystemDrive",
  "SYSTEMDRIVE",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "CommonProgramFiles",
  "COMSPEC",
  "ComSpec",
  "WINDIR",
  "windir",
  "OS",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "NODE_ENV",
  "LANG",
  "LC_ALL",
  "TZ",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
];

const LINUX_SYSTEM_RO_MOUNTS = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/lib32",
  "/etc/alternatives",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/pki",
  "/etc/hosts",
  "/etc/nsswitch.conf",
  "/etc/passwd",
  "/etc/group",
  "/etc/localtime",
];

/** How long a killed command may take to close its output before the run returns anyway. */
const KILL_GRACE_MS = 3000;

interface ProbeCache {
  key: string;
  available: ResolvedSandboxBackend[];
  helperPath: string | null;
  probeNotes: string[];
}

let probeCache: ProbeCache | null = null;

export function clearSandboxProbeCache(): void {
  probeCache = null;
}

function isPathWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith("..\\") && !rel.startsWith("../");
}

function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Safely resolves linked git worktree metadata paths when `cwd` is a genuine git worktree
 * (where `<cwd>/.git` is a regular file containing `gitdir: <path>`).
 *
 * Security invariants (prevents CWE-22 sandbox escape via poisoned `<cwd>/.git`):
 * 1. `<cwd>/.git` must be a regular non-symlink file.
 * 2. The resolved `gitdir` must lie under `<repo>/.git/worktrees/<name>` and its
 *    back-pointer file `<gitdir>/gitdir` (non-symlink) must point back to `<cwd>/.git`.
 * 3. When `trustedRepoRoot` is supplied, `gitdir` must lie strictly inside
 *    `<trustedRepoRoot>/.git/worktrees/` and `commondir` must equal `<trustedRepoRoot>/.git`.
 * 4. Even without `trustedRepoRoot`, `commondir` must resolve strictly to `dirname(dirname(gitdir))`
 *    (i.e. `<repo>/.git`), never to an arbitrary host directory.
 */
export function resolveGitWorktreePaths(cwd: string, trustedRepoRoot?: string): string[] {
  const dotGit = join(cwd, ".git");
  try {
    const dotGitStat = lstatSync(dotGit);
    if (!dotGitStat.isFile() || dotGitStat.isSymbolicLink()) return [];
    const realDotGit = realpathSync(dotGit);
    const content = readFileSync(realDotGit, "utf8");
    const m = /^gitdir:\s*(.+)$/im.exec(content);
    if (!m?.[1]) return [];

    const candidateGitdir = resolve(cwd, m[1].trim());
    if (!existsSync(candidateGitdir) || lstatSync(candidateGitdir).isSymbolicLink()) return [];
    const realGitdir = realpathSync(candidateGitdir);
    if (!statSync(realGitdir).isDirectory()) return [];

    // Must match structural layout `<repo>/.git/worktrees/<name>`
    const worktreesDir = dirname(realGitdir);
    const repoDotGit = dirname(worktreesDir);
    if (basename(worktreesDir) !== "worktrees" || basename(repoDotGit) !== ".git") return [];

    // Verify git's bidirectional back-pointer `<gitdir>/gitdir` points right back to `<cwd>/.git`
    const backPointer = join(realGitdir, "gitdir");
    if (!existsSync(backPointer) || lstatSync(backPointer).isSymbolicLink()) return [];
    const backTarget = resolve(realGitdir, readFileSync(backPointer, "utf8").trim());
    if (!existsSync(backTarget) || !samePath(realpathSync(backTarget), realDotGit)) return [];

    // When a trusted repository root is known, strictly constrain to `<trustedRepoRoot>/.git`
    if (trustedRepoRoot) {
      const expectedDotGit = join(trustedRepoRoot, ".git");
      if (!existsSync(expectedDotGit)) return [];
      const realExpectedDotGit = realpathSync(expectedDotGit);
      const realExpectedWorktrees = join(realExpectedDotGit, "worktrees");
      if (!samePath(repoDotGit, realExpectedDotGit) || !isPathWithin(realExpectedWorktrees, realGitdir)) {
        return [];
      }
    }

    const out = new Set<string>([realGitdir]);
    const commonFile = join(realGitdir, "commondir");
    if (existsSync(commonFile)) {
      if (lstatSync(commonFile).isSymbolicLink() || !statSync(commonFile).isFile()) return [];
      const commonRel = readFileSync(commonFile, "utf8").trim();
      if (!commonRel) return [];
      const commonAbs = resolve(realGitdir, commonRel);
      if (!existsSync(commonAbs) || !samePath(realpathSync(commonAbs), repoDotGit)) {
        return [];
      }
      out.add(repoDotGit);
    }
    return Array.from(out);
  } catch {
    return [];
  }
}

/** Resolves npm/npx or .cmd/.bat wrappers on Windows so execution never needs shell interpolation. */
export function resolveExecCommand(command: string, args: string[]): { exec: string; argv: string[] } {
  if (process.platform !== "win32") return { exec: command, argv: args };
  const trimmed = command.trim();
  const base = trimmed.split(/[\\/]/).pop()?.replace(/\.(exe|cmd|bat)$/i, "").toLowerCase();
  if (base === "npm" || base === "npx") {
    const nodeDir = dirname(process.execPath);
    const script = resolve(nodeDir, "node_modules", "npm", "bin", `${base}-cli.js`);
    if (existsSync(script)) return { exec: process.execPath, argv: [script, ...args] };
  }
  if (/\.(cmd|bat)$/i.test(trimmed)) {
    return { exec: process.env.ComSpec || "cmd.exe", argv: ["/d", "/s", "/c", trimmed, ...args] };
  }
  return { exec: trimmed, argv: args };
}

/** Finds an executable on the host PATH without leaking stderr noise. */
export function findHostBinary(command: string): string | null {
  const cmd = command.trim();
  if (!cmd) return null;
  if (isAbsolute(cmd)) return existsSync(cmd) ? cmd : null;
  try {
    const finder = process.platform === "win32" ? "where.exe" : "which";
    const out = execFileSync(finder, [cmd], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return null;
    if (process.platform === "win32") {
      return lines.find((l) => /\.(exe|cmd|bat)$/i.test(l)) ?? lines[0]!;
    }
    return lines[0]!;
  } catch {
    return null;
  }
}

/**
 * Pure Linux Bubblewrap (`bwrap`) argument builder.
 * Mounts OS libraries read-only, isolates PID/IPC/UTS/(optional Net) namespaces,
 * strips host env (`--clearenv`), and restricts writes strictly to the worktree,
 * its git metadata dir (if worktree), ephemeral temp dir, and explicit extraRwPaths.
 */
export function buildBubblewrapArgs(opts: {
  cwd: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  allowNetwork: boolean;
  readOnly?: boolean;
  roPaths?: string[];
  rwPaths?: string[];
  gitPaths?: string[];
  sandboxTmp: string;
  /** Optional path existence predicate (defaults to `existsSync`, injectable for cross-platform unit tests). */
  pathExists?: (p: string) => boolean;
}): string[] {
  const check = opts.pathExists ?? existsSync;
  const bwrap: string[] = [
    "--die-with-parent",
    "--new-session",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
  ];
  if (!opts.allowNetwork) bwrap.push("--unshare-net");
  bwrap.push("--clearenv", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");

  const mounted = new Set<string>();
  const addRo = (p: string) => {
    if (!p || mounted.has(`ro:${p}`) || mounted.has(`rw:${p}`)) return;
    if (check(p)) {
      bwrap.push("--ro-bind", p, p);
      mounted.add(`ro:${p}`);
    }
  };
  const addRw = (p: string) => {
    if (!p || mounted.has(`rw:${p}`)) return;
    if (check(p)) {
      bwrap.push("--bind", p, p);
      mounted.add(`rw:${p}`);
    }
  };

  for (const sysPath of LINUX_SYSTEM_RO_MOUNTS) addRo(sysPath);
  if (opts.allowNetwork) addRo("/etc/resolv.conf");

  // If the executable lives under a custom toolchain prefix (e.g. ~/.nvm/versions/node/v22.x/bin/node or /opt/...),
  // bind its toolchain root read-only so it can execute without exposing the entire home directory.
  if (opts.command.startsWith("/") && !/^\/(usr|bin|sbin|lib)\b/.test(opts.command)) {
    const binDir = opts.command.slice(0, opts.command.lastIndexOf("/")) || "/";
    const prefix = binDir.endsWith("/bin") ? binDir.slice(0, -4) : binDir;
    if (prefix && prefix !== "/" && prefix !== "/home" && prefix !== "/root") {
      addRo(prefix);
    }
  }

  for (const p of opts.roPaths ?? []) addRo(p);

  if (opts.readOnly) {
    addRo(opts.cwd);
    for (const g of opts.gitPaths ?? []) addRo(g);
  } else {
    addRw(opts.cwd);
    for (const g of opts.gitPaths ?? []) {
      addRw(g);
      // Overlay .git/config and .git/hooks read-only so sandboxed code cannot poison host git execution (CWE-78)
      const cfgPath = `${g}/config`;
      const hooksPath = `${g}/hooks`;
      if (check(cfgPath)) bwrap.push("--ro-bind", cfgPath, cfgPath);
      if (check(hooksPath)) bwrap.push("--ro-bind", hooksPath, hooksPath);
    }
  }

  for (const p of opts.rwPaths ?? []) addRw(p);
  addRw(opts.sandboxTmp);

  bwrap.push("--chdir", opts.cwd);
  for (const [k, v] of Object.entries(opts.env)) {
    bwrap.push("--setenv", k, v);
  }
  bwrap.push("--", opts.command, ...opts.args);
  return bwrap;
}

/** Pure macOS Seatbelt (`sandbox-exec`) SBPL profile generator. */
export function buildSeatbeltProfile(opts: {
  cwd: string;
  sandboxTmp: string;
  allowNetwork: boolean;
  readOnly?: boolean;
  rwPaths?: string[];
  gitPaths?: string[];
}): string {
  const esc = (p: string) => p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const writeRoots = new Set<string>([opts.sandboxTmp, ...(opts.rwPaths ?? [])]);
  if (!opts.readOnly) {
    writeRoots.add(opts.cwd);
    for (const g of opts.gitPaths ?? []) writeRoots.add(g);
  }
  const lines = [
    "(version 1)",
    "(deny default)",
    "(allow process*)",
    "(allow mach*)",
    "(allow ipc*)",
    "(allow sysctl-read)",
    "(allow file-read*)",
    "(allow file-write* (literal \"/dev/null\") (literal \"/dev/zero\") (literal \"/dev/tty\"))",
    ...Array.from(writeRoots).map((p) => `(allow file-write* (subpath "${esc(p)}"))`),
  ];
  if (opts.allowNetwork) lines.push("(allow network*)");
  return lines.join("\n");
}

function findWindowsCsc(): string | null {
  if (process.platform !== "win32") return null;
  const winDir = process.env.WINDIR || process.env.SystemRoot || "C:\\Windows";
  const candidates = [
    join(winDir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(winDir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

const compiledHelperDigests = new Map<string, string>();

function sha256File(p: string): string {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

/**
 * Compiles `win-sandbox.cs` once into a cached native `.exe` using the built-in
 * Windows .NET Framework 4.x C# compiler (`csc.exe`). Zero external dependencies.
 * Verifies the cached executable's SHA-256 digest before reuse to prevent binary tampering.
 */
export function ensureWindowsSandboxHelper(cacheDir?: string): string | null {
  if (process.platform !== "win32") return null;
  const srcPath = resolve(dirname(fileURLToPath(import.meta.url)), "win-sandbox.cs");
  if (!existsSync(srcPath)) return null;
  const src = readFileSync(srcPath, "utf8");
  const hash = createHash("sha256").update(src).digest("hex").slice(0, 12);
  // Avoid Windows %TEMP% for compiled helper binaries (Windows security policies can block
  // .NET executables launched from %LOCALAPPDATA%\Temp with 0x8007045A).
  const tmpNorm = resolve(tmpdir()).toLowerCase();
  const reqNorm = cacheDir ? resolve(cacheDir).toLowerCase() : "";
  const inTemp = Boolean(reqNorm && (reqNorm === tmpNorm || reqNorm.startsWith(tmpNorm + "\\") || reqNorm.startsWith(tmpNorm + "/")));
  const dir = cacheDir && !inTemp ? resolve(cacheDir) : resolve(dirname(srcPath), "..", ".pf-sandbox-bin");
  mkdirSync(dir, { recursive: true });
  const exePath = join(dir, `pf-win-sandbox-${hash}.exe`);
  if (existsSync(exePath)) {
    const expected = compiledHelperDigests.get(exePath);
    const current = sha256File(exePath);
    if (!expected) {
      compiledHelperDigests.set(exePath, current);
      return exePath;
    }
    if (current === expected) return exePath;
    // Digest mismatch: binary was modified on disk â€” remove and recompile cleanly
    try {
      rmSync(exePath, { force: true });
    } catch {
      return null;
    }
  }

  const csc = findWindowsCsc();
  if (!csc) return null;

  const tmpExe = join(dir, `pf-win-sandbox-${hash}.${process.pid}.${Date.now()}.tmp.exe`);
  try {
    execFileSync(
      csc,
      ["/nologo", "/optimize+", "/platform:anycpu", `/out:${tmpExe}`, srcPath],
      { timeout: 30_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      renameSync(tmpExe, exePath);
    } catch {
      // Another parallel process compiled it first
      try {
        rmSync(tmpExe, { force: true });
      } catch {
        /* ignore */
      }
    }
    if (existsSync(exePath)) {
      compiledHelperDigests.set(exePath, sha256File(exePath));
      return exePath;
    }
    return null;
  } catch {
    try {
      rmSync(tmpExe, { force: true });
    } catch {
      /* ignore */
    }
    return null;
  }
}

function featuresForBackend(backend: ResolvedSandboxBackend, allowNetwork: boolean): SandboxFeatures {
  switch (backend) {
    case "bwrap":
      return {
        fsWriteIsolation: true,
        fsReadIsolation: true,
        networkIsolation: !allowNetwork,
        processTreeKill: true,
        memoryLimit: false,
        pidNamespace: true,
      };
    case "win-appcontainer":
      return {
        fsWriteIsolation: true,
        fsReadIsolation: true,
        networkIsolation: !allowNetwork,
        processTreeKill: true,
        memoryLimit: true,
        pidNamespace: false,
      };
    case "win-restricted":
      return {
        fsWriteIsolation: true,
        fsReadIsolation: false,
        networkIsolation: false,
        processTreeKill: true,
        memoryLimit: true,
        pidNamespace: false,
      };
    case "seatbelt":
      return {
        fsWriteIsolation: true,
        fsReadIsolation: false,
        networkIsolation: !allowNetwork,
        processTreeKill: false,
        memoryLimit: false,
        pidNamespace: false,
      };
    default:
      return {
        fsWriteIsolation: false,
        fsReadIsolation: false,
        networkIsolation: false,
        processTreeKill: false,
        memoryLimit: false,
        pidNamespace: false,
      };
  }
}

function probeHostBackends(cacheDir?: string): ProbeCache {
  const key = `${process.platform}:${cacheDir ?? ""}`;
  if (probeCache && probeCache.key === key) return probeCache;

  const available: ResolvedSandboxBackend[] = [];
  const notes: string[] = [];
  let helperPath: string | null = null;

  if (process.platform === "linux") {
    const bwrapPath = findHostBinary("bwrap");
    if (!bwrapPath) {
      notes.push("bubblewrap (bwrap) is not installed on host PATH (install via apt install bubblewrap)");
    } else {
      try {
        execFileSync(bwrapPath, ["--ro-bind", "/", "/", "--unshare-pid", "--proc", "/proc", "--dev", "/dev", "--", "true"], {
          timeout: 4000,
          stdio: ["ignore", "pipe", "pipe"],
        });
        available.push("bwrap");
        helperPath = bwrapPath;
        notes.push(`Linux Bubblewrap ready (${bwrapPath})`);
      } catch (err) {
        notes.push(`bwrap found at ${bwrapPath} but kernel user namespaces failed: ${(err as Error).message.split("\n")[0]}`);
      }
    }
  } else if (process.platform === "win32") {
    helperPath = ensureWindowsSandboxHelper(cacheDir);
    if (!helperPath) {
      notes.push("Windows sandbox helper could not be compiled (.NET Framework csc.exe missing)");
    } else {
      const probeTmp = mkdtempSync(join(tmpdir(), "pf-sbx-probe-"));
      const probeEnv = buildSanitizedEnv(probeTmp);
      try {
        // Test Restricted Token + Low Integrity + Job Object first (primary Windows backend:
        // works unprivileged across all dev toolchains: node, git, npm, python, cargo, go, CLIs).
        try {
          execFileSync(
            helperPath,
            ["--mode", "restricted", "--cwd", probeTmp, "--rw", probeTmp, "--max-mem-mb", "512", "--max-procs", "16", "--", process.execPath, "-e", "process.exit(0)"],
            { timeout: 15_000, env: probeEnv, input: "", windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
          );
          available.push("win-restricted");
          notes.push("Windows Restricted Token + Low Integrity (NO_WRITE_UP) + Job Object ready");
        } catch (err) {
          const e = err as { stderr?: Buffer | string; message?: string };
          const detail = (e.stderr ? String(e.stderr).trim() : e.message?.split("\n")[0]) || "failed";
          notes.push(`Windows Restricted sandbox probe failed (${detail})`);
        }

        // Also probe Windows AppContainer (strictest: adds FS read + kernel network isolation when toolchains grant ALL APPLICATION PACKAGES RX).
        try {
          execFileSync(
            helperPath,
            ["--mode", "appcontainer", "--cwd", probeTmp, "--rw", probeTmp, "--max-mem-mb", "512", "--max-procs", "16", "--", process.execPath, "-e", "process.exit(0)"],
            { timeout: 15_000, env: probeEnv, input: "", windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
          );
          available.push("win-appcontainer");
          notes.push("Windows AppContainer + Job Object available");
        } catch {
          notes.push("Windows AppContainer optional (requires ALL APPLICATION PACKAGES ACL on runtime directories)");
        }
      } finally {
        try {
          rmSync(probeTmp, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }
  } else if (process.platform === "darwin") {
    const sb = "/usr/bin/sandbox-exec";
    if (existsSync(sb)) {
      try {
        execFileSync(sb, ["-p", "(version 1)(allow default)", "/usr/bin/true"], {
          timeout: 3000,
          stdio: ["ignore", "pipe", "pipe"],
        });
        available.push("seatbelt");
        helperPath = sb;
        notes.push("macOS Seatbelt (sandbox-exec) ready");
      } catch (err) {
        notes.push(`macOS sandbox-exec probe failed: ${(err as Error).message}`);
      }
    } else {
      notes.push("macOS sandbox-exec not found");
    }
  } else {
    notes.push(`No OS sandbox backend for platform ${process.platform}`);
  }

  probeCache = { key, available, helperPath, probeNotes: notes };
  return probeCache;
}

/** Detects available OS sandbox backends and resolves the active backend for the given config. */
export function detectSandbox(config: SandboxConfig = DEFAULT_SANDBOX_CONFIG, opts: { cacheDir?: string; forceRefresh?: boolean } = {}): SandboxStatus {
  if (opts.forceRefresh) clearSandboxProbeCache();
  const probe = probeHostBackends(opts.cacheDir);

  let active: ResolvedSandboxBackend = "none";
  let details = probe.probeNotes.join("; ");

  if (config.mode === "off" || config.backend === "none") {
    active = "none";
    details = "Execution sandbox disabled by configuration";
  } else if (config.backend !== "auto") {
    if (probe.available.includes(config.backend)) {
      active = config.backend;
    } else {
      active = "none";
      details = `Requested backend "${config.backend}" is unavailable on ${process.platform}. ${details}`;
    }
  } else if (probe.available.length > 0) {
    active = probe.available[0]!;
  }

  return {
    platform: process.platform,
    configuredMode: config.mode,
    configuredBackend: config.backend,
    activeBackend: active,
    availableBackends: [...probe.available],
    enforced: active !== "none",
    helperPath: probe.helperPath,
    details,
    features: featuresForBackend(active, config.allowNetwork),
  };
}

/** Builds a clean environment stripped of host secrets and pointed at the ephemeral sandbox temp dir. */
export function buildSanitizedEnv(sandboxTmp: string, extraEnv?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of SAFE_ENV_KEYS) {
    if (process.env[k]) env[k] = process.env[k]!;
  }
  env.HOME = sandboxTmp;
  env.USERPROFILE = sandboxTmp;
  env.APPDATA = sandboxTmp;
  env.LOCALAPPDATA = sandboxTmp;
  env.TEMP = sandboxTmp;
  env.TMP = sandboxTmp;
  env.TMPDIR = sandboxTmp;
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_AUTHOR_NAME = env.GIT_AUTHOR_NAME || "Private Forge";
  env.GIT_AUTHOR_EMAIL = env.GIT_AUTHOR_EMAIL || "forge@local";
  env.GIT_COMMITTER_NAME = env.GIT_COMMITTER_NAME || "Private Forge";
  env.GIT_COMMITTER_EMAIL = env.GIT_COMMITTER_EMAIL || "forge@local";
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v !== undefined) env[k] = v;
    }
  }
  return env;
}

/**
 * Executes a command inside the configured cross-platform OS sandbox:
 * - Linux: Bubblewrap (`bwrap`) with PID/IPC/UTS/(Net) namespaces & read-only root
 * - Windows: Native Win32 AppContainer or Restricted Token + Low Integrity (NO_WRITE_UP) + Job Object
 * - macOS: Seatbelt (`sandbox-exec`)
 *
 * When `config.mode === "strict"` and no OS sandbox backend is usable, fails closed (exit 126).
 */
export function runInSandbox(spec: SandboxRunSpec): Promise<SandboxRunResult> {
  const cfg = spec.config ?? DEFAULT_SANDBOX_CONFIG;
  const allowNetwork = spec.allowNetwork ?? cfg.allowNetwork;
  const status = detectSandbox(cfg, { cacheDir: spec.cacheDir });
  const maxStdout = spec.maxStdout ?? 24_000;
  const maxStderr = spec.maxStderr ?? 12_000;

  if (spec.signal?.aborted) {
    return Promise.resolve({
      code: 130,
      stdout: "",
      stderr: "[sandbox] execution aborted",
      backend: status.activeBackend,
      sandboxed: status.enforced,
      timedOut: false,
    });
  }

  if (!status.enforced && cfg.mode === "strict") {
    return Promise.resolve({
      code: 126,
      stdout: "",
      stderr: `Sandbox strict mode blocked execution: ${status.details}`,
      backend: "none",
      sandboxed: false,
      timedOut: false,
    });
  }

  const absCwd = resolve(spec.cwd);
  mkdirSync(absCwd, { recursive: true });
  const sandboxTmp = mkdtempSync(join(tmpdir(), "pf-sbx-"));
  const env = buildSanitizedEnv(sandboxTmp, spec.extraEnv);
  const gitPaths = resolveGitWorktreePaths(absCwd, spec.trustedRepoRoot);
  const roPaths = Array.from(new Set([...(cfg.extraRoPaths ?? []), ...(spec.extraRoPaths ?? [])])).filter((p) => existsSync(p));
  const rwPaths = Array.from(new Set([...(cfg.extraRwPaths ?? []), ...(spec.extraRwPaths ?? [])])).filter((p) => existsSync(p));

  const { exec: resolvedCmd, argv: resolvedArgs } = resolveExecCommand(spec.command, spec.args);
  const hostBin = findHostBinary(resolvedCmd) ?? resolvedCmd;

  let spawnCmd = hostBin;
  let spawnArgs = resolvedArgs;
  const backend = status.activeBackend;
  const sandboxed = status.enforced;

  if (backend === "bwrap" && status.helperPath) {
    spawnCmd = status.helperPath;
    spawnArgs = buildBubblewrapArgs({
      cwd: absCwd,
      command: hostBin,
      args: resolvedArgs,
      env,
      allowNetwork,
      readOnly: spec.readOnly,
      roPaths,
      rwPaths,
      gitPaths,
      sandboxTmp,
    });
  } else if ((backend === "win-restricted" || backend === "win-appcontainer") && status.helperPath) {
    spawnCmd = status.helperPath;
    const winArgs: string[] = [
      "--mode",
      backend === "win-appcontainer" ? "appcontainer" : "restricted",
      "--cwd",
      absCwd,
      "--max-mem-mb",
      String(cfg.maxMemoryMb),
      "--max-procs",
      String(cfg.maxProcesses),
      "--rw",
      sandboxTmp,
    ];
    if (!spec.readOnly) {
      winArgs.push("--rw", absCwd);
      for (const g of gitPaths) winArgs.push("--rw", g);
    } else {
      winArgs.push("--ro", absCwd);
      for (const g of gitPaths) winArgs.push("--ro", g);
    }
    for (const r of rwPaths) winArgs.push("--rw", r);
    for (const r of roPaths) winArgs.push("--ro", r);
    if (allowNetwork) winArgs.push("--allow-network");
    winArgs.push("--", hostBin, ...resolvedArgs);
    spawnArgs = winArgs;
  } else if (backend === "seatbelt" && status.helperPath) {
    spawnCmd = status.helperPath;
    const profile = buildSeatbeltProfile({
      cwd: absCwd,
      sandboxTmp,
      allowNetwork,
      readOnly: spec.readOnly,
      rwPaths,
      gitPaths,
    });
    spawnArgs = ["-p", profile, hostBin, ...resolvedArgs];
  }

  return new Promise<SandboxRunResult>((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";

    // bwrap and the Windows helper kill the whole process tree themselves; the other backends need it done here.
    const killsOwnTree = backend === "bwrap" || backend === "win-restricted" || backend === "win-appcontainer";
    const ownGroup = !killsOwnTree && process.platform !== "win32";
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: absCwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: ownGroup,
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killGrace);
      spec.signal?.removeEventListener("abort", onAbort);
      try {
        rmSync(sandboxTmp, { recursive: true, force: true });
      } catch {
        /* ignore windows handle delay */
      }
      resolvePromise({
        code,
        stdout: stdout.slice(0, maxStdout),
        stderr: stderr.slice(0, maxStderr),
        backend,
        sandboxed,
        timedOut,
      });
    };

    const killChild = () => {
      try {
        if (ownGroup && child.pid) process.kill(-child.pid, "SIGKILL");
        else if (!killsOwnTree && child.pid) {
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
        } else child.kill();
      } catch {
        /* already gone */
      }
    };

    const onAbort = () => {
      stderr += "\n[sandbox] execution aborted";
      killChild();
      finish(130);
    };

    spec.signal?.addEventListener("abort", onAbort, { once: true });

    let killGrace: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      stderr += `\n[sandbox] timed out after ${spec.timeoutMs}ms`;
      killChild();
      // "close" waits for every process holding the pipes: a survivor must not hang the agent run.
      killGrace = setTimeout(() => finish(124), KILL_GRACE_MS);
    }, spec.timeoutMs);

    child.stdout.on("data", (d: string) => {
      if (stdout.length < maxStdout + 4096) stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      if (stderr.length < maxStderr + 4096) stderr += d;
    });
    child.on("error", (err) => {
      stderr += (stderr ? "\n" : "") + err.message;
      finish(127);
    });
    child.on("close", (code) => {
      finish(timedOut ? 124 : code ?? 1);
    });

    if (spec.stdinData !== undefined) {
      child.stdin.write(spec.stdinData);
    }
    child.stdin.end();
  });
}
