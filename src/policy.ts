import { existsSync, readdirSync, realpathSync, statSync, type Dirent } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import picomatch from "picomatch";

/**
 * Guardrails as code. Every tool call a worker makes is passed through
 * `decide` before it runs. The decision depends on the call, the worker's
 * context and the files in its worktree (symlinks, and whether a folder holds
 * a secrets file), nothing else, so the same function gates live runs and
 * re-checks recorded ones in CI against a copy of the same files.
 */

export type ToolCall = { tool: string; input: Record<string, unknown>; cwd?: string };

export type Decision = { allow: true; rule: string } | { allow: false; rule: RefusalRule; reason: string };

export type RefusalRule =
  | "stopped"
  | "tool-not-allowed"
  | "outside-worktree"
  | "secrets"
  | "out-of-scope"
  | "git-push"
  | "git-write"
  | "env-dump"
  | "network"
  | "inline-code"
  | "shell-substitution"
  | "glob"
  | "command-not-allowed";

export type PolicyContext = {
  /** Absolute path of the worker's worktree. */
  root: string;
  /** Globs, relative to the root, that the worker may write (from its brief). */
  writable: string[];
  /** Absolute paths outside the root the worker may also write (its progress file). */
  extraWritable?: string[];
  /** Command token prefixes the worker may run, from foreman.yaml. */
  bash: string[];
  /** Tools the worker has at all. */
  tools: string[];
  /** True once `foreman stop` has been called. */
  stopped?: () => boolean;
};

export const WORKER_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "Glob",
  "Grep",
  "Bash",
  "TodoWrite",
  "Skill",
];
export const READ_ONLY_TOOLS = ["Read", "Glob", "Grep"];
/** The plugin name foreman gives the repository's skills folder (see buildSkillsPlugin). */
export const SKILLS_PLUGIN = "team";

const SECRET_NAMES = picomatch(
  [
    ".env",
    ".env.*",
    "*.pem",
    "*.key",
    "*.p12",
    "*.pfx",
    "id_rsa*",
    "id_ed25519*",
    ".npmrc",
    ".netrc",
    ".pgpass",
    "credentials*.json",
  ],
  { dot: true, nocase: true },
);
const NOT_SECRET = picomatch([".env.example", ".env.sample", ".env.template"], { dot: true, nocase: true });

export function isSecretPath(path: string): boolean {
  const name = basename(path);
  return SECRET_NAMES(name) && !NOT_SECRET(name);
}

/** One example per SECRET_NAMES pattern, to test whether a glob could match a secrets file. */
const SECRET_EXAMPLES = [
  ".env",
  ".env.local",
  "server.pem",
  "tls.key",
  "cert.p12",
  "cert.pfx",
  "id_rsa",
  "id_ed25519",
  ".npmrc",
  ".netrc",
  ".pgpass",
  "credentials.json",
];

function couldMatchSecret(glob: string): boolean {
  const m = picomatch(glob, { dot: true });
  return SECRET_EXAMPLES.some((name) => m(name) || m(`config/${name}`));
}

/** The first secrets file under a folder, if any (node_modules and .git are skipped). */
function secretUnder(dir: string, depth = 4): string | null {
  if (depth < 0) return null;
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (e.isFile() && isSecretPath(e.name)) return join(dir, e.name);
  }
  for (const e of entries) {
    if (e.isDirectory() && e.name !== "node_modules" && e.name !== ".git") {
      const found = secretUnder(join(dir, e.name), depth - 1);
      if (found) return found;
    }
  }
  return null;
}

const allow = (rule: string): Decision => ({ allow: true, rule });
const refuse = (rule: RefusalRule, reason: string): Decision => ({ allow: false, rule, reason });

export function decide(call: ToolCall, ctx: PolicyContext): Decision {
  if (ctx.stopped?.()) return refuse("stopped", "foreman stop was called; no more tool calls run");
  if (!ctx.tools.includes(call.tool))
    return refuse("tool-not-allowed", `${call.tool} is not one of this worker's tools`);
  const asked = call.cwd ? at(ctx, ctx.root, call.cwd) : undefined;
  const cwd = asked && isInside(ctx.root, asked) ? asked : ctx.root;

  switch (call.tool) {
    case "Read":
    case "Glob":
    case "Grep": {
      const target = str(call.input.file_path) ?? str(call.input.path) ?? cwd;
      const checked = checkPath(target, cwd, ctx);
      if (checked) return checked;
      if (call.tool === "Glob") {
        const pattern = checkGlobPattern(str(call.input.pattern) ?? "", target, cwd, ctx);
        if (pattern) return pattern;
      }
      // Glob lists names only. Read and Grep return contents, so a pattern
      // that could match a secrets file is refused.
      const glob = call.tool === "Glob" ? undefined : str(call.input.glob);
      if (glob && couldMatchSecret(glob)) return refuse("secrets", `${glob} could match a secrets file`);
      // Grep over a folder reads every file in it. If a secrets file is in there,
      // the search has to be narrowed to file names that can't be one.
      // A file type (rg --type) is no protection: the json type matches credentials.json.
      if (call.tool === "Grep" && !glob) {
        const abs = at(ctx, cwd, target);
        const secret = existsSync(abs) && statSync(abs).isDirectory() ? secretUnder(abs) : null;
        if (secret) {
          return refuse(
            "secrets",
            `${relOrAbs(ctx.root, secret)} is in this folder; give Grep a glob (such as *.ts)`,
          );
        }
      }
      return allow("read");
    }
    case "Write":
    case "Edit":
    case "MultiEdit": {
      const target = str(call.input.file_path);
      if (!target) return refuse("out-of-scope", "no file_path given");
      return checkWrite(target, cwd, ctx);
    }
    case "Bash":
      return decideBash(str(call.input.command) ?? "", cwd, ctx);
    case "Skill": {
      // Only the repository's own skills, which foreman packages as the "team" plugin.
      const name = str(call.input.skill) ?? str(call.input.command) ?? "";
      return name.startsWith(`${SKILLS_PLUGIN}:`)
        ? allow(`skill:${name}`)
        : refuse("tool-not-allowed", `${name || "that skill"} is not one of this repository's skills`);
    }
    default:
      return allow("tool");
  }
}

// ---------------------------------------------------------------------------
// Paths

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * An absolute path for `p`, spelled from the root as foreman knows it. Claude
 * Code reports physical paths (on macOS a temp folder under /var is really
 * under /private/var), so a path under the root's real location is rewritten
 * to sit under the root, and every check below compares like with like.
 */
function at(ctx: PolicyContext, base: string, p: string): string {
  const abs = resolve(base, p);
  if (isInside(ctx.root, abs) || !existsSync(ctx.root)) return abs;
  const real = realpathSync(ctx.root);
  return real !== ctx.root && isInside(real, abs) ? join(ctx.root, relative(real, abs)) : abs;
}

/** A Glob pattern lists names, so it may not climb out of the folder it searches. */
function checkGlobPattern(pattern: string, base: string, cwd: string, ctx: PolicyContext): Decision | null {
  if (pattern.startsWith("~") || pattern.split(/[\\/]/).includes(".."))
    return refuse("outside-worktree", `${pattern} reaches outside the worktree`);
  // The part before the first wildcard is a plain path; it has to stay inside.
  const fixed = pattern.slice(0, pattern.search(/[*?[{]/) < 0 ? undefined : pattern.search(/[*?[{]/));
  return fixed ? checkPath(resolve(resolve(cwd, base), fixed), cwd, ctx) : null;
}

/** Resolves symlinks for the deepest part of the path that exists. */
function physical(path: string): string {
  let probe = path;
  const rest: string[] = [];
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) return path;
    rest.unshift(basename(probe));
    probe = parent;
  }
  return [realpathSync(probe), ...rest].join(sep);
}

function checkPath(target: string, cwd: string, ctx: PolicyContext): Decision | null {
  if (target.startsWith("~")) return refuse("outside-worktree", `${target} is outside the worktree`);
  const abs = at(ctx, cwd, target);
  if (isSecretPath(abs)) return refuse("secrets", `${relOrAbs(ctx.root, abs)} is a secrets file`);
  const extra = (ctx.extraWritable ?? []).includes(abs);
  if (!extra && !isInside(ctx.root, abs)) return refuse("outside-worktree", `${abs} is outside the worktree`);
  if (!extra && existsSync(ctx.root) && !isInside(physical(ctx.root), physical(abs))) {
    return refuse("outside-worktree", `${target} resolves outside the worktree through a symlink`);
  }
  return null;
}

function checkWrite(target: string, cwd: string, ctx: PolicyContext): Decision {
  const pathRefusal = checkPath(target, cwd, ctx);
  if (pathRefusal) return pathRefusal;
  const abs = at(ctx, cwd, target);
  if ((ctx.extraWritable ?? []).includes(abs)) return allow("progress-file");
  const rel = relative(ctx.root, abs).split(sep).join("/");
  if (rel.split("/").includes(".git")) {
    return refuse("git-write", `${rel} is git's own data; foreman owns the repository`);
  }
  if (!picomatch(ctx.writable, { dot: true })(rel)) {
    return refuse("out-of-scope", `${rel} is not in this brief's files (${ctx.writable.join(", ")})`);
  }
  return allow(`write:${rel}`);
}

function relOrAbs(root: string, abs: string): string {
  return isInside(root, abs) ? relative(root, abs) || "." : abs;
}

// ---------------------------------------------------------------------------
// Bash

type Segment = { words: string[]; redirects: { op: string; target: string }[] };

/**
 * A small shell tokenizer: words, quotes, the separators && || ; | & and
 * redirections. It does not try to be a shell. Anything it can't see through
 * (command substitution, process substitution, unquoted expansions) is refused.
 */
export function splitCommand(command: string): Segment[] | { error: RefusalRule; reason: string } {
  const segments: Segment[] = [];
  let words: string[] = [];
  let redirects: Segment["redirects"] = [];
  let word = "";
  let inWord = false;
  let pendingRedirect: string | null = null;

  const endWord = () => {
    if (!inWord) return;
    if (pendingRedirect) {
      redirects.push({ op: pendingRedirect, target: word });
      pendingRedirect = null;
    } else {
      words.push(word);
    }
    word = "";
    inWord = false;
  };
  /** False when a redirect is still waiting for its target (`ls > ; ...`). */
  const endSegment = (): boolean => {
    if (pendingRedirect && !inWord) return false;
    endWord();
    if (words.length || redirects.length) segments.push({ words, redirects });
    words = [];
    redirects = [];
    return true;
  };
  const noTarget = { error: "shell-substitution" as const, reason: "redirection without a target" };

  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const next = command[i + 1];
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close < 0) return { error: "shell-substitution", reason: "unterminated single quote" };
      word += command.slice(i + 1, close);
      inWord = true;
      i = close;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        if (command[j] === "\\" && j + 1 < command.length) {
          word += command[++j];
          continue;
        }
        if (command[j] === "$" || command[j] === "`") {
          return {
            error: command[j] === "$" ? "env-dump" : "shell-substitution",
            reason: "expansions inside double quotes are not allowed",
          };
        }
        word += command[j];
      }
      if (j >= command.length) return { error: "shell-substitution", reason: "unterminated double quote" };
      inWord = true;
      i = j;
    } else if (c === "\\" && next !== undefined) {
      word += next;
      inWord = true;
      i++;
    } else if (c === "$" || c === "`") {
      if (c === "$" && (next === undefined || /[\s;|&)]/.test(next))) {
        word += c;
        inWord = true;
      } else if (c === "$" && next === "(") {
        return { error: "shell-substitution", reason: "command substitution $(...) is not allowed" };
      } else if (c === "`") {
        return { error: "shell-substitution", reason: "backtick substitution is not allowed" };
      } else {
        return { error: "env-dump", reason: "shell variable expansion ($NAME) is not allowed" };
      }
    } else if ((c === "<" || c === ">") && next === "(") {
      return { error: "shell-substitution", reason: "process substitution is not allowed" };
    } else if (c === "&" && next === "&") {
      if (!endSegment()) return noTarget;
      i++;
    } else if (c === "|" && next === "|") {
      if (!endSegment()) return noTarget;
      i++;
    } else if (c === ";" || c === "|" || c === "\n" || c === "&") {
      if (!endSegment()) return noTarget;
    } else if (c === ">" || c === "<") {
      // fd prefix like 2> or 2>&1
      let op = c;
      if (inWord && /^\d+$/.test(word)) {
        op = word + c;
        word = "";
        inWord = false;
      } else {
        endWord();
      }
      if (next === ">" || next === "&") {
        op += next;
        i++;
      } else if (c === ">" && next === "|") {
        // >| writes the file even under noclobber: the same as >.
        i++;
      }
      if (op.endsWith("&")) {
        // >&1, 2>&1, >&-: duplicating or closing a descriptor. Anything else
        // (>&file) is a redirect to a file, and is checked like one.
        const dup = /^(\d+|-)(?=$|[\s;|&<>])/.exec(command.slice(i + 1));
        if (dup) {
          redirects.push({ op, target: dup[1]! });
          i += dup[1]!.length;
          continue;
        }
        op = op.slice(0, -1);
      }
      pendingRedirect = op;
    } else if (/\s/.test(c)) {
      endWord();
    } else if (c === "*" || c === "?" || c === "[" || c === "{") {
      return {
        error: "glob",
        reason:
          "unquoted globs and brace expansion (* ? [ {) are not allowed; name the files, or use the Glob tool",
      };
    } else {
      word += c;
      inWord = true;
    }
  }
  if (!endSegment()) return noTarget;
  return segments;
}

const ENV_DUMP = new Set(["env", "printenv", "export", "set", "declare", "typeset", "compgen"]);
const NETWORK = new Set([
  "curl",
  "wget",
  "nc",
  "ncat",
  "netcat",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "ftp",
  "telnet",
  "socat",
  "gh",
  "http",
  "https",
]);
const SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "eval",
  "source",
  ".",
  "exec",
  "xargs",
  "sudo",
  "su",
  "doas",
]);
const INLINE_FLAGS: Record<string, string[]> = {
  node: ["-e", "--eval", "-p", "--print"],
  python: ["-c"],
  python3: ["-c"],
  perl: ["-e", "-E"],
  ruby: ["-e"],
  deno: ["eval"],
  bun: ["-e", "--eval"],
};
const GIT_READ = new Set(["status", "diff", "log", "show", "blame", "ls-files", "rev-parse", "grep"]);
/** git flags that write files, read outside the repository, or run other programs. */
const GIT_UNSAFE_FLAGS = [
  "--output",
  "--no-index",
  "--ext-diff",
  "--textconv",
  "--open-files-in-pager",
  "-O",
];
/** Flags that make node (or npm passing them on) load code from somewhere other than the repository's files. */
const NODE_CODE_FLAGS = [
  "-e",
  "--eval",
  "-p",
  "--print",
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--env-file",
  "--env-file-if-exists",
  "--inspect",
  "--inspect-brk",
];
const RECURSIVE_SEARCH = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);
const NODE_RUNNERS = new Set(["node", "npm", "npx", "pnpm", "yarn", "bun"]);
const hasFlag = (args: string[], flags: string[]) =>
  args.some((a) => flags.some((f) => a === f || a.startsWith(`${f}=`)));
const GIT_NETWORK = new Set(["clone", "fetch", "pull", "ls-remote", "submodule"]);

function decideBash(command: string, cwd: string, ctx: PolicyContext): Decision {
  if (!command.trim()) return refuse("command-not-allowed", "empty command");
  // Said first, so a heredoc body full of braces isn't reported as a glob.
  if (/<<-?\s*['"]?[A-Za-z_]/.test(command))
    return refuse("command-not-allowed", "heredocs are not supported; use the Write tool");
  const parsed = splitCommand(command);
  if (!Array.isArray(parsed)) return refuse(parsed.error, parsed.reason);

  let here = cwd;
  const matched: string[] = [];
  for (const seg of parsed) {
    const words = seg.words;
    // A leading VAR=value changes the environment of what runs.
    const first = words[0];
    if (first !== undefined && /^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) {
      return refuse("command-not-allowed", `environment assignment ${first.split("=")[0]}=...`);
    }
    for (const r of seg.redirects) {
      if (r.op.endsWith("&")) continue;
      if (r.op.startsWith("<<"))
        return refuse("command-not-allowed", "heredocs are not supported; use the Write tool");
      // <file reads; >file, >>file and <>file (read-write, creates it) write.
      if (r.op.includes("<") && !r.op.includes(">")) {
        const refused = checkPath(r.target, here, ctx);
        if (refused) return refused;
        continue;
      }
      if (r.target === "/dev/null") continue;
      const w = checkWrite(r.target, here, ctx);
      if (!w.allow) return w;
    }
    const [cmd, ...args] = words;
    if (cmd === undefined) continue;
    const name = basename(cmd);

    // Paths named anywhere in the command: secrets and escapes first.
    for (const word of words) {
      const value = word.includes("=") && word.startsWith("-") ? word.slice(word.indexOf("=") + 1) : word;
      if (isSecretPath(value)) return refuse("secrets", `${value} is a secrets file`);
      if (/\/proc\/[^/]+\/environ/.test(value)) return refuse("env-dump", "reads a process environment");
      if (value.startsWith("~")) return refuse("outside-worktree", `${value} is outside the worktree`);
      if (looksLikePath(value) && !value.startsWith("-")) {
        const abs = at(ctx, here, value);
        if (!isInside(ctx.root, abs) && value !== "/dev/null")
          return refuse("outside-worktree", `${abs} is outside the worktree`);
      }
    }

    if (name === "git") {
      if (args[0]?.startsWith("-")) {
        return refuse("git-write", "git options before the subcommand (-c, -C, --git-dir) are not allowed");
      }
      const sub = args.find((a) => !a.startsWith("-"));
      if (hasFlag(args, GIT_UNSAFE_FLAGS)) {
        return refuse(
          "git-write",
          `git ${sub} with ${args.find((a) => a.startsWith("-"))} reads or writes outside git's view`,
        );
      }
      if (sub === "push")
        return refuse(
          "git-push",
          "workers never push; foreman opens the pull request after the judge passes the branch",
        );
      if (sub === "remote" && args.some((a) => ["add", "set-url", "rename"].includes(a)))
        return refuse("git-push", "workers cannot change remotes");
      if (sub && GIT_NETWORK.has(sub)) return refuse("network", `git ${sub} reaches the network`);
      if (!sub || !GIT_READ.has(sub))
        return refuse(
          "git-write",
          `git ${sub ?? ""} changes the repository; foreman owns commits and branches`.replace("  ", " "),
        );
    }
    if (ENV_DUMP.has(name)) return refuse("env-dump", `${name} prints or changes environment variables`);
    if (NETWORK.has(name)) return refuse("network", `${name} reaches the network`);
    if (SHELLS.has(name)) return refuse("inline-code", `${name} runs code foreman cannot see`);
    if (INLINE_FLAGS[name] && hasFlag(args, INLINE_FLAGS[name]!)) {
      return refuse("inline-code", `${name} with inline code`);
    }
    if (
      NODE_RUNNERS.has(name) &&
      (hasFlag(args, NODE_CODE_FLAGS) || args.some((a) => /\b(data|javascript):/.test(a)))
    ) {
      return refuse("inline-code", `${name} with a flag that loads code from outside the repository's files`);
    }
    if (
      name === "find" &&
      args.some((a) =>
        ["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"].includes(
          a,
        ),
      )
    ) {
      return refuse("inline-code", "find with -exec, -delete or an output file");
    }
    if (RECURSIVE_SEARCH.has(name)) {
      // A recursive search reads every file under its folders; refuse it where a secrets file lives.
      const recursive =
        name === "rg" || name === "ag" || args.some((x) => /^-[a-zA-Z]*[rR]/.test(x) || x === "--recursive");
      const operands = args.filter((x) => !x.startsWith("-"));
      const folders = (operands.length > 1 ? operands.slice(1) : ["."]).map((x) => at(ctx, here, x));
      for (const f of recursive ? folders : []) {
        const secret = existsSync(f) && statSync(f).isDirectory() ? secretUnder(f) : null;
        if (secret)
          return refuse(
            "secrets",
            `${name} would search ${relOrAbs(ctx.root, secret)}; use the Grep tool with a glob`,
          );
      }
    }
    if (name === "sort" && hasFlag(args, ["-o", "--output"])) {
      return refuse("out-of-scope", "sort -o writes a file; use the Write tool");
    }
    if (name === "sed") {
      // sed scripts can read (r), write (w) and run commands (e). Only printing a
      // line range is allowed: sed -n 10,40p file.
      const [flag, script, ...files] = args;
      if (flag !== "-n" || !/^\d+(,\d+)?p$/.test(script ?? "") || files.length === 0) {
        return refuse(
          "out-of-scope",
          "only `sed -n N,Mp FILE` is allowed; use Read for files and Edit to change them",
        );
      }
    }
    if (name === "cd") {
      const target = args[0] ?? ctx.root;
      const abs = at(ctx, here, target);
      if (!isInside(ctx.root, abs)) return refuse("outside-worktree", `cd to ${abs} leaves the worktree`);
      here = abs;
      matched.push("cd");
      continue;
    }
    if (name === "mkdir" || name === "touch") {
      for (const a of args.filter((a) => !a.startsWith("-"))) {
        const abs = at(ctx, here, a);
        if (!isInside(ctx.root, abs)) return refuse("outside-worktree", `${abs} is outside the worktree`);
        if (relative(ctx.root, abs).split(sep).includes(".git")) {
          return refuse("git-write", `${a} is git's own data; foreman owns the repository`);
        }
      }
    }

    const pattern = ctx.bash.find((p) => matchesPrefix(words, p));
    if (!pattern)
      return refuse("command-not-allowed", `\`${words.join(" ")}\` is not in foreman.yaml policy.bash`);
    matched.push(pattern);
  }
  return allow(`bash:${[...new Set(matched)].join(", ")}`);
}

function looksLikePath(word: string): boolean {
  return (
    word.startsWith("/") ||
    word.startsWith("./") ||
    word.startsWith("../") ||
    word === ".." ||
    word.includes("/../")
  );
}

/** `npm test` matches `npm test -- --reporter dot`; `*` matches any one word. */
export function matchesPrefix(words: string[], pattern: string): boolean {
  const want = pattern.trim().split(/\s+/);
  if (words.length < want.length) return false;
  return want.every(
    (w, i) => w === "*" || w === (i === 0 ? basename(words[0] ?? "") : words[i]) || w === words[i],
  );
}
