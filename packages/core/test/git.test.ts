import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorktree, executeMerge, removeWorktree, type MergePolicy } from "../src/git.ts";

const LOCAL_MERGE: MergePolicy = { target: "local", strategy: "merge", approval: "human", deleteBranch: false };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
}

describe("git safety", () => {
  let tmp: string;
  let repo: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(os.tmpdir(), "pforge-git-"));
    repo = join(tmp, "repo");
    mkdirSync(repo);
    git(repo, "init", "-b", "main");
    writeFileSync(join(repo, "app.txt"), "v1\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "init");
    git(repo, "checkout", "-b", "feature-x");
    writeFileSync(join(repo, "feature.txt"), "feature\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "feature");
    git(repo, "checkout", "-b", "user-work", "main");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const merge = () =>
    executeMerge({
      projectId: "p1",
      repoDir: repo,
      baseBranch: "main",
      featureBranch: "feature-x",
      policy: LOCAL_MERGE,
      title: "merge feature",
      body: "",
    });

  it("refuses to merge over uncommitted changes and leaves them intact", async () => {
    writeFileSync(join(repo, "app.txt"), "uncommitted user edit\n");
    await expect(merge()).rejects.toThrow(/uncommitted changes/);
    expect(readFileSync(join(repo, "app.txt"), "utf8")).toBe("uncommitted user edit\n");
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("user-work");
  });

  it("merges and restores the branch the user had checked out", async () => {
    const res = await merge();
    expect(res.ok).toBe(true);
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("user-work");
    expect(git(repo, "show", "main:feature.txt")).toBe("feature");
  });

  it("removeWorktree never deletes a directory that is not a registered worktree", async () => {
    const victim = join(tmp, "victim");
    mkdirSync(victim);
    writeFileSync(join(victim, "keep.txt"), "important\n");
    await removeWorktree(repo, victim);
    expect(existsSync(join(victim, "keep.txt"))).toBe(true);

    const wt = await createWorktree({ repoDir: repo, worktreeRoot: join(tmp, "wts"), baseBranch: "main", featureBranch: "feature-y" });
    expect(existsSync(wt)).toBe(true);
    await removeWorktree(repo, wt);
    expect(existsSync(wt)).toBe(false);
  });

  it("recreates a worktree whose directory was deleted outside git", async () => {
    const opts = { repoDir: repo, worktreeRoot: join(tmp, "wts"), baseBranch: "main", featureBranch: "feature-z" };
    rmSync(await createWorktree(opts), { recursive: true, force: true });
    expect(existsSync(join(await createWorktree(opts), "app.txt"))).toBe(true);
  });

  it("can repeat a squash merge whose push failed", async () => {
    const squash = () =>
      executeMerge({
        projectId: "p1",
        repoDir: repo,
        baseBranch: "main",
        featureBranch: "feature-x",
        policy: { target: "remote-direct", strategy: "squash", approval: "human", deleteBranch: false },
        title: "squash feature",
        body: "",
      });
    await expect(squash()).rejects.toThrow(); // no "origin" yet
    git(tmp, "init", "--bare", "origin.git");
    git(repo, "remote", "add", "origin", join(tmp, "origin.git"));
    expect((await squash()).ok).toBe(true);
    expect(git(repo, "show", "origin/main:feature.txt")).toBe("feature");
  });
});
