import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

/**
 * foreman.yaml and the briefs. Both are validated with Zod, and a bad file is
 * reported with its path and the field that is wrong, never as a stack trace.
 */

const Caps = z.strictObject({
  usd: z.number().positive().max(100),
  turns: z.number().int().positive().max(500),
  minutes: z.number().positive().max(240),
});

const Model = z.strictObject({
  model: z.string().min(1),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  caps: Caps,
});

const ConfigFile = z.strictObject({
  base: z.string().min(1).default("main"),
  test: z.string().min(1),
  rules: z.string().min(1),
  skills: z.string().min(1).optional(),
  briefs: z.string().min(1).default("foreman/briefs"),
  parallel: z.number().int().min(1).max(8).default(3),
  worker: Model,
  judge: Model,
  policy: z.strictObject({
    bash: z.array(z.string().min(1)).min(1),
    /** Hosts the Bash sandbox may reach. Empty means no network at all. */
    network: z.array(z.string().min(1)).default([]),
  }),
});

export type Caps = z.infer<typeof Caps>;
export type ModelSettings = z.infer<typeof Model>;

export type Config = Omit<z.infer<typeof ConfigFile>, "rules" | "skills" | "briefs"> & {
  /** The directory foreman.yaml is in: the repository root. */
  root: string;
  rules: string;
  rulesText: string;
  skills: string | null;
  briefs: string;
  /** Where foreman keeps its ledger, worktrees, progress files and reports. */
  state: string;
  /** Folders the Bash sandbox hides from workers' commands, beyond secrets files (the eval's hidden tests). */
  hidden?: string[];
};

/** An error with a message meant for the person running foreman: printed without a stack trace. */
export class ForemanError extends Error {
  override name = "ForemanError";
}

export function loadConfig(file: string): Config {
  const path = resolve(file);
  if (!existsSync(path)) {
    throw new ForemanError(
      `${path} not found. foreman looks for foreman.yaml in the current directory; pass --config to use another.`,
    );
  }
  const parsed = parseFile(path, ConfigFile, parseYaml(readFileSync(path, "utf8")) ?? {});
  const root = dirname(path);
  const rules = resolve(root, parsed.rules);
  if (!existsSync(rules)) throw new ForemanError(`${path}: rules file ${parsed.rules} not found`);
  const skills = parsed.skills ? resolve(root, parsed.skills) : null;
  if (skills && !existsSync(skills))
    throw new ForemanError(`${path}: skills folder ${parsed.skills} not found`);
  return {
    ...parsed,
    root,
    rules,
    rulesText: readFileSync(rules, "utf8"),
    skills,
    briefs: resolve(root, parsed.briefs),
    state: join(root, ".foreman"),
  };
}

// ---------------------------------------------------------------------------
// Briefs

const Frontmatter = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/, "lowercase letters, digits and hyphens"),
  title: z.string().min(1),
  files: z.array(z.string().min(1)).min(1),
  test: z.string().min(1).optional(),
});

export type Brief = z.infer<typeof Frontmatter> & {
  path: string;
  /** The markdown after the frontmatter: what the person wants done. */
  body: string;
  /** The bullets under "## Done when". The judge scores each one. */
  doneWhen: string[];
};

export function parseBrief(path: string, text: string): Brief {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!match)
    throw new ForemanError(`${path}: a brief starts with a --- frontmatter block (name, title, files)`);
  const meta = parseFile(path, Frontmatter, parseYaml(match[1] ?? "") ?? {});
  const fileName = basename(path, ".md");
  if (fileName !== "brief" && fileName !== meta.name) {
    throw new ForemanError(
      `${path}: name is "${meta.name}" but the file is ${basename(path)}; keep them the same`,
    );
  }
  const body = (match[2] ?? "").trim();
  const doneWhen = doneWhenBullets(body);
  if (doneWhen.length === 0) {
    throw new ForemanError(
      `${path}: add a "## Done when" section with one bullet per thing the judge should check`,
    );
  }
  return { ...meta, path, body, doneWhen };
}

export function loadBriefs(config: Config, names: string[] = []): Brief[] {
  if (!existsSync(config.briefs)) throw new ForemanError(`briefs folder ${config.briefs} not found`);
  const all = readdirSync(config.briefs)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => {
      const path = join(config.briefs, f);
      return parseBrief(path, readFileSync(path, "utf8"));
    });
  if (names.length === 0) return all;
  return names.map((name) => {
    const brief = all.find((b) => b.name === name);
    if (!brief)
      throw new ForemanError(
        `no brief named ${name} in ${config.briefs} (have: ${all.map((b) => b.name).join(", ")})`,
      );
    return brief;
  });
}

function doneWhenBullets(body: string): string[] {
  const section = /^## Done when\s*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(body);
  if (!section) return [];
  const bullets: string[] = [];
  for (const line of (section[1] ?? "").split("\n")) {
    if (/^\s*[-*] /.test(line)) bullets.push(line.replace(/^\s*[-*] /, "").trim());
    else if (/^\s{2,}\S/.test(line) && bullets.length) bullets[bullets.length - 1] += " " + line.trim();
  }
  return bullets;
}

function parseFile<T extends z.ZodType>(path: string, schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  const lines = result.error.issues.map((i) => `  ${i.path.join(".") || "(top level)"}: ${i.message}`);
  throw new ForemanError(`${path} is not valid:\n${lines.join("\n")}`);
}
