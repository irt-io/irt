import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CloseCode } from "./index.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const ERRORS = "docs/client/errors.public.md";
const doc = readFileSync(join(repo, ERRORS), "utf8");

/** Source files under `dir`, without tests, which may use made-up codes. */
function sources(dir: string, ext: RegExp): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== "node_modules" && name !== "tests" && name !== "dist") out.push(...sources(path, ext));
    } else if (ext.test(name) && !/\.test\.ts$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

function packageAndCrateSources(): string[] {
  const roots = [...readdirSync(join(repo, "packages")).map((p) => join(repo, "packages", p, "src")), ...readdirSync(join(repo, "crates")).map((c) => join(repo, "crates", c, "src"))];
  return roots.flatMap((r) => {
    try {
      return sources(r, /\.(ts|rs)$/);
    } catch {
      return [];
    }
  });
}

/** Rust's unit tests sit in the same file as the code, after `#[cfg(test)]`. */
function withoutRustTests(text: string): string {
  const at = text.indexOf("#[cfg(test)]");
  return at < 0 ? text : text.slice(0, at);
}

describe("the errors reference", () => {
  it("has a row for every close code, with its CloseCode name", () => {
    const missing = Object.entries(CloseCode)
      .filter(([name, code]) => !doc.includes(`| ${code} | \`${name}\` |`))
      .map(([name, code]) => `${code} ${name}`);
    expect(missing, `these close codes have no row in ${ERRORS}'s close code table`).toEqual([]);
  });

  it("has a row for every close code a crate sends", () => {
    const sent = new Map<number, string>();
    for (const file of packageAndCrateSources().filter((f) => f.endsWith(".rs"))) {
      for (const m of withoutRustTests(readFileSync(file, "utf8")).matchAll(/const [A-Z_]+: u16 = (4\d{3});/g)) sent.set(Number(m[1]), relative(repo, file));
    }
    // The public repository has only the native room core's crates, which send a few.
    expect(sent.size).toBeGreaterThan(2);
    const known = new Set<number>(Object.values(CloseCode));
    const missing = [...sent].filter(([code]) => !known.has(code) || !doc.includes(`| ${code} | `)).map(([code, file]) => `${code} in ${file}`);
    expect(missing, `these close codes aren't in CloseCode or have no row in ${ERRORS}`).toEqual([]);
  });

  it("has a row for every E_ code the SDKs and services return", () => {
    const used = new Map<string, string>();
    for (const file of packageAndCrateSources()) {
      const text = file.endsWith(".rs") ? withoutRustTests(readFileSync(file, "utf8")) : readFileSync(file, "utf8");
      for (const m of text.matchAll(/["'`](E_[A-Z_]+)["'`]/g)) used.set(m[1]!, relative(repo, file));
    }
    expect(used.size).toBeGreaterThan(5);
    const missing = [...used].filter(([code]) => !doc.includes(`| \`${code}\` |`)).map(([code, file]) => `${code} in ${file}`);
    expect(missing, `these error codes have no row in ${ERRORS}; add one before shipping them`).toEqual([]);
  });
});
