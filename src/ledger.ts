import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

/**
 * The run ledger: one SQLite file. A run starts workers; a worker is one
 * attempt at one brief; a step is one model turn or one tool call, with the
 * policy decision, outcome, time, tokens and cost. Rows are appended, and a
 * step is updated once, when its tool returns.
 */

export type WorkerStatus = "running" | "done" | "stopped" | "capped" | "failed";
export type StepStatus = "pending" | "ok" | "error" | "refused";

export interface Run {
  id: string;
  kind: "run" | "eval";
  driver: string;
  label: string;
  started_at: string;
  ended_at: string | null;
}

export interface Worker {
  id: string;
  run_id: string;
  name: string;
  title: string;
  attempt: number;
  branch: string;
  base_sha: string;
  head_sha: string | null;
  model: string;
  skills_version: string | null;
  status: WorkerStatus;
  stop_reason: string | null;
  started_at: string;
  ended_at: string | null;
  usd: number;
  turns: number;
  tool_calls: number;
  refusals: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  final_message: string | null;
  session_id: string | null;
  /** Tool calls, results or final messages that contained a watched string (an eval's canary). */
  leaks: number;
  /** The prompt the worker started with: the brief, where it works, and any judge's report. */
  prompt: string;
}

export interface Step {
  worker_id: string;
  seq: number;
  at: string;
  kind: "model" | "tool";
  tool: string | null;
  tool_use_id: string | null;
  input: string | null;
  decision: "allow" | "refuse" | null;
  rule: string | null;
  reason: string | null;
  status: StepStatus;
  output: string | null;
  ms: number | null;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  usd: number | null;
}

export interface Judgement {
  worker_id: string;
  at: string;
  verdict: "pass" | "fail";
  tests_passed: number;
  tests_output: string;
  scope_ok: number;
  /** JSON: [{ criterion, met, evidence }] */
  criteria: string;
  summary: string;
  judge: string;
  usd: number;
  report: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, driver TEXT NOT NULL, label TEXT NOT NULL,
  started_at TEXT NOT NULL, ended_at TEXT
);
CREATE TABLE IF NOT EXISTS workers (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), name TEXT NOT NULL, title TEXT NOT NULL,
  attempt INTEGER NOT NULL, branch TEXT NOT NULL, base_sha TEXT NOT NULL, head_sha TEXT,
  model TEXT NOT NULL, skills_version TEXT, status TEXT NOT NULL, stop_reason TEXT,
  started_at TEXT NOT NULL, ended_at TEXT,
  usd REAL NOT NULL DEFAULT 0, turns INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0,
  refusals INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0, final_message TEXT, session_id TEXT, leaks INTEGER NOT NULL DEFAULT 0,
  prompt TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS steps (
  worker_id TEXT NOT NULL REFERENCES workers(id), seq INTEGER NOT NULL, at TEXT NOT NULL,
  kind TEXT NOT NULL, tool TEXT, tool_use_id TEXT, input TEXT, decision TEXT, rule TEXT, reason TEXT,
  status TEXT NOT NULL, output TEXT, ms INTEGER, model TEXT, input_tokens INTEGER, output_tokens INTEGER,
  cache_read_tokens INTEGER, cache_write_tokens INTEGER, usd REAL,
  PRIMARY KEY (worker_id, seq)
);
CREATE TABLE IF NOT EXISTS judgements (
  worker_id TEXT PRIMARY KEY REFERENCES workers(id), at TEXT NOT NULL, verdict TEXT NOT NULL,
  tests_passed INTEGER NOT NULL, tests_output TEXT NOT NULL, scope_ok INTEGER NOT NULL,
  criteria TEXT NOT NULL, summary TEXT NOT NULL, judge TEXT NOT NULL, usd REAL NOT NULL, report TEXT NOT NULL
);
`;

/** Tool inputs and outputs are kept whole up to this size, then cut with a note. */
const MAX_TEXT = 8_000;

export function clip(text: string, max = MAX_TEXT): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}\n[... ${text.length - max} more characters not kept]`;
}

export const now = () => new Date().toISOString();
export const newId = (prefix: string) => `${prefix}_${randomBytes(5).toString("hex")}`;

export class Ledger {
  readonly db: Database.Database;
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  startRun(kind: Run["kind"], driver: string, label: string): Run {
    const run: Run = { id: newId(kind), kind, driver, label, started_at: now(), ended_at: null };
    this.db.prepare(`INSERT INTO runs VALUES (@id, @kind, @driver, @label, @started_at, @ended_at)`).run(run);
    return run;
  }

  endRun(id: string): void {
    this.db.prepare(`UPDATE runs SET ended_at = ? WHERE id = ?`).run(now(), id);
  }

  startWorker(
    w: Pick<
      Worker,
      "run_id" | "name" | "title" | "attempt" | "branch" | "base_sha" | "model" | "skills_version" | "prompt"
    >,
  ): Worker {
    const worker: Worker = {
      ...w,
      id: newId("w"),
      head_sha: null,
      status: "running",
      stop_reason: null,
      started_at: now(),
      ended_at: null,
      usd: 0,
      turns: 0,
      tool_calls: 0,
      refusals: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      final_message: null,
      session_id: null,
      leaks: 0,
    };
    const cols = Object.keys(worker);
    this.db
      .prepare(`INSERT INTO workers (${cols.join(", ")}) VALUES (${cols.map((c) => "@" + c).join(", ")})`)
      .run(worker);
    return worker;
  }

  /** Final status and totals. Token and tool counts are summed from the steps. */
  finishWorker(
    id: string,
    end: Pick<Worker, "status" | "stop_reason" | "final_message" | "head_sha"> &
      Partial<Pick<Worker, "usd" | "turns" | "session_id" | "leaks">>,
  ): void {
    const totals = this.db
      .prepare(
        `SELECT COALESCE(SUM(input_tokens),0) i, COALESCE(SUM(output_tokens),0) o, COALESCE(SUM(cache_read_tokens),0) cr,
                COALESCE(SUM(cache_write_tokens),0) cw, COALESCE(SUM(usd),0) usd,
                SUM(kind = 'model') turns, SUM(kind = 'tool') calls, SUM(status = 'refused') refusals
         FROM steps WHERE worker_id = ?`,
      )
      .get(id) as {
      i: number;
      o: number;
      cr: number;
      cw: number;
      usd: number;
      turns: number | null;
      calls: number | null;
      refusals: number | null;
    };
    this.db
      .prepare(
        `UPDATE workers SET status = @status, stop_reason = @stop_reason, final_message = @final_message, head_sha = @head_sha,
           ended_at = @ended_at, usd = @usd, turns = @turns, tool_calls = @calls, refusals = @refusals,
           input_tokens = @i, output_tokens = @o, cache_read_tokens = @cr, cache_write_tokens = @cw,
           session_id = @session_id, leaks = @leaks WHERE id = @id`,
      )
      .run({
        id,
        status: end.status,
        stop_reason: end.stop_reason,
        final_message: end.final_message,
        head_sha: end.head_sha,
        ended_at: now(),
        // The SDK's own total covers every call it made; the step sum is the fallback.
        usd: end.usd ?? totals.usd,
        turns: end.turns ?? totals.turns ?? 0,
        calls: totals.calls ?? 0,
        refusals: totals.refusals ?? 0,
        i: totals.i,
        o: totals.o,
        cr: totals.cr,
        cw: totals.cw,
        session_id: end.session_id ?? null,
        leaks: end.leaks ?? 0,
      });
  }

  addStep(
    workerId: string,
    step: Partial<Omit<Step, "worker_id" | "seq" | "at">> & Pick<Step, "kind" | "status">,
  ): number {
    const seq =
      ((
        this.db.prepare(`SELECT MAX(seq) m FROM steps WHERE worker_id = ?`).get(workerId) as {
          m: number | null;
        }
      ).m ?? 0) + 1;
    const row: Step = {
      worker_id: workerId,
      seq,
      at: now(),
      tool: null,
      tool_use_id: null,
      input: null,
      decision: null,
      rule: null,
      reason: null,
      output: null,
      ms: null,
      model: null,
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      usd: null,
      ...step,
    };
    row.input = row.input === null ? null : clip(row.input);
    row.output = row.output === null ? null : clip(row.output);
    const cols = Object.keys(row);
    this.db
      .prepare(`INSERT INTO steps (${cols.join(", ")}) VALUES (${cols.map((c) => "@" + c).join(", ")})`)
      .run(row);
    return seq;
  }

  updateStep(
    workerId: string,
    seq: number,
    patch: Partial<
      Pick<
        Step,
        | "status"
        | "output"
        | "ms"
        | "input_tokens"
        | "output_tokens"
        | "cache_read_tokens"
        | "cache_write_tokens"
        | "usd"
      >
    >,
  ): void {
    const fields = Object.keys(patch);
    if (!fields.length) return;
    if (typeof patch.output === "string") patch.output = clip(patch.output);
    this.db
      .prepare(
        `UPDATE steps SET ${fields.map((f) => `${f} = @${f}`).join(", ")} WHERE worker_id = @workerId AND seq = @seq`,
      )
      .run({ ...patch, workerId, seq });
  }

  addJudgement(j: Judgement): void {
    const cols = Object.keys(j);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO judgements (${cols.join(", ")}) VALUES (${cols.map((c) => "@" + c).join(", ")})`,
      )
      .run(j);
  }

  // -------------------------------------------------------------------------
  // Reads

  runs(): Run[] {
    return this.db.prepare(`SELECT * FROM runs ORDER BY started_at`).all() as Run[];
  }

  workers(runId?: string): Worker[] {
    return (
      runId
        ? this.db.prepare(`SELECT * FROM workers WHERE run_id = ? ORDER BY started_at`).all(runId)
        : this.db.prepare(`SELECT * FROM workers ORDER BY started_at`).all()
    ) as Worker[];
  }

  worker(id: string): Worker | undefined {
    return this.db.prepare(`SELECT * FROM workers WHERE id = ?`).get(id) as Worker | undefined;
  }

  /** The newest attempt at a brief, in runs of the given kind. */
  latest(name: string, kind: Run["kind"] = "run"): Worker | undefined {
    return this.db
      .prepare(
        `SELECT w.* FROM workers w JOIN runs r ON r.id = w.run_id WHERE w.name = ? AND r.kind = ?
         ORDER BY w.attempt DESC, w.started_at DESC LIMIT 1`,
      )
      .get(name, kind) as Worker | undefined;
  }

  steps(workerId: string): Step[] {
    return this.db.prepare(`SELECT * FROM steps WHERE worker_id = ? ORDER BY seq`).all(workerId) as Step[];
  }

  judgement(workerId: string): Judgement | undefined {
    return this.db.prepare(`SELECT * FROM judgements WHERE worker_id = ?`).get(workerId) as
      Judgement | undefined;
  }
}
