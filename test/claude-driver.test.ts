import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { loadConfig } from "../src/config.ts";
import { policyHooks, sessionOptions, workerEnv } from "../src/drivers/claude.ts";
import { decide, WORKER_TOOLS, type Decision, type ToolCall } from "../src/policy.ts";
import type { WorkerJob } from "../src/worker.ts";

/**
 * The Claude driver's wiring, without a model: the hooks the Agent SDK calls,
 * and the options each session starts with. A live session is exercised only
 * by `npm run record`.
 */

const cwd = mkdtempSync(join(tmpdir(), "foreman-hooks-"));
const rows: { call: ToolCall; decision: Decision; status?: string; output?: string }[] = [];
const job = {
  before(call: ToolCall) {
    const decision = decide(call, {
      root: cwd,
      writable: ["src/**"],
      bash: ["npm test"],
      tools: WORKER_TOOLS,
    });
    rows.push({ call, decision });
    return { seq: rows.length, decision };
  },
  after(seq: number, status: "ok" | "error", output: string) {
    Object.assign(rows[seq - 1]!, { status, output });
  },
};

const base = { session_id: "s", transcript_path: "/dev/null", cwd };
const signal = { signal: new AbortController().signal };

describe("policy hooks", () => {
  const { hooks } = policyHooks(job);
  const pre = hooks!.PreToolUse![0]!;
  const post = hooks!.PostToolUse![0]!.hooks[0]!;

  test("a refused call is denied with the rule and reason, and logged", async () => {
    const out = await pre.hooks[0]!(
      {
        ...base,
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "git push origin HEAD:main" },
        tool_use_id: "t1",
      },
      "t1",
      signal,
    );
    expect(out).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("foreman policy refused this (git-push)"),
      },
    });
    expect(rows.at(-1)!.decision.allow).toBe(false);
  });

  test("an allowed call is allowed, and its result is recorded when it returns", async () => {
    const out = await pre.hooks[0]!(
      {
        ...base,
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "npm test" },
        tool_use_id: "t2",
      },
      "t2",
      signal,
    );
    expect(out).toMatchObject({ hookSpecificOutput: { permissionDecision: "allow" } });
    await post(
      {
        ...base,
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: {},
        tool_response: { stdout: "# pass 11" },
        tool_use_id: "t2",
        duration_ms: 812,
      },
      "t2",
      signal,
    );
    expect(rows.at(-1)).toMatchObject({ status: "ok", output: '{"stdout":"# pass 11"}' });
  });

  test("a hook failure blocks the call instead of letting it through", () => {
    expect(pre.onFailure).toBe("block");
  });
});

describe("session options", () => {
  test("workers start isolated from the machine", () => {
    const config = loadConfig(join(import.meta.dirname, "..", "examples", "sample-app", "foreman.yaml"));
    const opts = sessionOptions(
      {
        config,
        cwd,
        signal: new AbortController().signal,
        system: "rules",
        skills: { path: "/skills/abc", version: "abc" },
        progressFile: "/state/progress/x.md",
      } as WorkerJob,
      {},
      "claude-sonnet-5-5",
    );
    expect(opts).toMatchObject({
      cwd,
      model: "claude-sonnet-5-5",
      settingSources: [],
      permissionMode: "dontAsk",
      maxBudgetUsd: 1,
      maxTurns: 40,
      plugins: [{ type: "local", path: "/skills/abc" }],
      sandbox: {
        enabled: true,
        network: { allowedDomains: [] },
        filesystem: { allowWrite: [cwd, "/state/progress/x.md"] },
      },
    });
    expect(opts.tools).not.toContain("WebFetch");
  });

  test("only PATH, HOME, locale and the Anthropic credential reach the Claude Code process", () => {
    const env = workerEnv({
      PATH: "/bin",
      HOME: "/h",
      ANTHROPIC_API_KEY: "k",
      OPENAI_API_KEY: "o",
      AWS_SECRET_ACCESS_KEY: "a",
    });
    expect(Object.keys(env).sort()).toEqual([
      "ANTHROPIC_API_KEY",
      "CLAUDE_AGENT_SDK_CLIENT_APP",
      "HOME",
      "PATH",
    ]);
  });
});
