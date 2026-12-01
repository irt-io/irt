import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CliError, type Io } from "./api.js";
import { CONFIG } from "./build.js";

/** The skill shipped with the CLI; one directory up from both src/ and dist/. */
export const SKILL_FILE = fileURLToPath(new URL("../skill/SKILL.md", import.meta.url));

/** Git checks the skill out with CRLF under core.autocrlf, here and in the project it's installed in. */
function lf(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

/** The project directory: the nearest one with irt.config.ts, or `cwd` when there's none. */
function projectRoot(cwd: string): string {
  for (let at = resolve(cwd); ; ) {
    if (existsSync(join(at, CONFIG))) return at;
    const up = dirname(at);
    if (up === at) return resolve(cwd);
    at = up;
  }
}

/**
 * `irt skill install [--dir <path>] [--force]`: writes the IRT agent skill to
 * .claude/skills/irt/SKILL.md in the project, or to SKILL.md in `--dir`.
 */
export function skill(io: Io, argv: string[]): void {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: { dir: { type: "string" }, force: { type: "boolean" } }, allowPositionals: true, strict: true });
  } catch (e) {
    throw new CliError(`${(e as Error).message}; use irt skill install [--dir <path>] [--force]`);
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1 || positionals[0] !== "install") throw new CliError("use irt skill install [--dir <path>] [--force]");
  const dir = values.dir ? resolve(io.cwd, values.dir) : join(projectRoot(io.cwd), ".claude", "skills", "irt");
  const file = join(dir, "SKILL.md");
  const text = lf(readFileSync(SKILL_FILE, "utf8"));
  if (existsSync(file)) {
    if (lf(readFileSync(file, "utf8")) === text) {
      io.out(`${file} is already up to date`);
      return;
    }
    if (!values.force) throw new CliError(`${file} exists and differs from this CLI's skill; run irt skill install --force to replace it`);
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, text);
  io.out(`wrote the IRT skill to ${file}`);
}
