import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

/**
 * Helpers for reading local documentation folders and Company Brain HiveVault project cells.
 */
export function readDocsFolder(docsDir: string, maxChars = 24_000): string {
  const root = resolve(docsDir);
  if (!existsSync(root)) return "";
  const priority = ["AGENTS.md", "README.md", "index.md", "GLOSSARY.md"];
  const parts: string[] = [];
  let used = 0;

  const addFile = (filePath: string) => {
    if (used >= maxChars || !existsSync(filePath)) return;
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      return;
    }
    const rel = relative(root, filePath).replace(/\\/g, "/");
    const budget = maxChars - used;
    const snippet = raw.length > budget ? raw.slice(0, budget) + "\n… (truncated)" : raw;
    parts.push(`### docs/${rel}\n${snippet}`);
    used += snippet.length;
  };

  for (const name of priority) addFile(resolve(root, name));

  const walk = (dir: string, depth = 0) => {
    if (depth > 3 || used >= maxChars) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (/\.(md|txt)$/i.test(entry.name) && !(depth === 0 && priority.includes(entry.name))) addFile(full);
    }
  };
  walk(root);
  return parts.join("\n\n");
}

export function writeDocsFile(docsDir: string, relPath: string, content: string): void {
  const root = resolve(docsDir);
  const clean = relPath.replace(/^\/+/, "").replace(/\\/g, "/");
  if (clean.includes("..")) throw new Error("Invalid docs path");
  const full = resolve(root, clean);
  const r = relative(root, full);
  if (isAbsolute(r) || r.startsWith("..")) throw new Error("Path escapes docs folder");
  mkdirSync(resolve(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
}

export interface HiveConfig {
  url: string;
  slug: string;
  apiKey?: string | null;
}

export const HIVE_SECTIONS = [
  "specifiche",
  "analisi-funzionale",
  "analisi-tecnica",
  "analisi-architetturale",
  "indice-codice",
  "documenti",
] as const;

/** Client for Company Brain HiveVault project cells (/api/projects/:slug). */
export class HiveClient {
  constructor(private cfg: HiveConfig) {}

  private base(): string {
    return this.cfg.url.replace(/\/+$/, "");
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (this.cfg.apiKey) h.authorization = `Bearer ${this.cfg.apiKey}`;
    return h;
  }

  async overview(): Promise<{
    vault?: { id: string; slug: string; name: string };
    sections?: { section: string; title: string; tldr?: string; version?: number }[];
  }> {
    const res = await fetch(`${this.base()}/api/projects/${encodeURIComponent(this.cfg.slug)}`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`HiveVault HTTP ${res.status}`);
    return (await res.json()) as {
      vault?: { id: string; slug: string; name: string };
      sections?: { section: string; title: string; tldr?: string; version?: number }[];
    };
  }

  async readSection(section: string): Promise<{ markdown: string; version?: number }> {
    const res = await fetch(
      `${this.base()}/api/projects/${encodeURIComponent(this.cfg.slug)}/docs/${encodeURIComponent(section)}`,
      { headers: this.headers(), signal: AbortSignal.timeout(15_000) },
    );
    if (!res.ok) throw new Error(`HiveVault read ${section}: HTTP ${res.status}`);
    return (await res.json()) as { markdown: string; version?: number };
  }

  async writeSection(section: string, markdown: string, summary: string, commit?: string): Promise<void> {
    let baseVersion: number | undefined;
    try {
      const cur = await this.readSection(section);
      baseVersion = cur.version;
    } catch {
      /* section may not exist yet */
    }
    const res = await fetch(
      `${this.base()}/api/projects/${encodeURIComponent(this.cfg.slug)}/docs/${encodeURIComponent(section)}`,
      {
        method: "PUT",
        headers: this.headers(),
        body: JSON.stringify({ markdown, summary, baseVersion, commit }),
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (!res.ok) throw new Error(`HiveVault write ${section}: HTTP ${res.status}`);
  }

  async readContext(maxChars = 20_000): Promise<string> {
    try {
      const info = await this.overview();
      const parts: string[] = [];
      let used = 0;
      for (const s of info.sections ?? []) {
        if (used >= maxChars || !s.version) continue;
        try {
          const doc = await this.readSection(s.section);
          const budget = maxChars - used;
          const body = doc.markdown.length > budget ? doc.markdown.slice(0, budget) + "\n… (truncated)" : doc.markdown;
          parts.push(`### hive/${s.section}\n${body}`);
          used += body.length;
        } catch {
          /* skip unreadable section */
        }
      }
      return parts.join("\n\n");
    } catch {
      return "";
    }
  }
}
