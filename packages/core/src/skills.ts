import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface LoadedSkill {
  name: string;
  description: string;
  body: string;
  path: string;
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx < 1) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    meta[k] = v;
  }
  return { meta, body: m[2]!.trim() };
}

/** Strips Claude-Code-specific meta directives (like "Call the Skill tool..." or "/setup-matt-pocock-skills"). */
function sanitizeForLocalRuntime(body: string): string {
  return body
    .replace(/^.*Call the Skill tool.*$/gim, "")
    .replace(/^.*\/setup-matt-pocock-skills.*$/gim, "")
    .replace(/This may mean searching through session logs on this machine\./gim, "All session logs and checkpoints are already provided in the prompt.")
    .replace(/Explore the repo to understand the current state of the codebase, if you haven't already\./gim, "Use the repository context, glossary, ADRs, and documentation already provided in this prompt.")
    .replace(/If you have not already explored the codebase, do so to understand the current state of the code\./gim, "Use the repository context, glossary, ADRs, and documentation already provided in this prompt.")
    .replace(/then publish it to the project issue tracker\./gim, "and output it directly as Markdown.")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Runtime loader for SKILL.md files (mattpocock_skills conventions). */
export class SkillRegistry {
  private cache = new Map<string, LoadedSkill>();

  constructor(private skillsDir: string) {
    this.reload();
  }

  /**
   * Loads `<skillsDir>/<name>/SKILL.md` and, one level deeper, `<skillsDir>/<category>/<name>/SKILL.md`,
   * so SKILLS_DIR can point straight at an upstream checkout that groups skills by category
   * (e.g. mattpocock/skills: `skills/engineering/tdd/SKILL.md`). A flat skill wins over a nested one.
   */
  reload(): void {
    this.cache.clear();
    if (!existsSync(this.skillsDir)) return;
    const nested: Array<{ dir: string; dirName: string }> = [];
    for (const entry of readdirSync(this.skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const dir = resolve(this.skillsDir, entry.name);
      if (existsSync(resolve(dir, "SKILL.md"))) {
        this.load(dir, entry.name);
        continue;
      }
      for (const sub of readdirSync(dir, { withFileTypes: true })) {
        if (sub.isDirectory() && existsSync(resolve(dir, sub.name, "SKILL.md"))) {
          nested.push({ dir: resolve(dir, sub.name), dirName: sub.name });
        }
      }
    }
    for (const n of nested) this.load(n.dir, n.dirName, false);
  }

  private load(dir: string, dirName: string, overwrite = true): void {
    const file = resolve(dir, "SKILL.md");
    const { meta, body } = parseFrontmatter(readFileSync(file, "utf8"));
    const name = meta.name || dirName;
    if (!overwrite && this.cache.has(name)) return;
    this.cache.set(name, { name, description: meta.description || "", body, path: file });
  }

  list(): LoadedSkill[] {
    return [...this.cache.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): LoadedSkill | undefined {
    return this.cache.get(name);
  }

  /**
   * Composes a skill prompt for local LLM execution, expanding composite skills
   * directly into the prompt (e.g. `grill-with-docs` -> `grilling` + `domain-modeling`)
   * without emitting meta "Call the Skill tool" instructions.
   */
  compose(name: string): string {
    const primary = this.get(name);
    if (!primary) return `Follow best software engineering practices for "${name}".`;

    if (name === "grill-with-docs") {
      const parts: string[] = [
        "# Skill: grill-with-docs",
        "You are running a relentless grilling and domain-modeling interview. Both `grilling` and `domain-modeling` instructions are already loaded below — follow them directly in plain Markdown. Do NOT call any `Skill` tool or emit `<tool_call>` tags.",
      ];
      const g = this.get("grilling");
      const dm = this.get("domain-modeling");
      if (g) parts.push(`## Grilling Instructions\n${sanitizeForLocalRuntime(g.body)}`);
      if (dm) parts.push(`## Domain Modeling Instructions\n${sanitizeForLocalRuntime(dm.body)}`);
      return parts.join("\n\n---\n\n");
    }

    const parts = [`# Skill: ${primary.name}\n${sanitizeForLocalRuntime(primary.body)}`];
    if (name === "implement") {
      const tdd = this.get("tdd");
      if (tdd) parts.push(`## TDD Discipline\n${sanitizeForLocalRuntime(tdd.body)}`);
    } else if (name === "retro") {
      const wfa = this.get("writing-for-agents");
      if (wfa) parts.push(`## Writing for Agents\n${sanitizeForLocalRuntime(wfa.body)}`);
    }
    return parts.join("\n\n---\n\n");
  }
}
