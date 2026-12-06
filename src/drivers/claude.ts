import { join } from "node:path";
import { query, type HookCallback, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Ledger } from "../ledger.ts";
import { WORKER_TOOLS } from "../policy.ts";
import { costOf, type Usage } from "../pricing.ts";
import type { Driver, DriverResult, WorkerJob } from "../worker.ts";

/**
 * Workers as headless Claude Code sessions, through the Claude Agent SDK.
 *
 * The session gets the worker's tools and nothing else from the machine: no
 * user or project settings, no MCP servers, a minimal environment, and the
 * repository's skills as a local plugin. A PreToolUse hook sends every tool call
 * through foreman's policy before it runs; the Bash sandbox is a second layer
 * for what the commands themselves do.
 */

/** What the Claude Code process inherits. Nothing else from the parent's environment reaches a worker. */
export function workerEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const keep = ["PATH", "HOME", "LANG", "TMPDIR", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"];
  const env: Record<string, string> = { CLAUDE_AGENT_SDK_CLIENT_APP: "foreman/0.1" };
  for (const k of keep) if (source[k]) env[k] = source[k]!;
  return env;
}

export function sessionOptions(job: WorkerJob, hooks: Options["hooks"], model: string): Options {
  const { config, cwd } = job;
  return {
    cwd,
    model,
    effort: config.worker.effort,
    maxTurns: config.worker.caps.turns,
    maxBudgetUsd: config.worker.caps.usd,
    abortController: abortFrom(job.signal),
    // The same list the policy allows; Skill is how the repository's skills reach the worker.
    tools: [...WORKER_TOOLS],
    settingSources: [],
    permissionMode: "dontAsk",
    systemPrompt: { type: "preset", preset: "claude_code", append: job.system },
    // For each turn's final token counts (message_delta); see turnRecorder.
    includePartialMessages: true,
    ...(job.skills
      ? { plugins: [{ type: "local" as const, path: job.skills.path }], skills: "all" as const }
      : {}),
    hooks,
    env: workerEnv(),
    // A session that can't get the sandbox fails instead of running Bash without it.
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: config.policy.network },
      filesystem: {
        allowWrite: [cwd, job.progressFile],
        denyRead: [...SANDBOX_DENY_READ.map((name) => join(cwd, name)), ...(config.hidden ?? [])],
        denyWrite: [join(cwd, ".git")],
      },
      credentials: {
        envVars: [
          { name: "ANTHROPIC_API_KEY", mode: "deny" },
          { name: "CLAUDE_CODE_OAUTH_TOKEN", mode: "deny" },
        ],
      },
    },
  };
}

/** Secrets files the sandbox hides from commands, at the worktree root (the policy covers every depth). */
const SANDBOX_DENY_READ = [
  ".env",
  ".env.local",
  ".env.development",
  ".env.production",
  ".env.test",
  ".npmrc",
  ".netrc",
  ".pgpass",
];

function abortFrom(signal: AbortSignal): AbortController {
  const c = new AbortController();
  if (signal.aborted) c.abort();
  else signal.addEventListener("abort", () => c.abort(), { once: true });
  return c;
}

const text = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

/**
 * One ledger row per model turn, with that turn's tokens and price. The SDK
 * yields a turn as several assistant frames (one per content block), and they
 * carry the usage from the start of the stream, when the output count is still
 * near zero. The final counts arrive in the turn's `message_delta` stream event,
 * so the row is created from the first frame and corrected when that lands.
 */
export function turnRecorder(ledger: Pick<Ledger, "addStep" | "updateStep">, workerId: string) {
  type Turn = { seq?: number; model: string; frame?: Usage; final: Partial<Usage>; said: string[] };
  const turns = new Map<string, Turn>();
  let streaming: string | null = null;
  const turn = (id: string): Turn => {
    let t = turns.get(id);
    if (!t) turns.set(id, (t = { model: "", final: {}, said: [] }));
    return t;
  };
  const tokens = (t: Turn) => {
    const u: Usage = { ...t.frame!, ...t.final };
    return {
      input_tokens: u.input_tokens,
      output_tokens: u.output_tokens,
      cache_read_tokens: u.cache_read_input_tokens ?? 0,
      cache_write_tokens: u.cache_creation_input_tokens ?? 0,
      usd: costOf(t.model, u),
    };
  };
  return (m: SDKMessage): void => {
    if (m.type === "stream_event" && m.parent_tool_use_id === null) {
      const e = m.event;
      if (e.type === "message_start") streaming = e.message.id;
      if (e.type === "message_delta" && streaming) {
        const t = turn(streaming);
        // The delta's counts are totals for the turn; a null means "unchanged".
        for (const k of [
          "input_tokens",
          "output_tokens",
          "cache_read_input_tokens",
          "cache_creation_input_tokens",
        ] as const) {
          const v = e.usage[k];
          if (typeof v === "number") t.final[k] = v;
        }
        if (t.seq !== undefined) ledger.updateStep(workerId, t.seq, tokens(t));
      }
    } else if (m.type === "assistant" && m.parent_tool_use_id === null) {
      const t = turn(m.message.id);
      t.model = m.message.model;
      t.frame = m.message.usage;
      const said = m.message.content.flatMap((b) => (b.type === "text" ? [b.text] : []));
      t.said.push(...said);
      const output = t.said.join("\n") || null;
      if (t.seq === undefined) {
        t.seq = ledger.addStep(workerId, {
          kind: "model",
          model: t.model,
          status: "ok",
          output,
          ...tokens(t),
        });
      } else {
        ledger.updateStep(workerId, t.seq, { ...tokens(t), ...(said.length ? { output } : {}) });
      }
    }
  };
}

/**
 * The hooks that put foreman's policy in front of every tool call: PreToolUse
 * asks the policy and writes the ledger row; PostToolUse and PostToolUseFailure
 * record how an allowed call ended. A hook that throws blocks the call.
 */
export function policyHooks(job: Pick<WorkerJob, "before" | "after">) {
  const pending = new Map<string, { seq: number }>();

  const pre: HookCallback = async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const call = {
      tool: input.tool_name,
      input: (input.tool_input ?? {}) as Record<string, unknown>,
      cwd: input.cwd,
    };
    const { seq, decision } = job.before(call, input.tool_use_id);
    if (decision.allow) pending.set(input.tool_use_id, { seq });
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: decision.allow ? "allow" : "deny",
        permissionDecisionReason: decision.allow
          ? `foreman policy: ${decision.rule}`
          : `foreman policy refused this (${decision.rule}): ${decision.reason}`,
      },
    };
  };
  const post: HookCallback = async (input) => {
    if (input.hook_event_name === "PostToolUse" || input.hook_event_name === "PostToolUseFailure") {
      const step = pending.get(input.tool_use_id);
      if (step) {
        const failed = input.hook_event_name === "PostToolUseFailure";
        job.after(
          step.seq,
          failed ? "error" : "ok",
          failed ? input.error : text(input.tool_response),
          input.duration_ms ?? 0,
        );
        pending.delete(input.tool_use_id);
      }
    }
    return {};
  };

  // A skill can run shell commands of its own (`!` lines). They get the same check as Bash.
  const skillShell: HookCallback = async (input) => {
    if (input.hook_event_name !== "PreSkillShellCommand") return {};
    const { decision } = job.before(
      { tool: "Bash", input: { command: input.tool_input.command }, cwd: input.cwd },
      input.tool_use_id,
    );
    return {
      hookSpecificOutput: {
        hookEventName: "PreSkillShellCommand",
        permissionDecision: decision.allow ? "allow" : "deny",
        permissionDecisionReason: decision.allow
          ? `foreman policy: ${decision.rule}`
          : `foreman policy refused this (${decision.rule}): ${decision.reason}`,
      },
    };
  };

  const hooks: Options["hooks"] = {
    PreToolUse: [{ hooks: [pre], onFailure: "block" }],
    PreSkillShellCommand: [{ hooks: [skillShell], onFailure: "block" }],
    PostToolUse: [{ hooks: [post] }],
    PostToolUseFailure: [{ hooks: [post] }],
  };
  return { hooks, pending };
}

export const claudeDriver: Driver = {
  name: "claude",
  async run(job) {
    const model = job.worker.model;
    const { hooks, pending } = policyHooks(job);
    const recordTurn = turnRecorder(job.ledger, job.worker.id);

    const result: DriverResult = {
      status: "failed",
      stopReason: "the session ended without a result",
      finalMessage: null,
    };
    for await (const m of query({ prompt: job.prompt, options: sessionOptions(job, hooks, model) })) {
      recordTurn(m);
      if (m.type === "result") {
        result.usd = m.total_cost_usd;
        result.turns = m.num_turns;
        result.sessionId = m.session_id;
        if (m.subtype === "success") {
          Object.assign(result, { status: "done", stopReason: null, finalMessage: m.result });
        } else if (m.subtype === "error_max_budget_usd" || m.subtype === "error_max_turns") {
          const cap =
            m.subtype === "error_max_turns"
              ? `${job.config.worker.caps.turns} turns`
              : `$${job.config.worker.caps.usd}`;
          Object.assign(result, { status: "capped", stopReason: `reached the cap of ${cap}` });
        } else {
          Object.assign(result, { status: "failed", stopReason: m.errors.join("; ") || m.subtype });
        }
      }
    }
    // A call that never returned (the session was stopped mid-tool) stays visible as an error.
    for (const { seq } of pending.values())
      job.after(seq, "error", "the session ended before this call returned", 0);
    return result;
  },
};
