import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildWizardTools } from "../src/agent.ts";
import { describeRepoGuardrails } from "../src/guardrails.ts";
import { retroSignals } from "../src/pipeline.ts";
import { SkillRegistry } from "../src/skills.ts";

describe("retroSignals", () => {
  const smoothRuns = [
    { stage: "implement:T-1.1", status: "completed" },
    { stage: "code-review:T-1.1:standards", status: "completed" },
    { stage: "code-review:T-1.1:spec", status: "completed" },
    { stage: "task-review:T-1:spec", status: "completed" },
  ];

  it("skips retro after a smooth feature run", () => {
    expect(retroSignals({ type: "feature" }, smoothRuns, [])).toEqual([]);
  });

  it("runs retro on repeated reviews, failures, system pauses, human send-backs and bugs", () => {
    const repeated = [...smoothRuns, { stage: "code-review:T-1.1:spec", status: "completed" }];
    expect(retroSignals({ type: "feature" }, repeated, []).join()).toMatch(/several rounds/);
    expect(retroSignals({ type: "feature" }, [...smoothRuns, { stage: "implement:T-1.2", status: "failed" }], []).join()).toMatch(/failed/);
    expect(
      retroSignals({ type: "feature" }, smoothRuns, [{ eventType: "paused", actor: "system", fromStatus: "review", toStatus: "review" }]),
    ).toHaveLength(1);
    expect(
      retroSignals({ type: "feature" }, smoothRuns, [
        { eventType: "status_changed", actor: "alice", fromStatus: "completed", toStatus: "in_progress" },
      ]),
    ).toHaveLength(1);
    expect(retroSignals({ type: "bug" }, smoothRuns, [])).toHaveLength(1);
  });
});

describe("describeRepoGuardrails", () => {
  it("reports check scripts, CI and missing guardrails", () => {
    const dir = mkdtempSync(join(os.tmpdir(), "pforge-guard-"));
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { lint: "eslint .", test: "vitest" } }));
      mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
      writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "on: push\n");
      const out = describeRepoGuardrails(dir);
      expect(out).toContain("- lint: eslint .");
      expect(out).toContain(".github/workflows: ci.yml");
      expect(out).toMatch(/Absent:.*\.husky/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SkillRegistry", () => {
  it("loads flat skills and category-nested skills, preferring the flat one", () => {
    const dir = mkdtempSync(join(os.tmpdir(), "pforge-skills-"));
    try {
      const write = (rel: string, name: string, body: string) => {
        mkdirSync(join(dir, rel), { recursive: true });
        writeFileSync(join(dir, rel, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\n${body}\n`);
      };
      write("engineering/tdd", "tdd", "nested tdd");
      write("productivity/grilling", "grilling", "nested grilling");
      write("tdd", "tdd", "flat tdd");
      const reg = new SkillRegistry(dir);
      expect(reg.list().map((s) => s.name)).toEqual(["grilling", "tdd"]);
      expect(reg.get("tdd")?.body).toBe("flat tdd");
      expect(reg.get("grilling")?.body).toBe("nested grilling");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("buildWizardTools", () => {
  it("lets the grill read the repo and record knowledge, but never write files or run commands", () => {
    const names = buildWizardTools().map((t) => t.function.name).sort();
    expect(names).toEqual(["adr_create", "docs_read", "glossary_upsert", "grep", "list_files", "read_file"]);
  });
});
