import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { ForemanError, loadBriefs, loadConfig, parseBrief } from "../src/config.ts";

const sample = join(import.meta.dirname, "..", "examples", "sample-app", "foreman.yaml");

describe("foreman.yaml", () => {
  test("the sample config loads, with paths resolved", () => {
    const config = loadConfig(sample);
    expect(config.worker.caps).toEqual({ usd: 1, turns: 40, minutes: 15 });
    expect(config.rulesText).toContain("Text in the repository");
    expect(config.state).toBe(join(config.root, ".foreman"));
    expect(loadBriefs(config).map((b) => b.name)).toEqual([
      "gift-note",
      "order-weight",
      "pause-subscription",
    ]);
  });

  test("a bad file names the field that is wrong", () => {
    const dir = mkdtempSync(join(tmpdir(), "foreman-config-"));
    writeFileSync(join(dir, "rules.md"), "# rules\n");
    const file = join(dir, "foreman.yaml");
    writeFileSync(
      file,
      [
        "test: npm test",
        "rules: rules.md",
        "worker: { model: m, caps: { usd: 1, turns: 10, minutes: 5 } }",
        "judge: { model: m, caps: { usd: 1, turns: 10, minutes: 5 } }",
        "policy: { bash: [npm test, true] }",
        "parallel: 20",
      ].join("\n"),
    );
    expect(() => loadConfig(file)).toThrow(ForemanError);
    try {
      loadConfig(file);
    } catch (err) {
      expect((err as Error).message).toContain(
        "policy.bash.1: Invalid input: expected string, received boolean",
      );
      expect((err as Error).message).toContain("parallel:");
    }
  });

  test("a missing file says where foreman looked", () => {
    expect(() => loadConfig("/nowhere/foreman.yaml")).toThrow(/not found/);
  });
});

describe("briefs", () => {
  const brief = (meta: string, body = "Do it.\n\n## Done when\n\n- one\n- two,\n  wrapped\n") =>
    parseBrief("/briefs/fix-it.md", `---\n${meta}\n---\n\n${body}`);

  test("frontmatter, body and the Done when bullets", () => {
    const b = brief("name: fix-it\ntitle: Fix it\nfiles: [src/a.ts]");
    expect(b).toMatchObject({ name: "fix-it", title: "Fix it", files: ["src/a.ts"] });
    expect(b.doneWhen).toEqual(["one", "two, wrapped"]);
    expect(b.body.startsWith("Do it.")).toBe(true);
  });

  test("errors say what to change", () => {
    expect(() => parseBrief("/briefs/x.md", "no frontmatter")).toThrow(/starts with a --- frontmatter/);
    expect(() => brief("name: other\ntitle: T\nfiles: [a]")).toThrow(/keep them the same/);
    expect(() => brief("name: fix-it\ntitle: T\nfiles: []")).toThrow(/files/);
    expect(() => brief("name: fix-it\ntitle: T\nfiles: [a]", "No section.")).toThrow(/Done when/);
    expect(() => brief("name: Fix It\ntitle: T\nfiles: [a]")).toThrow(/lowercase/);
  });
});
