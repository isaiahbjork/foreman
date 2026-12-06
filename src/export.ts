import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import type { EvalReport } from "./eval.ts";
import { pathMap, scrubPaths } from "./eval.ts";
import type { Criterion } from "./judge.ts";
import type { Ledger, Run, Step, Worker } from "./ledger.ts";

/**
 * The run viewer's data: every run, worker, step and judgement in the ledger,
 * with machine paths rewritten (<worktree>, <repo>, ~) so it can be published.
 */

export interface WorkerView extends Worker {
  steps: Step[];
  judgement: {
    verdict: "pass" | "fail";
    tests_passed: boolean;
    scope_ok: boolean;
    criteria: Criterion[];
    summary: string;
    judge: string;
    usd: number;
    report: string;
  } | null;
  pull_request: string | null;
}

export interface RunView extends Run {
  workers: WorkerView[];
}

export interface ViewData {
  source: "recorded" | "sample";
  note: string;
  generated_at: string;
  runs: RunView[];
  eval: EvalReport | null;
}

const SECRET_SHAPES = [
  /sk-ant-[A-Za-z0-9_-]{8,}/,
  /ANTHROPIC_API_KEY=\S+/,
  /CLAUDE_CODE_OAUTH_TOKEN=\S+/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

export function exportView(o: {
  config: Config;
  ledger: Ledger;
  source: ViewData["source"];
  note: string;
  evalReport: EvalReport | null;
}): ViewData {
  const runs = o.ledger.runs().filter((r) => r.kind === "run");
  const view: ViewData = {
    source: o.source,
    note: o.note,
    generated_at: new Date().toISOString(),
    runs: runs.map((run) => ({
      ...run,
      workers: o.ledger.workers(run.id).map((w) => {
        const map = pathMap(o.config, join(o.config.state, "worktrees", w.name));
        const scrub = (s: string | null) => (s === null ? null : scrubPaths(s, map));
        const j = o.ledger.judgement(w.id);
        const prFile = join(o.config.state, "prs", `${w.name}.md`);
        return {
          ...w,
          final_message: scrub(w.final_message),
          prompt: scrubPaths(w.prompt, map),
          steps: o.ledger
            .steps(w.id)
            .map((s) => ({ ...s, input: scrub(s.input), output: scrub(s.output), reason: scrub(s.reason) })),
          judgement: j
            ? {
                verdict: j.verdict,
                tests_passed: j.tests_passed === 1,
                scope_ok: j.scope_ok === 1,
                criteria: JSON.parse(scrubPaths(j.criteria, map)) as Criterion[],
                summary: scrubPaths(j.summary, map),
                judge: j.judge,
                usd: j.usd,
                report: scrubPaths(j.report, map),
              }
            : null,
          pull_request:
            j?.verdict === "pass" && existsSync(prFile)
              ? scrubPaths(readFileSync(prFile, "utf8"), map)
              : null,
        };
      }),
    })),
    eval: o.evalReport,
  };
  const text = JSON.stringify(view);
  for (const shape of SECRET_SHAPES) {
    if (shape.test(text))
      throw new Error(
        `refusing to export: the run data contains something shaped like a credential (${shape.source})`,
      );
  }
  return view;
}
