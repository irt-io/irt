import { cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { loadConfig } from "../../cli/src/build.js";
import type { IrtConfig } from "../../cli/src/config.js";
import { dev, type DevServer } from "../../cli/src/dev.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixture/", import.meta.url));

/** A copy of the fixture game in a temp directory, served by irt dev. */
export async function startProject(settings?: IrtConfig["settings"]): Promise<{ root: string; server: DevServer; close(): Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "irt-playtest-"));
  const root = join(dir, "fixture");
  cpSync(fixture, root, { recursive: true });
  symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "junction");
  await build({ entryPoints: [join(root, "page.ts")], outfile: join(root, "web", "main.js"), bundle: true, format: "esm", platform: "browser", target: "es2022", conditions: ["source"], logLevel: "silent" });
  const { config } = await loadConfig(root);
  const lines: string[] = [];
  const server = await dev({ cwd: root, env: {}, out: (l) => lines.push(l), err: (l) => lines.push(l) }, root, settings ? { ...config, settings } : config, 0, false);
  return {
    root,
    server,
    async close() {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function until(test: () => Promise<boolean> | boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await test())) {
    if (Date.now() > deadline) throw new Error(`not true within ${ms} ms`);
    await sleep(100);
  }
}

/** Rejects when `work` hasn't settled within `ms`, so a hang fails a test with its name. */
export function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([work, sleep(ms).then(() => Promise.reject(new Error(`${what} didn't settle within ${ms} ms`)))]);
}

/** The keys a page's key log, from the fixture's window.keyLog, has pressed and not released. */
export function keysDown(log: string[]): string[] {
  const down = new Set<string>();
  for (const e of log) {
    const key = e.slice(1).replace(/\*$/, "");
    if (e[0] === "d") down.add(key);
    else down.delete(key);
  }
  return [...down];
}

/** Speech engines for the tests: shell commands that need no models; see test/engines. */
export const shellSpeech = {
  listen: `node ${fileURLToPath(new URL("./engines/listen.mjs", import.meta.url))} {wav}`,
  speak: `node ${fileURLToPath(new URL("./engines/speak.mjs", import.meta.url))} {wav}`,
};
