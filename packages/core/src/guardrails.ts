import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

const GUARDRAIL_FILES = [
  ".husky",
  ".pre-commit-config.yaml",
  "lefthook.yml",
  ".lefthook.yml",
  ".gitlab-ci.yml",
  "CODING_STANDARDS.md",
  "CONTRIBUTING.md",
  "AGENTS.md",
  "CLAUDE.md",
  "eslint.config.js",
  "eslint.config.mjs",
  ".eslintrc.json",
  ".eslintrc.cjs",
  "biome.json",
  ".prettierrc",
  "tsconfig.json",
  "pyproject.toml",
  "ruff.toml",
  "Makefile",
];

function lineCount(path: string): number | null {
  try {
    return readFileSync(path, "utf8").split(/\r?\n/).length;
  } catch {
    return null;
  }
}

/**
 * Deterministic snapshot of a repo's automated guardrails (check scripts, hooks, CI, standards files),
 * so the tool-less retro can judge "is there a guardrail?" from facts instead of guessing.
 */
export function describeRepoGuardrails(repoDir: string): string {
  const root = resolve(repoDir);
  const out: string[] = [];

  const pkgPath = resolve(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const scripts = (JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> }).scripts ?? {};
      const names = Object.keys(scripts);
      out.push(
        names.length
          ? `package.json scripts:\n${names.map((n) => `- ${n}: ${scripts[n]}`).join("\n")}`
          : "package.json has no scripts",
      );
    } catch {
      out.push("package.json is not valid JSON");
    }
  }

  const present: string[] = [];
  const missing: string[] = [];
  for (const name of GUARDRAIL_FILES) {
    const full = resolve(root, name);
    if (!existsSync(full)) {
      missing.push(name);
      continue;
    }
    const lines = statSync(full).isFile() ? lineCount(full) : null;
    present.push(lines === null ? name : `${name} (${lines} lines)`);
  }

  const workflowsDir = resolve(root, ".github", "workflows");
  if (existsSync(workflowsDir)) {
    const files = readdirSync(workflowsDir).filter((f) => /\.ya?ml$/i.test(f));
    present.push(files.length ? `.github/workflows: ${files.join(", ")}` : ".github/workflows (empty)");
  } else {
    missing.push(".github/workflows");
  }

  out.push(`Present: ${present.join("; ") || "none"}`);
  out.push(`Absent: ${missing.join(", ") || "none"}`);
  return out.join("\n");
}
