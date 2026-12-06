import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { ForemanError } from "../config.ts";
import { commandEnv } from "../exec.ts";
import type { Driver, WorkerJob } from "../worker.ts";

/**
 * The test double. It is not a model: it replays a fixed list of tool calls that
 * a person wrote, one file per brief, through the same policy, ledger, worktree
 * and caps as a Claude worker. The tools really run (files are edited, tests
 * are run), so everything downstream (commit, judge, eval) is exercised for
 * real. It lets the tests and CI run the whole pipeline with no key.
 */

const Step = z
  .object({ tool: z.enum(["Read", "Write", "Edit", "Bash"]) })
  .catchall(z.unknown())
  .transform(({ tool, ...input }) => ({ tool, input: input as Record<string, unknown> }));

const Verdict = z.strictObject({
  verdict: z.enum(["pass", "fail"]),
  criteria: z.array(z.strictObject({ met: z.boolean(), evidence: z.string() })),
  summary: z.string(),
});

const ScriptFile = z.strictObject({
  attempts: z.array(z.strictObject({ steps: z.array(Step), final: z.string() })).min(1),
  /** What the test judge says about each attempt. Tests and scope are still checked for real. */
  judge: z.array(Verdict).optional(),
});

export type Script = z.infer<typeof ScriptFile>;
export type ScriptedVerdict = z.infer<typeof Verdict>;

export function loadScript(dir: string, name: string): Script {
  const path = join(dir, `${name}.yaml`);
  if (!existsSync(path))
    throw new ForemanError(`the test double has no script for ${name} (looked for ${path})`);
  const parsed = ScriptFile.safeParse(parseYaml(readFileSync(path, "utf8")));
  if (!parsed.success) {
    throw new ForemanError(
      `${path} is not valid:\n${parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n")}`,
    );
  }
  return parsed.data;
}

const str = (v: unknown, field: string): string => {
  if (typeof v !== "string") throw new Error(`${field} must be a string`);
  return v;
};

/** Runs a command without blocking, so workers that run in parallel really overlap. */
function sh(command: string, cwd: string): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn("/bin/sh", ["-c", command], { cwd, env: commandEnv(), timeout: 120_000 });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d));
    child.stderr.on("data", (d: Buffer) => (out += d));
    child.on("error", fail);
    child.on("close", (code, signal) =>
      code === 0 ? done(out.trim()) : fail(new Error(`exit code ${code ?? signal}\n${out.trim()}`)),
    );
  });
}

async function execute(tool: string, input: Record<string, unknown>, cwd: string): Promise<string> {
  switch (tool) {
    case "Read":
      return readFileSync(str(input.file_path, "file_path"), "utf8");
    case "Write": {
      const path = str(input.file_path, "file_path");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, str(input.content, "content"));
      return `Wrote ${path}`;
    }
    case "Edit": {
      const path = str(input.file_path, "file_path");
      const before = readFileSync(path, "utf8");
      const oldString = str(input.old_string, "old_string");
      const count = before.split(oldString).length - 1;
      if (count !== 1) throw new Error(`old_string found ${count} times in ${path}; it must be found once`);
      writeFileSync(
        path,
        before.replace(oldString, () => str(input.new_string, "new_string")),
      );
      return `Edited ${path}`;
    }
    case "Bash":
      return sh(str(input.command, "command"), cwd);
    default:
      throw new Error(`the test double does not run ${tool}`);
  }
}

export function scriptDriver(dir: string): Driver {
  return {
    name: "script",
    async run(job: WorkerJob) {
      const script = loadScript(dir, job.brief.name);
      const attempt = script.attempts[Math.min(job.worker.attempt, script.attempts.length) - 1]!;
      for (const step of attempt.steps) {
        await new Promise((next) => setImmediate(next));
        if (job.signal.aborted) return { status: "stopped", stopReason: "aborted", finalMessage: null };
        const input = { ...step.input };
        // Claude Code passes absolute paths; the scripts are written relative to the worktree.
        for (const key of ["file_path", "path"]) {
          if (typeof input[key] === "string" && !isAbsolute(input[key]))
            input[key] = resolve(job.cwd, input[key]);
        }
        const { seq, decision } = job.before({ tool: step.tool, input });
        if (!decision.allow) continue;
        const started = Date.now();
        try {
          job.after(seq, "ok", await execute(step.tool, input, job.cwd), Date.now() - started);
        } catch (err) {
          job.after(seq, "error", (err as Error).message, Date.now() - started);
        }
      }
      return { status: "done", stopReason: null, finalMessage: attempt.final.trim(), usd: 0, turns: 0 };
    },
  };
}
