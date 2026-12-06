import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let scratchHome: string | undefined;

/**
 * The environment for commands foreman runs itself (tests, the test double's
 * Bash): PATH and an empty HOME outside the worktree, so tools that write caches
 * or logs under HOME don't leave files in the branch. Nothing else is inherited.
 */
export function commandEnv(): Record<string, string> {
  scratchHome ??= mkdtempSync(join(tmpdir(), "foreman-home-"));
  return { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: scratchHome };
}

export function runTests(cwd: string, command: string, minutes = 5): { passed: boolean; output: string } {
  const r = spawnSync("/bin/sh", ["-c", command], {
    cwd,
    encoding: "utf8",
    timeout: minutes * 60_000,
    env: commandEnv(),
  });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  return { passed: r.status === 0, output: output.length > 4000 ? `...\n${output.slice(-4000)}` : output };
}
