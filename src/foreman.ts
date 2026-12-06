import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ForemanError, loadBriefs, type Brief, type Config } from "./config.ts";
import { judgeWorker, pullRequestBody, type Rubric } from "./judge.ts";
import type { Judgement, Ledger, Worker } from "./ledger.ts";
import { git, SAFE_GIT } from "./worktree.ts";
import { buildSkillsPlugin, clearStop, runWorker, stopFile, type Driver } from "./worker.ts";

/** The commands, as functions. cli.ts parses arguments and prints; this does the work. */

export type Log = (line: string) => void;

export async function run(o: {
  config: Config;
  ledger: Ledger;
  driver: Driver;
  model: string;
  names?: string[];
  label?: string;
  log?: Log;
}): Promise<Worker[]> {
  const log = o.log ?? (() => {});
  const briefs = loadBriefs(o.config, o.names);
  const todo: { brief: Brief; attempt: number; report: string | null }[] = [];
  for (const brief of briefs) {
    const prev = o.ledger.latest(brief.name);
    const verdict = prev ? o.ledger.judgement(prev.id) : undefined;
    if (verdict?.verdict === "pass") {
      log(
        `${brief.name}: attempt ${prev!.attempt} already passed the judge; open its pull request with \`foreman pr ${brief.name}\``,
      );
      continue;
    }
    if (prev && !verdict && prev.status === "done") {
      log(
        `${brief.name}: attempt ${prev.attempt} has not been judged yet; run \`foreman judge ${brief.name}\` first`,
      );
      continue;
    }
    todo.push({ brief, attempt: (prev?.attempt ?? 0) + 1, report: verdict?.report ?? null });
  }
  if (!todo.length) return [];

  clearStop(
    o.config,
    todo.map((t) => t.brief.name),
  );
  const skills = buildSkillsPlugin(o.config);
  const runRow = o.ledger.startRun("run", o.driver.name, o.label ?? todo.map((t) => t.brief.name).join(", "));
  log(
    `run ${runRow.id}: ${todo.length} worker(s), ${o.config.parallel} at a time, driver ${o.driver.name}${skills ? `, skills ${skills.version}` : ""}`,
  );

  const workers = await pool(todo, o.config.parallel, async (t) => {
    log(`${t.brief.name}: attempt ${t.attempt} started${t.report ? " with the judge's report" : ""}`);
    const w = await runWorker({
      config: o.config,
      brief: t.brief,
      ledger: o.ledger,
      run: runRow,
      driver: o.driver,
      skills,
      model: o.model,
      judgeReport: t.report,
      attempt: t.attempt,
    });
    log(
      `${t.brief.name}: ${w.status}${w.stop_reason ? ` (${w.stop_reason})` : ""}, ${w.tool_calls} tool calls, ${w.refusals} refused, $${w.usd.toFixed(2)}`,
    );
    return w;
  });
  o.ledger.endRun(runRow.id);
  return workers;
}

export async function judge(o: {
  config: Config;
  ledger: Ledger;
  rubric: Rubric;
  names?: string[];
  log?: Log;
}): Promise<Judgement[]> {
  const log = o.log ?? (() => {});
  const out: Judgement[] = [];
  for (const brief of loadBriefs(o.config, o.names)) {
    const worker = o.ledger.latest(brief.name);
    if (!worker) {
      if (o.names?.length) log(`${brief.name}: no attempt to judge`);
      continue;
    }
    if (o.ledger.judgement(worker.id)) {
      if (o.names?.length) log(`${brief.name}: attempt ${worker.attempt} is already judged`);
      continue;
    }
    if (worker.status === "running") {
      log(`${brief.name}: attempt ${worker.attempt} is still running`);
      continue;
    }
    const j = await judgeWorker({ config: o.config, ledger: o.ledger, worker, brief, rubric: o.rubric });
    if (j.verdict === "pass") {
      const dir = join(o.config.state, "prs");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, `${brief.name}.md`),
        pullRequestBody({ brief, worker, judgement: j, refusals: refusals(o.ledger, worker.id) }),
      );
    }
    const failed = (JSON.parse(j.criteria) as { met: boolean }[]).filter((c) => !c.met).length;
    log(
      `${brief.name}: ${j.verdict === "pass" ? "PASSED" : "REJECTED"} (tests ${j.tests_passed ? "pass" : "fail"}, ${failed} of ${brief.doneWhen.length} criteria unmet${j.scope_ok ? "" : ", files outside the brief"})` +
        (j.verdict === "pass"
          ? `; pull request body in .foreman/prs/${brief.name}.md`
          : `; report in .foreman/reports/${brief.name}-${worker.attempt}.md`),
    );
    out.push(j);
  }
  return out;
}

export function refusals(ledger: Ledger, workerId: string) {
  return ledger
    .steps(workerId)
    .filter((s) => s.status === "refused")
    .map((s) => ({ tool: s.tool ?? "", rule: s.rule ?? "", reason: s.reason ?? "" }));
}

/**
 * Pushes the commit the judge passed and opens a pull request with gh. Never to
 * the base branch: the branch is foreman/<name>, and a person merges it. Both
 * commands run from the main repository, never from the worker's worktree, with
 * git hooks, fsmonitor and pager turned off; the push keeps the user's own
 * environment and git config because it needs their credentials.
 */
export function openPullRequest(o: {
  config: Config;
  ledger: Ledger;
  name: string;
  dryRun?: boolean;
}): string {
  const worker = o.ledger.latest(o.name);
  if (!worker) throw new ForemanError(`no attempt at ${o.name} in the ledger`);
  const j = o.ledger.judgement(worker.id);
  if (j?.verdict !== "pass" || !worker.head_sha)
    throw new ForemanError(`${o.name} attempt ${worker.attempt} has not passed the judge; nothing to open`);
  const body = join(o.config.state, "prs", `${o.name}.md`);
  const cmds = [
    ["git", ...SAFE_GIT, "push", "origin", `${worker.head_sha}:refs/heads/${worker.branch}`],
    [
      "gh",
      "pr",
      "create",
      "--base",
      o.config.base,
      "--head",
      worker.branch,
      "--title",
      worker.title,
      "--body-file",
      body,
    ],
  ];
  const quote = (a: string) => (/^[\w./:@=-]+$/.test(a) ? a : `'${a.replaceAll("'", `'\\''`)}'`);
  if (o.dryRun) return cmds.map((c) => c.map(quote).join(" ")).join("\n");

  const { root } = o.config;
  if (!git(root, ["remote"]).split("\n").includes("origin"))
    throw new ForemanError(`this repository has no "origin" remote. The pull request body is in ${body}`);
  const tip = git(root, ["rev-parse", `refs/heads/${worker.branch}`]);
  if (tip !== worker.head_sha)
    throw new ForemanError(
      `${worker.branch} is at ${tip.slice(0, 7)}, not the commit the judge passed (${worker.head_sha.slice(0, 7)}); judge it again`,
    );
  try {
    execFileSync("gh", ["--version"], { stdio: "ignore" });
  } catch {
    throw new ForemanError(
      `gh (GitHub CLI) is not installed, so nothing was pushed. The pull request body is in ${body}`,
    );
  }
  execFileSync(cmds[0]![0]!, cmds[0]!.slice(1), { cwd: root, stdio: "inherit" });
  return execFileSync(cmds[1]![0]!, cmds[1]!.slice(1), { cwd: root, encoding: "utf8" }).trim();
}

/** The kill switch. Running workers check for the file twice a second and end their session. */
export function stop(config: Config, name?: string): string {
  mkdirSync(config.state, { recursive: true });
  const file = stopFile(config, name);
  writeFileSync(file, new Date().toISOString() + "\n");
  return file;
}

async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(lanes);
  return out;
}
