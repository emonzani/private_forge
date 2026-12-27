import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

function escapes(rel: string): boolean {
  return isAbsolute(rel) || /^\.\.([/\\]|$)/.test(rel);
}

/** Matches `.git` and the spellings Windows resolves to it: other case, trailing dots/spaces, NTFS streams, 8.3 name. */
function touchesGit(rel: string): boolean {
  return rel.split(/[/\\]/).some((seg) => /^(\.git|git~\d+)$/i.test(seg.split(":")[0]!.replace(/[. ]+$/, "")));
}

/** Real path of `path`, or of its closest existing parent when it is about to be created. Throws on dangling links. */
function realExistingPath(path: string): string {
  for (let cur = path; ; cur = dirname(cur)) {
    try {
      lstatSync(cur);
    } catch (err) {
      if (dirname(cur) === cur) throw err;
      continue;
    }
    return realpathSync(cur);
  }
}

/**
 * Resolves an agent-supplied path inside the workspace. File tools run in the server process, outside the OS
 * sandbox, so links are followed here: a link may not lead out of `root`, except for reads into `readRoot`
 * (the main repository, where a worktree's linked `node_modules` lives).
 */
export function resolveInWorkspace(root: string, rel: string, readRoot?: string): string {
  const full = resolve(root, rel.replace(/^[/\\]+/, ""));
  const lexical = relative(root, full);
  const denied = new Error(`Path "${rel}" escapes workspace or touches .git`);
  if (escapes(lexical) || touchesGit(lexical)) throw denied;

  const real = realExistingPath(full);
  const allowed = [root, ...(readRoot ? [readRoot] : [])].some((base) => {
    const inBase = relative(realpathSync(base), real);
    return !escapes(inBase) && !touchesGit(inBase);
  });
  if (!allowed) throw denied;
  return full;
}
