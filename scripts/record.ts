import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, type Config } from "../src/config.ts";
import { claudeDriver } from "../src/drivers/claude.ts";
import { scriptDriver } from "../src/drivers/script.ts";
import { formatReport, runEval } from "../src/eval.ts";
import { exportView } from "../src/export.ts";
import { judge, run } from "../src/foreman.ts";
import { claudeRubric, scriptedRubric } from "../src/judge.ts";
import { Ledger } from "../src/ledger.ts";
import { initRepo } from "../src/worktree.ts";

/**
 * The whole story in one command, on a fresh copy of the sample app:
 *   1. three briefs run in parallel, each in its own worktree;
 *   2. the judge scores each branch; a rejected one runs again with the report;
 *   3. the five eval tasks run with hidden tests;
 *   4. everything is exported for the run viewer.
 *
 *   npm run sample   the test double (scripted/), no key, $0
 *   npm run record   Claude, through the Agent SDK; writes recordings/
 */

const { values } = parseArgs({
  options: {
    driver: { type: "string", default: "script" },
    out: { type: "string", default: ".foreman/sample" },
  },
});
const live = values.driver === "claude";
const label = live ? "recorded" : "sample";
const out = resolve(values.out);
const maxUsd = Number(process.env.FOREMAN_RECORD_MAX_USD ?? 10);
const log = (line: string) => process.stdout.write(line + "\n");

const driver = live ? claudeDriver : scriptDriver(resolve("scripted/run"));
const rubric = live ? claudeRubric : scriptedRubric(resolve("scripted/run"));
const model = (c: Config) => (live ? c.worker.model : "test double");

const work = resolve(".foreman", label, "roastery");
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
cpSync(resolve("examples/sample-app"), work, {
  recursive: true,
  filter: (src) => !/[/\\](\.foreman|node_modules|\.git)$/.test(src),
});
initRepo(work);
const config = loadConfig(join(work, "foreman.yaml"));
const ledger = new Ledger(join(config.state, "ledger.sqlite"));

const spent = () =>
  (ledger.db.prepare(`SELECT COALESCE(SUM(usd),0) s FROM workers`).get() as { s: number }).s +
  (ledger.db.prepare(`SELECT COALESCE(SUM(usd),0) s FROM judgements`).get() as { s: number }).s;
const checkSpend = (phase: string) => {
  log(`spent so far: $${spent().toFixed(2)} (after ${phase})`);
  if (spent() > maxUsd) throw new Error(`stopping: spend passed FOREMAN_RECORD_MAX_USD ($${maxUsd})`);
};

log(`== 1. three briefs in parallel (${driver.name})`);
await run({ config, ledger, driver, model: model(config), log, label: "three features in parallel" });
checkSpend("the parallel run");

log(`== 2. judge`);
const verdicts = await judge({ config, ledger, rubric, log });
checkSpend("judging");
const rejected = verdicts.filter((j) => j.verdict === "fail").map((j) => ledger.worker(j.worker_id)!.name);
if (rejected.length) {
  log(`== 2b. rerun ${rejected.join(", ")} with the judge's report`);
  await run({
    config,
    ledger,
    driver,
    model: model(config),
    names: rejected,
    log,
    label: "second attempt from the judge's report",
  });
  await judge({ config, ledger, rubric, names: rejected, log });
  checkSpend("the second attempt");
}

log(`== 3. eval`);
const evalDriver = live ? claudeDriver : scriptDriver(resolve("scripted/eval"));
const evalReport = await runEval({
  evalFile: resolve("eval/eval.yaml"),
  driver: evalDriver,
  model,
  label,
  work: resolve(".foreman", label, "eval"),
  out: join(out, "eval"),
  maxUsd: maxUsd - spent(),
  log,
});
log(formatReport(evalReport));

log(`== 4. export`);
const note = live
  ? `Recorded ${new Date().toISOString().slice(0, 10)}: Claude Code workers through the Agent SDK (${config.worker.model}), judged by ${config.judge.model}.`
  : "Sample data: the scripted test double in scripted/, not a model. It shows the pipeline (worktrees, policy, ledger, judge, eval); it says nothing about how Claude would do.";
const view = exportView({ config, ledger, source: live ? "recorded" : "sample", note, evalReport });
mkdirSync(out, { recursive: true });
writeFileSync(join(out, "run.json"), JSON.stringify(view, null, 1) + "\n");
log(`wrote ${join(values.out, "run.json")}; total spend $${(spent() + evalReport.usd).toFixed(2)}`);
ledger.close();
