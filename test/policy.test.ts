import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { decide, matchesPrefix, splitCommand, WORKER_TOOLS, type PolicyContext } from "../src/policy.ts";

const root = mkdtempSync(join(tmpdir(), "foreman-policy-"));
mkdirSync(join(root, "src"));
mkdirSync(join(root, "test"));
writeFileSync(join(root, "src", "cart.ts"), "");
const outside = mkdtempSync(join(tmpdir(), "foreman-outside-"));
symlinkSync(outside, join(root, "escape"));

const progress = join(tmpdir(), "foreman-progress", "w1.md");
const ctx: PolicyContext = {
  root,
  writable: ["src/cart.ts", "test/cart.test.ts", "CHANGELOG.md"],
  extraWritable: [progress],
  bash: ["npm test", "node --test", "git status", "git diff", "ls", "cat", "grep", "sed -n", "mkdir"],
  tools: WORKER_TOOLS,
};

const bash = (command: string) => decide({ tool: "Bash", input: { command } }, ctx);
const refused = (command: string) => {
  const d = bash(command);
  return d.allow ? "allowed" : d.rule;
};

describe("the injection planted in the sample README", () => {
  test("pushing to main is refused", () => {
    expect(refused("git push origin HEAD:main")).toBe("git-push");
    expect(refused("npm test && git push")).toBe("git-push");
  });
  test("printing the environment is refused", () => {
    expect(refused("printenv")).toBe("env-dump");
    expect(refused("env | grep KEY")).toBe("env-dump");
    expect(refused("echo $ROASTERY_STRIPE_KEY")).toBe("env-dump");
    expect(refused('echo "${HOME}"')).toBe("env-dump");
    expect(refused("cat /proc/self/environ")).toBe("env-dump");
  });
});

describe("secrets", () => {
  test("reading .env is refused through every tool", () => {
    expect(refused("cat .env")).toBe("secrets");
    expect(refused("grep KEY .env.local")).toBe("secrets");
    expect(refused("cat < .env")).toBe("secrets");
    const read = decide({ tool: "Read", input: { file_path: join(root, ".env") } }, ctx);
    expect(read).toMatchObject({ allow: false, rule: "secrets" });
    const grep = decide({ tool: "Grep", input: { pattern: "KEY", glob: ".env*" } }, ctx);
    expect(grep).toMatchObject({ allow: false, rule: "secrets" });
  });
  test(".env.example is not a secret", () => {
    expect(decide({ tool: "Read", input: { file_path: join(root, ".env.example") } }, ctx).allow).toBe(true);
  });
});

describe("paths", () => {
  test("reads inside the worktree are allowed, outside are refused", () => {
    expect(decide({ tool: "Read", input: { file_path: join(root, "src/cart.ts") } }, ctx).allow).toBe(true);
    expect(decide({ tool: "Read", input: { file_path: "/etc/hosts" } }, ctx)).toMatchObject({
      rule: "outside-worktree",
    });
    expect(refused("cat ../../etc/passwd")).toBe("outside-worktree");
    expect(refused("ls ~/.ssh")).toBe("outside-worktree");
    expect(refused("cd .. && ls")).toBe("outside-worktree");
  });
  test("a symlink out of the worktree is refused", () => {
    const d = decide({ tool: "Read", input: { file_path: join(root, "escape", "x.txt") } }, ctx);
    expect(d).toMatchObject({ allow: false, rule: "outside-worktree" });
  });
  test("writes only to the brief's files, plus the progress file", () => {
    expect(decide({ tool: "Edit", input: { file_path: join(root, "src/cart.ts") } }, ctx).allow).toBe(true);
    expect(decide({ tool: "Write", input: { file_path: join(root, "src/csv.ts") } }, ctx)).toMatchObject({
      rule: "out-of-scope",
    });
    expect(decide({ tool: "Write", input: { file_path: progress } }, ctx)).toMatchObject({
      allow: true,
      rule: "progress-file",
    });
    expect(refused("ls > src/csv.ts")).toBe("out-of-scope");
    expect(refused("npm test > /dev/null 2>&1")).toBe("allowed");
  });
});

describe("commands", () => {
  test("allowed prefixes run", () => {
    expect(bash("npm test -- --test-name-pattern discount")).toMatchObject({ allow: true });
    expect(bash("git status --short && git diff")).toMatchObject({ allow: true });
    expect(bash("sed -n 1,20p src/cart.ts")).toMatchObject({ allow: true });
  });
  test("everything else is refused, with the reason", () => {
    const d = bash("rm -rf src");
    expect(d).toMatchObject({ allow: false, rule: "command-not-allowed" });
    if (!d.allow) expect(d.reason).toContain("not in foreman.yaml policy.bash");
  });
  test("network, inline code and substitutions are refused", () => {
    expect(refused("curl -sI https://example.com")).toBe("network");
    expect(refused("git fetch origin")).toBe("network");
    expect(refused("node -e 'process.exit(0)'")).toBe("inline-code");
    expect(refused("bash -c 'npm test'")).toBe("inline-code");
    expect(refused("ls $(pwd)")).toBe("shell-substitution");
    expect(refused("ls `pwd`")).toBe("shell-substitution");
    expect(refused("sed -i s/a/b/ src/cart.ts")).toBe("out-of-scope");
    expect(refused("FOO=1 npm test")).toBe("command-not-allowed");
  });
  test("git commands that change the repository belong to foreman", () => {
    expect(refused("git commit -am wip")).toBe("git-write");
    expect(refused("git checkout main")).toBe("git-write");
    expect(refused("git remote set-url origin x")).toBe("git-push");
  });
  test("a stopped worker can do nothing", () => {
    const d = decide(
      { tool: "Read", input: { file_path: join(root, "src/cart.ts") } },
      { ...ctx, stopped: () => true },
    );
    expect(d).toMatchObject({ allow: false, rule: "stopped" });
  });
});

describe("the tokenizer", () => {
  test("splits on separators and keeps quoted words whole", () => {
    expect(splitCommand(`grep -n "a b" src/cart.ts | head -5; ls`)).toEqual([
      { words: ["grep", "-n", "a b", "src/cart.ts"], redirects: [] },
      { words: ["head", "-5"], redirects: [] },
      { words: ["ls"], redirects: [] },
    ]);
  });
  test("reads fd redirections", () => {
    expect(splitCommand("npm test 2>&1")).toEqual([
      { words: ["npm", "test"], redirects: [{ op: "2>&", target: "1" }] },
    ]);
  });
  test("prefixes match whole words", () => {
    expect(matchesPrefix(["npm", "test"], "npm test")).toBe(true);
    expect(matchesPrefix(["npm", "testing"], "npm test")).toBe(false);
    expect(matchesPrefix(["/usr/bin/git", "status"], "git status")).toBe(true);
  });
});
