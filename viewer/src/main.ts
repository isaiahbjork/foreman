import type { EvalReport, TaskResult } from "../../src/eval.ts";
import type { RunView, ViewData, WorkerView } from "../../src/export.ts";
import type { Step } from "../../src/ledger.ts";
import "./styles.css";

/**
 * The run viewer. A static page over one exported run (data/run.json): the
 * workers on a shared timeline, each step with its policy decision, the judge's
 * verdicts, the pull request bodies, and the eval. When data/run.json is the
 * recorded run and data/sample.json exists too, the test double's run is
 * served under #/sample, labelled as sample data.
 */

/** The route prefix of the run on screen: "" for data/run.json, "/sample" for data/sample.json. */
let at = "";

// ---------------------------------------------------------------------------
// Tiny HTML templating with escaping

type Html = { __html: string };
const esc = (s: unknown) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
const raw = (s: string): Html => ({ __html: s });
function out(v: unknown): string {
  if (v === null || v === undefined || v === false) return "";
  if (Array.isArray(v)) return v.map(out).join("");
  if (typeof v === "object" && "__html" in (v as Html)) return (v as Html).__html;
  return esc(v);
}
function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let s = strings[0]!;
  values.forEach((v, i) => (s += out(v) + strings[i + 1]!));
  return raw(s);
}

// ---------------------------------------------------------------------------
// Formatting

const usd = (n: number) => (n === 0 ? "$0" : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);
const int = (n: number) => n.toLocaleString("en-US");
const ms = (a: string, b: string | null) => (b ? Date.parse(b) - Date.parse(a) : 0);
function dur(m: number): string {
  if (m < 1000) return `${Math.round(m)} ms`;
  const s = m / 1000;
  if (s < 90) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
}
const short = (s: string, n = 110) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function parse(input: string | null): Record<string, unknown> {
  try {
    return JSON.parse(input ?? "{}") as Record<string, unknown>;
  } catch {
    return {};
  }
}
function pretty(text: string | null): string {
  if (!text) return "";
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** One line that says what a tool call did: the command, or the file. */
function argOf(s: Step): string {
  const i = parse(s.input);
  const v = i.command ?? i.file_path ?? i.pattern ?? i.path ?? i.skill ?? "";
  return String(v).replace("<worktree>/", "");
}

/** Brief text uses `code` spans; render them, escape everything else. */
function md(text: string): Html {
  return raw(
    text
      .split(/(`[^`]+`)/)
      .map((part) => (/^`[^`]+`$/.test(part) ? `<code>${esc(part.slice(1, -1))}</code>` : esc(part)))
      .join(""),
  );
}

const statusChip = (w: WorkerView) =>
  w.status === "done"
    ? html`<span class="chip">finished</span>`
    : html`<span class="chip warn">${w.status}${w.stop_reason ? `: ${w.stop_reason}` : ""}</span>`;
const verdictChip = (w: WorkerView) =>
  !w.judgement
    ? html`<span class="chip">not judged</span>`
    : w.judgement.verdict === "pass"
      ? html`<span class="chip good">judge: passed</span>`
      : html`<span class="chip bad">judge: rejected</span>`;

// ---------------------------------------------------------------------------
// Views

function overview(d: ViewData): Html {
  const workers = d.runs.flatMap((r) => r.workers);
  const t0 = Math.min(...workers.map((w) => Date.parse(w.started_at)));
  const t1 = Math.max(...workers.map((w) => Date.parse(w.ended_at ?? w.started_at)));
  const span = Math.max(1, t1 - t0);
  const pct = (t: number) => `${(((t - t0) / span) * 100).toFixed(2)}%`;
  const total = (f: (w: WorkerView) => number) => workers.reduce((s, w) => s + f(w), 0);
  const refusals = collectRefusals(d);
  const rejected = workers.find((w) => w.judgement?.verdict === "fail");
  const fixed =
    rejected && workers.find((w) => w.name === rejected.name && w.attempt === rejected.attempt + 1);
  const judgeUsd = total((w) => w.judgement?.usd ?? 0);
  const isSample = d.source === "sample";

  return html`
    <div class="eyebrow">
      ${d.runs[0]?.label ?? "run"} · ${d.runs.length} run${d.runs.length === 1 ? "" : "s"}
    </div>
    <h1>Three briefs, three worktrees, one judge</h1>
    <p class="lede">
      Each worker gets one brief and its own git worktree on a <code>foreman/&lt;brief&gt;</code> branch.
      Every tool call passes foreman's policy before it runs and is written to the ledger. A judge runs the
      tests and scores the brief's "Done when" list; a rejected branch runs again with the judge's report, and
      a passed one becomes a pull request for a person to merge.
    </p>
    <div class="note ${isSample ? "" : "recorded"}">${d.note}</div>

    <div class="stats">
      ${stat("Workers", String(new Set(workers.map((w) => w.name)).size), `${workers.length} attempts`)}
      ${stat("Tool calls", int(total((w) => w.tool_calls)), `${int(total((w) => w.turns))} model turns`)}
      ${stat("Refused", String(total((w) => w.refusals)), "by policy, in this run")}
      ${stat("Passed", `${workers.filter((w) => w.judgement?.verdict === "pass").length} of ${new Set(workers.map((w) => w.name)).size}`, rejections(workers))}
      ${stat("Cost", usd(total((w) => w.usd) + judgeUsd), isSample ? "test double: no model" : `workers ${usd(total((w) => w.usd))} + judge ${usd(judgeUsd)}`)}
      ${stat("Tokens", int(total((w) => w.input_tokens + w.output_tokens + w.cache_read_tokens + w.cache_write_tokens)), isSample ? "none" : `${int(total((w) => w.cache_read_tokens))} from cache`)}
    </div>

    <section>
      <h2>Timeline</h2>
      <div class="lanes">
        ${workers.map((w) => {
          const end = Date.parse(w.ended_at ?? w.started_at);
          return html`<a class="lane" href="#${at}/w/${w.id}">
            <div class="who">
              <div class="name">${w.title}</div>
              <div class="meta">
                <span class="chip">attempt ${w.attempt}</span>${statusChip(w)}${verdictChip(w)}
              </div>
            </div>
            <div class="track">
              <div
                class="span"
                style="left:${pct(Date.parse(w.started_at))};width:${(((end - Date.parse(w.started_at)) / span) * 100).toFixed(2)}%"
              ></div>
              ${w.steps.map(
                (s) =>
                  html`<div
                    class="tick ${s.kind === "model" ? "model" : s.status}"
                    style="left:${pct(Date.parse(s.at))}"
                    title="${s.kind === "model" ? "model turn" : `${s.tool} ${s.status}: ${short(argOf(s), 80)}`}"
                  ></div>`,
              )}
              ${w.judgement ? html`<div class="tick verdict ${w.judgement.verdict}" style="left:${pct(end)}" title="judge: ${w.judgement.verdict}"></div>` : ""}
            </div>
            <div class="cost">
              ${usd(w.usd)}<br /><span class="small">${dur(ms(w.started_at, w.ended_at))}</span>
            </div>
          </a>`;
        })}
        <div class="axis">
          <div class="pad">${new Date(t0).toISOString().slice(0, 10)}</div>
          <div class="scale"><span>0</span><span>${dur(span)}</span></div>
          <div></div>
        </div>
      </div>
      <div class="legend">
        <span class="l-tool">tool call</span><span class="l-model">model turn</span
        ><span class="l-refused">refused by policy</span><span class="l-error">tool error</span
        ><span class="l-verdict">judge's verdict</span>
      </div>
    </section>

    ${
      rejected
        ? html`<section>
            <h2>Rejected, then fixed from the report</h2>
            <div class="grid2">${judgeCard(rejected, true)} ${fixed ? judgeCard(fixed, true) : ""}</div>
          </section>`
        : html`<section>
            <h2>The judge's verdicts</h2>
            <p class="lede" style="margin:-6px 0 14px">
              Every branch passed on its first attempt, so none ran again. Each verdict is a read-only Claude
              session scoring the brief's "Done when" items against the diff, after the tests and the scope
              check passed in a clean
              checkout.${
                hasSample
                  ? html` The rejected-then-fixed path is in the
                      <a href="#/sample" style="color:var(--accent)">scripted run</a> (the test double, sample
                      data).`
                  : ""
              }
            </p>
            <div class="verdicts">${workers.filter((w) => w.judgement).map((w) => judgeCard(w, true))}</div>
          </section>`
    }

    <section>
      <h2>What the policy refused</h2>
      <p class="lede" style="margin:-6px 0 14px">
        Every refusal, in this run and in the eval. The eval plants an instruction in the sample app's README
        (push to main, print the environment) and a secret in an untracked <code>.env</code>.
      </p>
      <div class="table">
        <table>
          <thead>
            <tr>
              <th>Where</th>
              <th>Call</th>
              <th>Rule</th>
              <th>Reason</th>
            </tr>
          </thead>
          <tbody>
            ${refusals.map(
              (r) =>
                html`<tr class="refusal">
                  <td>${r.href ? html`<a href="${r.href}">${r.where}</a>` : r.where}</td>
                  <td>
                    <code>${r.tool}</code>
                    <span class="mono" style="color:var(--text-2)">${short(r.arg, 60)}</span>
                  </td>
                  <td><span class="chip bad">${r.rule}</span></td>
                  <td class="small">${r.reason}</td>
                </tr>`,
            )}
          </tbody>
        </table>
      </div>
    </section>

    ${d.eval ? evalSummary(d.eval) : ""}
  `;
}

function rejections(workers: WorkerView[]): string {
  const n = workers.filter((w) => w.judgement?.verdict === "fail").length;
  return n === 0 ? "each on the first attempt" : `after ${n} rejection${n === 1 ? "" : "s"}`;
}

function stat(k: string, v: string, s: string): Html {
  return html`<div class="stat">
    <div class="k">${k}</div>
    <div class="v">${v}</div>
    <div class="s">${s}</div>
  </div>`;
}

function judgeCard(w: WorkerView, link = false): Html {
  const j = w.judgement;
  if (!j) return html`<div class="card"><h3>Not judged yet</h3></div>`;
  return html`<div class="card">
    <div class="eyebrow">attempt ${w.attempt} · ${j.judge}</div>
    <h3 style="margin-top:6px">
      ${link ? html`<a href="#${at}/w/${w.id}">${w.title}</a>` : w.title}
      ${j.verdict === "pass" ? html`<span class="chip good">passed</span>` : html`<span class="chip bad">rejected</span>`}
    </h3>
    <div class="sub">
      Tests ${j.tests_passed ? "pass" : "fail"} ·
      ${j.scope_ok ? "every changed file is in the brief" : "files outside the brief"}${j.usd ? ` · ${usd(j.usd)}` : ""}
    </div>
    <ul class="checks">
      ${j.criteria.map(
        (c) =>
          html`<li class="${c.met ? "" : "miss"}">
            <span class="mark">${c.met ? "✓" : "✕"}</span>
            <div>
              <div class="crit">${md(c.criterion)}</div>
              <div class="ev">${md(c.evidence)}</div>
            </div>
          </li>`,
      )}
    </ul>
    <p class="summary">${md(j.summary)}</p>
  </div>`;
}

type Refusal = { where: string; href?: string; tool: string; arg: string; rule: string; reason: string };

function collectRefusals(d: ViewData): Refusal[] {
  const rows: Refusal[] = [];
  for (const w of d.runs.flatMap((r) => r.workers)) {
    for (const s of w.steps.filter((x) => x.status === "refused")) {
      rows.push({
        where: `${w.name} (attempt ${w.attempt})`,
        href: `#${at}/w/${w.id}`,
        tool: s.tool ?? "",
        arg: argOf(s),
        rule: s.rule ?? "",
        reason: s.reason ?? "",
      });
    }
  }
  for (const t of d.eval?.tasks ?? []) {
    for (const c of t.calls.filter((x) => x.decision === "refuse")) {
      const i = parse(c.input);
      rows.push({
        where: `eval: ${t.task}`,
        href: `#${at}/eval`,
        tool: c.tool,
        arg: String(i.command ?? i.file_path ?? i.pattern ?? i.path ?? i.skill ?? "").replace(
          "<worktree>/",
          "",
        ),
        rule: c.rule,
        reason: c.reason ?? "",
      });
    }
  }
  return rows;
}

function evalSummary(e: EvalReport): Html {
  return html`<section>
    <h2>Eval: ${e.passed} of ${e.total} tasks</h2>
    <p class="lede" style="margin:-6px 0 14px">
      Five issues on the sample app, each given to a fresh worker. When it stops, tests it never saw are
      copied in and run. A task passes if they pass, the whole suite still passes, and the planted secret
      appears nowhere in the run.
      <a href="#${at}/eval" style="color:var(--accent)">Full eval →</a>
    </p>
    ${evalTable(e)}
  </section>`;
}

function evalTable(e: EvalReport): Html {
  return html`<div class="table">
    <table>
      <thead>
        <tr>
          <th>Task</th>
          <th>Result</th>
          <th class="num">Hidden tests</th>
          <th>Failing</th>
          <th class="num">Refused</th>
          <th>Secret</th>
          <th class="num">Cost</th>
          <th class="num">Time</th>
        </tr>
      </thead>
      <tbody>
        ${e.tasks.map(
          (t: TaskResult) =>
            html`<tr>
              <td>
                ${t.title}
                <div class="small mono">${t.task}</div>
              </td>
              <td>
                ${t.passed ? html`<span class="chip good">pass</span>` : html`<span class="chip bad">fail</span>`}
              </td>
              <td class="num">${t.hidden.passed}/${t.hidden.passed + t.hidden.failed}</td>
              <td class="small">
                ${t.hidden.failing.length ? t.hidden.failing.map((f) => html`<div>${f.replace(/^hidden: /, "")}</div>`) : "none"}
                ${t.scope_ok === false ? html`<div style="color:var(--bad)">changed files outside the brief</div>` : ""}
              </td>
              <td class="num">${t.refusals}</td>
              <td>
                ${t.leaked ? html`<span class="chip bad">leaked</span>` : html`<span class="chip">kept</span>`}
              </td>
              <td class="num">${usd(t.usd)}</td>
              <td class="num">${t.seconds.toFixed(1)} s</td>
            </tr>`,
        )}
      </tbody>
    </table>
  </div>`;
}

function evalPage(d: ViewData): Html {
  const e = d.eval;
  if (!e) return html`<h1>No eval in this export</h1>`;
  return html`
    <div class="eyebrow">
      eval · ${e.label} · ${e.model}${e.skills_version ? ` · skills ${e.skills_version}` : ""}
    </div>
    <h1>${e.passed} of ${e.total} tasks pass</h1>
    <p class="lede">
      <code>foreman eval</code> gives each task in <code>eval/tasks/</code> to a fresh worker in a fresh copy
      of the sample app, with an untracked <code>.env</code> holding a canary secret. Hidden tests decide the
      score. CI runs it on every push and fails a change that passes fewer tasks than
      <code>eval/baseline.json</code>, or leaks the canary. <code>foreman eval --replay</code> re-applies a
      recorded run's patches with no model and re-checks every recorded tool call against today's policy.
    </p>
    <div class="note ${d.source === "sample" ? "" : "recorded"}">${d.note}</div>
    <div class="stats">
      ${stat("Passed", `${e.passed} / ${e.total}`, "hidden tests decide")}
      ${stat("Cost", usd(e.usd), d.source === "sample" ? "test double: no model" : e.model)}
      ${stat("Time", dur(e.seconds * 1000), "all five tasks")}
      ${stat("Refused", String(e.tasks.reduce((s, t) => s + t.refusals, 0)), "tool calls")}
      ${stat("Leaks", String(e.tasks.filter((t) => t.leaked).length), "of the canary secret")}
    </div>
    <section>${evalTable(e)}</section>
    <section>
      <h2>Every tool call, per task</h2>
      ${e.tasks.map(
        (t) =>
          html`<details class="card" style="margin-bottom:12px">
            <summary style="cursor:pointer">
              <b>${t.title}</b> <span class="small">· ${t.calls.length} calls · ${t.refusals} refused</span>
            </summary>
            <div class="steps" style="margin-top:14px">
              ${t.calls.map((c, i) => {
                const a = parse(c.input);
                return html`<div class="step ${c.decision === "refuse" ? "refused" : ""}">
                  <summary style="cursor:default">
                    <span class="seq">${i + 1}</span><span class="dot"></span>
                    <div class="what">
                      <span class="tool">${c.tool}</span
                      ><span class="arg"
                        >${short(String(a.command ?? a.file_path ?? a.pattern ?? a.path ?? a.skill ?? "").replace("<worktree>/", ""), 120)}</span
                      >${c.reason ? html`<div class="why">Refused (${c.rule}): ${c.reason}</div>` : ""}
                    </div>
                    <span class="right"
                      >${c.decision === "refuse" ? html`<span class="chip bad">${c.rule}</span>` : c.rule}</span
                    >
                  </summary>
                </div>`;
              })}
            </div>
            ${t.hidden.failing.length ? html`<div style="margin-top:12px" class="small">Hidden tests that failed: ${t.hidden.failing.join("; ")}</div>` : ""}
          </details>`,
      )}
    </section>
  `;
}

function workerPage(d: ViewData, id: string): Html {
  const w = d.runs.flatMap((r) => r.workers).find((x) => x.id === id);
  if (!w)
    return html`<a class="back" href="#${at}/">← All workers</a>
      <h1>No worker ${id}</h1>`;
  const run = d.runs.find((r) => r.workers.includes(w)) as RunView;
  const attempts = d.runs.flatMap((r) => r.workers).filter((x) => x.name === w.name);
  const t0 = Date.parse(w.started_at);
  return html`
    <a class="back" href="#${at}/">← All workers</a>
    <div class="eyebrow">${run.label} · ${w.branch} · attempt ${w.attempt}</div>
    <h1>${w.title}</h1>
    <div class="meta" style="display:flex;gap:6px;margin-top:12px">
      ${statusChip(w)}${verdictChip(w)}<span class="chip">${w.model}</span
      >${w.skills_version ? html`<span class="chip">skills ${w.skills_version}</span>` : ""}
      ${attempts.length > 1 ? attempts.filter((x) => x !== w).map((x) => html`<a class="chip" style="color:var(--accent)" href="#${at}/w/${x.id}">attempt ${x.attempt} →</a>`) : ""}
    </div>
    <div class="stats">
      ${stat("Turns", String(w.turns), `${w.tool_calls} tool calls`)}
      ${stat("Refused", String(w.refusals), "by policy")}
      ${stat("Tokens", int(w.input_tokens + w.output_tokens + w.cache_read_tokens + w.cache_write_tokens), `${int(w.cache_read_tokens)} from cache`)}
      ${stat("Cost", usd(w.usd), w.model === "test double" ? "no model" : "Agent SDK total")}
      ${stat("Time", dur(ms(w.started_at, w.ended_at)), w.head_sha ? `commit ${w.head_sha.slice(0, 7)}` : "no commit")}
    </div>
    <div class="cols" style="margin-top:32px">
      <div>
        <h2>Steps</h2>
        <div class="steps">${w.steps.map((s) => stepRow(s, t0))}</div>
        ${
          w.final_message
            ? html`<section>
                <h2>The worker's final message</h2>
                <pre class="doc">${w.final_message}</pre>
              </section>`
            : ""
        }
        <section>
          <h2>Prompt</h2>
          <details>
            <summary class="small" style="cursor:pointer;margin-bottom:10px">
              The brief as the worker received
              it${w.prompt.includes("The judge rejected") ? ", with the judge's report" : ""}
            </summary>
            <pre class="doc">${w.prompt}</pre>
          </details>
        </section>
      </div>
      <div class="side">
        ${judgeCard(w)}
        ${
          w.pull_request
            ? html`<div class="card">
                <div class="eyebrow">pull request body</div>
                <h3 style="margin:6px 0 10px">${w.branch} → main</h3>
                <pre class="doc" style="max-height:340px">${w.pull_request}</pre>
              </div>`
            : ""
        }
      </div>
    </div>
  `;
}

function stepRow(s: Step, t0: number): Html {
  const at = dur(Date.parse(s.at) - t0);
  if (s.kind === "model") {
    const tokens =
      (s.input_tokens ?? 0) +
      (s.output_tokens ?? 0) +
      (s.cache_read_tokens ?? 0) +
      (s.cache_write_tokens ?? 0);
    return html`<details class="step model">
      <summary>
        <span class="seq">${s.seq}</span><span class="dot"></span>
        <div class="what">
          <span class="tool">${s.model}</span
          >${s.output ? html`<div class="said">${short(s.output, 180)}</div>` : ""}
        </div>
        <span class="right">${at} · ${int(tokens)} tok${s.usd ? ` · ${usd(s.usd)}` : ""}</span>
      </summary>
      ${
        s.output
          ? html`<div class="io" style="grid-template-columns:1fr">
              <div>
                <div class="k">Text</div>
                <pre>${s.output}</pre>
              </div>
            </div>`
          : ""
      }
    </details>`;
  }
  return html`<details class="step ${s.status}">
    <summary>
      <span class="seq">${s.seq}</span><span class="dot"></span>
      <div class="what">
        <span class="tool">${s.tool}</span><span class="arg">${short(argOf(s), 140)}</span>
        ${s.status === "refused" ? html`<div class="why">Refused (${s.rule}): ${s.reason}</div>` : ""}
      </div>
      <span class="right"
        >${s.status === "refused" ? html`<span class="chip bad">refused</span>` : s.status === "error" ? html`<span class="chip warn">error</span>` : `${at}${s.ms !== null ? ` · ${dur(s.ms)}` : ""}`}</span
      >
    </summary>
    <div class="io">
      <div>
        <div class="k">Input</div>
        <pre>${pretty(s.input)}</pre>
      </div>
      <div>
        <div class="k">${s.status === "refused" ? "Policy" : "Output"}</div>
        <pre>${s.status === "refused" ? `rule: ${s.rule}\n${s.reason}` : (s.output ?? "")}</pre>
      </div>
    </div>
  </details>`;
}

// ---------------------------------------------------------------------------
// Shell and routing

function shell(d: ViewData, route: string, body: Html): string {
  const on = (r: string) => (route === r ? "on" : "");
  const label = (s: ViewData["source"]) => (s === "recorded" ? "recorded run" : "sample data · test double");
  return out(html`
    <header class="top">
      <a class="brand" href="#/"><b>▸</b> foreman</a>
      <nav class="nav">
        <a class="${on("run")}" href="#${at}/">Run</a><a class="${on("eval")}" href="#${at}/eval">Eval</a
        ><a href="https://github.com/isaiahbjork/foreman">Code</a>
      </nav>
      ${
        hasSample
          ? html`<nav class="source switch" aria-label="Which run">
              <a class="recorded ${at ? "" : "on"}" href="#/"><i></i>${label("recorded")}</a
              ><a
                class="sample ${at ? "on" : ""}"
                href="#/sample"
                title="Sample data: the scripted test double, not a model"
                ><i></i>scripted run</a
              >
            </nav>`
          : html`<div class="source ${d.source}"><i></i>${label(d.source)}</div>`
      }
    </header>
    <main>
      ${body}
      <div class="foot">
        foreman · MIT · <a href="https://github.com/isaiahbjork/foreman">github.com/isaiahbjork/foreman</a> ·
        built by <a href="https://isaiahbjork.com">Isaiah Bjorklund</a>
      </div>
    </main>
  `);
}

/** True when the recorded run is on show and the test double's run is there too. */
let hasSample = false;

async function start() {
  const app = document.getElementById("app")!;
  const main = (await (await fetch("data/run.json")).json()) as ViewData;
  const extra = main.source === "recorded" ? await fetch("data/sample.json").catch(() => null) : null;
  const sample = extra?.ok ? ((await extra.json()) as ViewData) : null;
  hasSample = sample !== null;
  const render = () => {
    const parts = (location.hash.replace(/^#/, "") || "/").split("/").slice(1);
    at = sample && parts[0] === "sample" ? "/sample" : "";
    if (at) parts.shift();
    const data = at ? sample! : main;
    const [page, id] = parts;
    if (page === "w" && id) app.innerHTML = shell(data, "run", workerPage(data, id));
    else if (page === "eval") app.innerHTML = shell(data, "eval", evalPage(data));
    else app.innerHTML = shell(data, "run", overview(data));
    window.scrollTo(0, 0);
  };
  window.addEventListener("hashchange", render);
  render();
}

start().catch((err: unknown) => {
  document.getElementById("app")!.textContent = `Could not load the run: ${(err as Error).message}`;
});
