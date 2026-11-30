import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export type SandboxMode = "auto" | "strict" | "off";
export type SandboxBackend = "auto" | "bwrap" | "win-restricted" | "win-appcontainer" | "seatbelt" | "none";

export interface SandboxConfig {
  mode: SandboxMode;
  backend: SandboxBackend;
  allowNetwork: boolean;
  maxMemoryMb: number;
  maxProcesses: number;
  extraRoPaths: string[];
  extraRwPaths: string[];
}

export const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
  mode: "auto",
  backend: "auto",
  allowNetwork: true,
  maxMemoryMb: 2048,
  maxProcesses: 64,
  extraRoPaths: [],
  extraRwPaths: [],
};

export interface AppConfig {
  port: number;
  host: string;
  databaseUrl: string;
  dataDir: string;
  masterKey: string;
  defaultLlmUrl: string;
  defaultLlmName: string;
  defaultLlmKind: string;
  webDir: string;
  skillsDir: string;
  /** OS sandbox for agent `bash` calls; defaults to DEFAULT_SANDBOX_CONFIG when omitted. */
  sandbox?: SandboxConfig;
}

const SANDBOX_MODES: SandboxMode[] = ["auto", "strict", "off"];
const SANDBOX_BACKENDS: SandboxBackend[] = ["auto", "bwrap", "win-restricted", "win-appcontainer", "seatbelt", "none"];

function loadSandboxConfig(): SandboxConfig {
  const mode = (process.env.SANDBOX_MODE || DEFAULT_SANDBOX_CONFIG.mode) as SandboxMode;
  const backend = (process.env.SANDBOX_BACKEND || DEFAULT_SANDBOX_CONFIG.backend) as SandboxBackend;
  if (!SANDBOX_MODES.includes(mode)) throw new Error(`Invalid SANDBOX_MODE "${mode}" (expected ${SANDBOX_MODES.join("|")})`);
  if (!SANDBOX_BACKENDS.includes(backend)) {
    throw new Error(`Invalid SANDBOX_BACKEND "${backend}" (expected ${SANDBOX_BACKENDS.join("|")})`);
  }
  const net = process.env.SANDBOX_ALLOW_NETWORK;
  return {
    ...DEFAULT_SANDBOX_CONFIG,
    mode,
    backend,
    allowNetwork: net === undefined || net === "" ? DEFAULT_SANDBOX_CONFIG.allowNetwork : !/^(0|false|no|off)$/i.test(net),
  };
}

/** Loads .env if present (without overwriting already-set process.env vars). */
export function loadDotEnv(cwd = process.cwd()): void {
  const file = resolve(cwd, ".env");
  if (!existsSync(file)) return;
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

export function loadConfig(cwd = process.cwd()): AppConfig {
  loadDotEnv(cwd);
  return {
    port: Number(process.env.PORT || 3900),
    host: process.env.HOST || "0.0.0.0",
    databaseUrl: process.env.DATABASE_URL || "pglite://./data/pglite",
    dataDir: resolve(cwd, process.env.DATA_DIR || "./data"),
    masterKey: process.env.MASTER_KEY || "",
    defaultLlmUrl: process.env.DEFAULT_LLM_URL || "http://127.0.0.1:8000",
    defaultLlmName: process.env.DEFAULT_LLM_NAME || "Local llama.cpp",
    defaultLlmKind: process.env.DEFAULT_LLM_KIND || "llamacpp",
    webDir: resolve(cwd, process.env.WEB_DIR || "packages/web/dist"),
    skillsDir: resolve(cwd, process.env.SKILLS_DIR || "skills"),
    sandbox: loadSandboxConfig(),
  };
}
