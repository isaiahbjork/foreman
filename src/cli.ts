#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ForemanError, loadConfig, type Config } from "./config.ts";
import { claudeDriver } from "./drivers/claude.ts";
import { scriptDriver } from "./drivers/script.ts";
import { formatReport, gate, replayEval, runEval, type EvalReport } from "./eval.ts";
import { exportView } from "./export.ts";
import { judge, openPullRequest, run, stop } from "./foreman.ts";
import { claudeRubric, scriptedRubric } from "./judge.ts";
import { Ledger } from "./ledger.ts";
import type { Driver } from "./worker.ts";

const USAGE = `foreman: run Claude Code workers on briefs, each in its own git worktree

  foreman run [brief...]        start a worker per brief (all briefs if none named)
  foreman stop [brief]          the kill switch: end every running worker, or one
  foreman judge [brief...]      run the tests and the rubric on each finished attempt
  foreman pr <brief>            push a passed branch and open a pull request (gh)
  foreman status                every attempt, its result and its cost
  foreman log <brief>           the latest attempt's tool calls and policy decisions
  foreman eval                  score the eval tasks; --gate fails on a regression
  foreman export --out FILE     write the ledger as JSON for the run viewer

options
  --config FILE      foreman.yaml (default: ./foreman.yaml)
  --driver NAME      claude (default) or script, the test double
  --scripts DIR      the test double's scripts (with --driver script)
  --replay DIR       eval: re-check a recorded eval instead of running workers
  --gate             eval: compare with eval/baseline.json and exit 1 if worse
  --label NAME       eval: the name in the report and the baseline (default: the driver)
  --out DIR|FILE     eval: where the report and patches go; export: the JSON file
  --dry-run          pr: print the commands instead of running them
`;

async function main(): Promise<number> {
  const { values, positionals } = (() => {
    try {
      return parseArgs({
        allowPositionals: true,
        options: {
          config: { type: "string", default: "foreman.yaml" },
          driver: { type: "string", default: "claude" },
          scripts: { type: "string" },
          replay: { type: "string" },
          gate: { type: "boolean", default: false },
          label: { type: "string" },
          out: { type: "string" },
          eval: { type: "string", default: "eval/eval.yaml" },
          source: { type: "string", default: "sample" },
          note: { type: "string", default: "" },
          "eval-report": { type: "string" },
          "dry-run": { type: "boolean", default: false },
          help: { type: "boolean", short: "h", default: false },
        },
      });
    } catch (err) {
      throw new ForemanError(`${(err as Error).message}\n\n${USAGE}`);
    }
  })();
  const [command, ...args] = positionals;
  if (!command || values.help) {
    process.stdout.write(USAGE);
    return command ? 0 : 2;
  }
  const log = (line: string) => process.stdout.write(line + "\n");

  const pickDriver = (): { driver: Driver; model: (c: Config) => string } => {
    if (values.driver === "claude") return { driver: claudeDriver, model: (c) => c.worker.model };
    if (values.driver === "script") {
      if (!values.scripts) throw new ForemanError("--driver script needs --scripts DIR");
      return { driver: scriptDriver(resolve(values.scripts)), model: () => "test double" };
    }
    throw new ForemanError(`unknown driver ${values.driver}; use claude or script`);
  };

  if (command === "eval") {
    const evalFile = resolve(values.eval);
    const label = values.label ?? (values.replay ? "replay" : values.driver);
    const work = resolve(".foreman", "eval", label);
    let report: EvalReport;
    if (values.replay) {
      report = replayEval({ evalFile, from: resolve(values.replay), work, log });
    } else {
      const { driver, model } = pickDriver();
      const out = resolve(values.out ?? join(".foreman", "eval-out", label));
      report = await runEval({ evalFile, driver, model, label, work, out, log });
    }
    log("");
    log(formatReport(report));
    if (!values.gate) return 0;
    const result = gate(report, join(dirname(evalFile), "baseline.json"), label);
    for (const line of result.lines) log(line);
    return result.ok ? 0 : 1;
  }

  const config = loadConfig(values.config);
  const ledger = new Ledger(join(config.state, "ledger.sqlite"));

  switch (command) {
    case "run": {
      const { driver, model } = pickDriver();
      return run({ config, ledger, driver, model: model(config), names: args, log }).then((ws) =>
        ws.some((w) => w.status === "failed") ? 1 : 0,
      );
    }
    case "stop":
      log(`stop requested: ${stop(config, args[0])}`);
      return 0;
    case "judge": {
      const rubric =
        values.driver === "script" ? scriptedRubric(resolve(values.scripts ?? "")) : claudeRubric;
      return judge({ config, ledger, rubric, names: args, log }).then((done) => {
        if (done.length === 0 && args.length === 0)
          log("nothing to judge: every finished attempt has a verdict");
        return 0;
      });
    }
    case "pr": {
      if (!args[0]) throw new ForemanError("foreman pr <brief>");
      log(openPullRequest({ config, ledger, name: args[0], dryRun: values["dry-run"] }));
      return 0;
    }
    case "status": {
      for (const w of ledger.workers()) {
        const j = ledger.judgement(w.id);
        log(
          `${w.name.padEnd(22)} attempt ${w.attempt}  ${w.status.padEnd(8)} ${j ? (j.verdict === "pass" ? "passed " : "rejected") : "not judged"}  ${String(w.tool_calls).padStart(3)} calls  ${String(w.refusals).padStart(2)} refused  $${w.usd.toFixed(2)}`,
        );
      }
      return 0;
    }
    case "log": {
      const w = args[0] ? ledger.latest(args[0]) : undefined;
      if (!w) throw new ForemanError(`no attempt named ${args[0] ?? "(none given)"}`);
      for (const s of ledger.steps(w.id)) {
        if (s.kind === "model")
          log(
            `${String(s.seq).padStart(3)}  model  ${s.input_tokens ?? 0} in / ${s.output_tokens ?? 0} out${s.usd ? `  $${s.usd.toFixed(4)}` : ""}`,
          );
        else
          log(
            `${String(s.seq).padStart(3)}  ${(s.tool ?? "").padEnd(6)} ${s.status.padEnd(8)} ${s.rule ?? ""}${s.reason ? `: ${s.reason}` : ""}  ${(s.input ?? "").slice(0, 100)}`,
          );
      }
      return 0;
    }
    case "export": {
      if (!values.out) throw new ForemanError("foreman export --out FILE");
      const evalReport = values["eval-report"]
        ? (JSON.parse(readFileSync(values["eval-report"], "utf8")) as EvalReport)
        : null;
      const view = exportView({
        config,
        ledger,
        source: values.source === "recorded" ? "recorded" : "sample",
        note: values.note,
        evalReport,
      });
      mkdirSync(dirname(resolve(values.out)), { recursive: true });
      writeFileSync(values.out, JSON.stringify(view, null, 1) + "\n");
      log(`wrote ${values.out}`);
      return 0;
    }
    default:
      process.stderr.write(USAGE);
      return 2;
  }
}

Promise.resolve()
  .then(main)
  .then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`foreman: ${err instanceof ForemanError ? err.message : (err as Error).stack}\n`);
      process.exitCode = err instanceof ForemanError ? 2 : 1;
    },
  );
