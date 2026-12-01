import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CloseCode } from "@irtio/protocol";
import { describe, expect, it } from "vitest";
import type { Io } from "./api.js";
import { run, USAGE } from "./main.js";
import { SKILL_FILE } from "./skill.js";

// As it's installed: with LF, though a checkout with core.autocrlf has it with CRLF.
const skill = readFileSync(SKILL_FILE, "utf8").replaceAll("\r\n", "\n");

const docsDir = fileURLToPath(new URL("../../../docs/", import.meta.url));

/** The code in a Markdown page: fenced blocks and inline code spans. */
function codeOf(markdown: string): string {
  const fences = [...markdown.matchAll(/```[\s\S]*?```/g)].map((m) => m[0]);
  const spans = [...markdown.replace(/```[\s\S]*?```/g, "").matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
  return [...fences, ...spans].join("\n");
}

function publicDocs(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return publicDocs(path);
    return name.endsWith(".public.md") ? [readFileSync(path, "utf8")] : [];
  });
}

function io(cwd: string): Io & { lines: string[]; errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { cwd, env: {}, out: (l) => lines.push(l), err: (l) => errors.push(l), lines, errors };
}

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "irt-skill-"));
  writeFileSync(join(root, "irt.config.ts"), "export default {};\n");
  mkdirSync(join(root, "src"));
  return root;
}

describe("irt skill install", () => {
  it("writes the skill into the project's .claude/skills, from any directory inside it", async () => {
    const root = project();
    const t = io(join(root, "src"));
    expect(await run(["skill", "install"], t)).toBe(0);
    const file = join(root, ".claude", "skills", "irt", "SKILL.md");
    expect(readFileSync(file, "utf8")).toBe(skill);
    expect(t.lines).toEqual([`wrote the IRT skill to ${file}`]);
  });

  it("writes to --dir instead", async () => {
    const root = project();
    const t = io(root);
    expect(await run(["skill", "install", "--dir", "agent/skills/irt"], t)).toBe(0);
    expect(readFileSync(join(root, "agent", "skills", "irt", "SKILL.md"), "utf8")).toBe(skill);
    expect(existsSync(join(root, ".claude"))).toBe(false);
  });

  it("leaves an identical file alone, whatever its line endings, and refuses to replace a changed one without --force", async () => {
    const root = project();
    const file = join(root, ".claude", "skills", "irt", "SKILL.md");
    expect(await run(["skill", "install"], io(root))).toBe(0);

    const again = io(root);
    expect(await run(["skill", "install"], again)).toBe(0);
    expect(again.lines).toEqual([`${file} is already up to date`]);

    writeFileSync(file, skill.replaceAll("\n", "\r\n"));
    const checkedOut = io(root);
    expect(await run(["skill", "install"], checkedOut)).toBe(0);
    expect(checkedOut.lines).toEqual([`${file} is already up to date`]);

    writeFileSync(file, skill + "\nOur own notes.\n");
    const refused = io(root);
    expect(await run(["skill", "install"], refused)).toBe(1);
    expect(refused.errors).toEqual([`irt: ${file} exists and differs from this CLI's skill; run irt skill install --force to replace it`]);
    expect(readFileSync(file, "utf8")).toContain("Our own notes.");

    expect(await run(["skill", "install", "--force"], io(root))).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(skill);
  });

  it("rejects other subcommands and flags in one line", async () => {
    const t = io(project());
    expect(await run(["skill", "remove"], t)).toBe(1);
    expect(await run(["skill", "install", "--overwrite"], t)).toBe(1);
    expect(t.errors).toHaveLength(2);
    for (const e of t.errors) expect(e).toMatch(/^irt: .*use irt skill install \[--dir <path>\] \[--force\]$/);
  });
});

describe("the skill", () => {
  it("has the frontmatter Claude Code reads", () => {
    const front = /^---\nname: irt\ndescription: (.+)\n---\n/.exec(skill);
    expect(front).not.toBeNull();
    expect(front![1]!.length).toBeLessThan(1024);
  });

  it("mentions only commands, subcommands and flags the CLI has", () => {
    const commands = new Map<string, Set<string>>();
    for (const line of USAGE.split("\n")) {
      const m = /^ {2}([a-z]+)(.*)$/.exec(line);
      if (!m) continue;
      const subs = new Set<string>();
      if (/^ [a-z]/.test(m[2]!)) for (const alt of m[2]!.split("|")) subs.add(/[a-z]+/.exec(alt)![0]);
      commands.set(m[1]!, subs);
    }
    expect([...commands.keys()]).toContain("skill");

    const used = [...skill.matchAll(/(?:npx @irtio\/cli|npx irt|\birt) ([a-z]+)(?: ([a-z]+))?/g)];
    expect(used.length).toBeGreaterThan(10);
    for (const [text, command, sub] of used) {
      const subs = commands.get(command!);
      expect(subs, `${text}: irt has no command ${command}`).toBeDefined();
      if (subs!.size > 0) expect(subs!.has(sub ?? ""), `${text}: irt ${command} has no subcommand ${sub}`).toBe(true);
    }
    for (const [flag] of skill.matchAll(/--[a-z][a-z-]*/g)) expect(USAGE, `the skill mentions ${flag}`).toContain(flag);
  });

  // The skill is written by hand from the agent guide, which llms-small.txt and the MCP server's
  // docs are built from, so a rename in the docs has to reach it too.
  it("names only APIs the public docs show in their code", () => {
    const docs = codeOf(publicDocs(docsDir).join("\n"));
    const names = new Set<string>();
    for (const [path] of codeOf(skill).matchAll(/(?<![\w$])[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g)) {
      for (const part of path.split(".")) if (part.length >= 4) names.add(part);
    }
    // Vitest's matcher, and a type named only for the example.
    for (const own of ["toContainEqual", "State"]) names.delete(own);
    expect(names.size).toBeGreaterThan(150);
    const missing = [...names].filter((n) => !new RegExp(`(^|[^\\w$])${n.replaceAll("$", "\\$")}(?![\\w$])`).test(docs));
    expect(missing, "the skill names these, and no public docs page's code does").toEqual([]);
  });

  it("lists only close codes the SDK has", () => {
    const codes = new Set<number>(Object.values(CloseCode));
    const listed = [...skill.matchAll(/^\| (\d{4}) \|/gm)].map((m) => Number(m[1]));
    expect(listed.length).toBeGreaterThan(5);
    expect(listed.filter((c) => !codes.has(c))).toEqual([]);
  });
});
