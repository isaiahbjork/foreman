import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ForemanError } from "./config.ts";
import { isSecretPath } from "./policy.ts";

/**
 * The few git operations foreman needs. Workers never run git; foreman does,
 * and treats each worktree as untrusted: a worker can write files there, so git
 * is never pointed at a worktree's own .git link, never reads config or hooks
 * from it, and never inherits foreman's environment.
 */

const FOREMAN_AUTHOR = {
  GIT_AUTHOR_NAME: "foreman",
  GIT_AUTHOR_EMAIL: "foreman@localhost",
  GIT_COMMITTER_NAME: "foreman",
  GIT_COMMITTER_EMAIL: "foreman@localhost",
};

/** Config that could run a program, applied to every call regardless of the repository's settings. */
export const SAFE_GIT = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.pager=cat",
];

export function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  try {
    return execFileSync("git", [...SAFE_GIT, ...args], {
      cwd,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: process.env.HOME ?? tmpdir(),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        ...env,
      },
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
 * worktree, so a fix starts from the rejected attempt's commit. Returns the
 * worktree's git directory inside the main repository.
 */
export function ensureWorktree(repo: string, dir: string, branch: string, base: string): string {
  if (!existsSync(dir)) {
    mkdirSync(dirname(dir), { recursive: true });
    const exists = git(repo, ["branch", "--list", branch]) !== "";
    git(repo, exists ? ["worktree", "add", dir, branch] : ["worktree", "add", "-b", branch, dir, base]);
  }
  const gitDir = worktreeGitDir(repo, dir);
  checkGitLink(dir, gitDir);
  return gitDir;
}

/** Finds the worktree's admin folder from the main repository's side, never from the worktree's .git file. */
function worktreeGitDir(repo: string, dir: string): string {
  const common = resolve(repo, git(repo, ["rev-parse", "--git-common-dir"]));
  const want = realpathSync(dir);
  for (const id of readdirSync(join(common, "worktrees"))) {
    const admin = join(common, "worktrees", id);
    const link = readFileSync(join(admin, "gitdir"), "utf8").trim();
    if (existsSync(dirname(link)) && realpathSync(dirname(link)) === want) return admin;
  }
  throw new ForemanError(`${dir} is not a worktree of ${repo}`);
}

/** The worktree's .git must still be the file git wrote, pointing at its admin folder. */
export function checkGitLink(dir: string, gitDir: string): void {
  const link = join(dir, ".git");
  const ok =
    existsSync(link) &&
    lstatSync(link).isFile() &&
    (() => {
      const target = /^gitdir: (.+)$/m.exec(readFileSync(link, "utf8"))?.[1]?.trim();
      return !!target && existsSync(target) && realpathSync(target) === realpathSync(gitDir);
    })();
  if (!ok)
    throw new ForemanError(`the worktree's .git link was changed; foreman will not run git there (${dir})`);
}

/** git on a worktree, with its git directory given explicitly. */
function wt(dir: string, gitDir: string, args: string[], env: Record<string, string> = {}): string {
  checkGitLink(dir, gitDir);
  return git(dir, ["--git-dir", gitDir, "--work-tree", dir, ...args], env);
}

export function resolveRef(cwd: string, ref: string): string {
  return git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]);
}

/**
 * Commits everything the worker changed, except secrets files (an eval plants
 * a .env in every worktree). Returns the new commit, or null if nothing changed.
 * Throws if the worktree's .git link was tampered with.
 */
export function commitWork(
  dir: string,
  gitDir: string,
  message: string,
): { sha: string | null; skipped: string[] } {
  const status = wt(dir, gitDir, ["status", "--porcelain", "-z", "--untracked-files=all", "--no-renames"]);
  const paths = status
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(3));
  const skipped = paths.filter((p) => isSecretPath(p));
  const keep = paths.filter((p) => !isSecretPath(p));
  if (keep.length === 0) return { sha: null, skipped };
  wt(dir, gitDir, ["add", "-A", "--", ...keep]);
  if (wt(dir, gitDir, ["diff", "--cached", "--name-only"]) === "") return { sha: null, skipped };
  wt(dir, gitDir, ["commit", "-q", "--no-verify", "-m", message], FOREMAN_AUTHOR);
  return { sha: wt(dir, gitDir, ["rev-parse", "HEAD"]), skipped };
}

/** Diffs are read from the main repository: branch commits live in its object store. */
export function changedFiles(repo: string, base: string, head: string): string[] {
  const out = git(repo, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", `${base}...${head}`]);
  return out ? out.split("\n") : [];
}

export function diff(repo: string, base: string, head: string): string {
  // git() trims its output; a patch needs its final newline to apply.
  const patch = git(repo, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", `${base}...${head}`]);
  return patch ? patch + "\n" : "";
}

/**
 * A clean, detached checkout of one commit, for the judge and the eval to run
 * tests in. It holds only committed files (never the worker's untracked .env)
 * and a .git link that foreman wrote. node_modules is linked from the main
 * repository when there is one. Remove it with the returned function.
 */
export function checkout(repo: string, sha: string): { dir: string; remove: () => void } {
  // The real path: Claude Code reports physical paths, and macOS's temp folder is behind a symlink.
  const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "foreman-check-"))), "tree");
  git(repo, ["worktree", "add", "--detach", dir, sha]);
  const modules = join(repo, "node_modules");
  if (existsSync(modules) && !existsSync(join(dir, "node_modules")))
    symlinkSync(modules, join(dir, "node_modules"));
  return {
    dir,
    remove: () => {
      git(repo, ["worktree", "remove", "--force", dir]);
      rmSync(dirname(dir), { recursive: true, force: true });
    },
  };
}

/** Copies a folder into a fresh repository with one commit on `main`. Used by eval and the sample runs. */
export function initRepo(dir: string): string {
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "--no-verify", "-m", "Starting point"], FOREMAN_AUTHOR);
  return resolveRef(dir, "HEAD");
}
