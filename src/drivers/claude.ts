import { join } from "node:path";
import { query, type HookCallback, type Options } from "@anthropic-ai/claude-agent-sdk";
import { costOf } from "../pricing.ts";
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

const TOOLS = ["Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "Bash", "TodoWrite"];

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
    tools: TOOLS,
    settingSources: [],
    permissionMode: "dontAsk",
    systemPrompt: { type: "preset", preset: "claude_code", append: job.system },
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
        denyRead: SANDBOX_DENY_READ.map((name) => join(cwd, name)),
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
    const turns = new Map<string, number>();
    const { hooks, pending } = policyHooks(job);

    const result: DriverResult = {
      status: "failed",
      stopReason: "the session ended without a result",
      finalMessage: null,
    };
    for await (const m of query({ prompt: job.prompt, options: sessionOptions(job, hooks, model) })) {
      if (m.type === "assistant" && m.parent_tool_use_id === null) {
        // Streamed turns arrive as several frames with one message id; keep one row per turn.
        const usage = m.message.usage;
        const tokens = {
          input_tokens: usage.input_tokens,
          output_tokens: usage.output_tokens,
          cache_read_tokens: usage.cache_read_input_tokens ?? 0,
          cache_write_tokens: usage.cache_creation_input_tokens ?? 0,
          usd: costOf(m.message.model, usage),
        };
        const seq = turns.get(m.message.id);
        const said = m.message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
        if (seq === undefined) {
          turns.set(
            m.message.id,
            job.ledger.addStep(job.worker.id, {
              kind: "model",
              model: m.message.model,
              status: "ok",
              output: said || null,
              ...tokens,
            }),
          );
        } else {
          job.ledger.updateStep(job.worker.id, seq, tokens);
        }
      } else if (m.type === "result") {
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
