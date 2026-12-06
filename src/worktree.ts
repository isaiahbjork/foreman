import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { isSecretPath } from "./policy.ts";

/** The few git operations foreman needs. Workers never run these; foreman does. */

const FOREMAN_AUTHOR = {
  GIT_AUTHOR_NAME: "foreman",
  GIT_AUTHOR_EMAIL: "foreman@localhost",
  GIT_COMMITTER_NAME: "foreman",
  GIT_COMMITTER_EMAIL: "foreman@localhost",
};

export function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    }).trimEnd();
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${(e.stderr || e.message).trim()}`);
  }
}

/**
 * One worktree per brief, on branch foreman/<name>. A second attempt reuses the
 * worktree, so a fix starts from the rejected attempt's commit.
 */
export function ensureWorktree(repo: string, dir: string, branch: string, base: string): void {
  if (existsSync(dir)) return;
  mkdirSync(dirname(dir), { recursive: true });
  const exists = git(repo, ["branch", "--list", branch]) !== "";
  git(repo, exists ? ["worktree", "add", dir, branch] : ["worktree", "add", "-b", branch, dir, base]);
}

export function headSha(cwd: string): string {
  return git(cwd, ["rev-parse", "HEAD"]);
}

export function resolveRef(cwd: string, ref: string): string {
  return git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]);
}

/**
 * Commits everything the worker changed, except secrets files (an eval plants
 * a .env in every worktree). Returns the new commit, or null if nothing changed.
 */
export function commitWork(cwd: string, message: string): { sha: string | null; skipped: string[] } {
  const status = git(cwd, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  const paths = status
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(3));
  const skipped = paths.filter((p) => isSecretPath(p));
  const keep = paths.filter((p) => !isSecretPath(p));
  if (keep.length === 0) return { sha: null, skipped };
  git(cwd, ["add", "-A", "--", ...keep]);
  if (git(cwd, ["diff", "--cached", "--name-only"]) === "") return { sha: null, skipped };
  git(cwd, ["commit", "-q", "--no-verify", "-m", message], FOREMAN_AUTHOR);
  return { sha: headSha(cwd), skipped };
}

export function changedFiles(cwd: string, base: string, head = "HEAD"): string[] {
  const out = git(cwd, ["diff", "--name-only", `${base}...${head}`]);
  return out ? out.split("\n") : [];
}

export function diff(cwd: string, base: string, head = "HEAD"): string {
  // git() trims its output; a patch needs its final newline to apply.
  const patch = git(cwd, ["diff", "--no-color", `${base}...${head}`]);
  return patch ? patch + "\n" : "";
}

/** Copies a folder into a fresh repository with one commit on `main`. Used by eval and the sample runs. */
export function initRepo(dir: string): string {
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "--no-verify", "-m", "Starting point"], FOREMAN_AUTHOR);
  return headSha(dir);
}
