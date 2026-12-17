#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CONFIG, loadConfig } from "@irtio/cli/build";
import { serve } from "./mcp.js";
import { Runner } from "./runner.js";
import { callTool, findServe, listTools, SHOTS_DIR, serveHttp } from "./serve.js";
import type { SpeechConfig } from "./speech.js";

function hasConfig(dir: string): boolean {
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (existsSync(join(at, CONFIG))) return true;
    if (dirname(at) === at) return false;
  }
}

const USAGE = `usage, in the project's directory:
  irt-playtest mcp [--chromium <path>]                  serves the play tools over stdio for a coding agent
  irt-playtest serve [--port <n>] [--chromium <path>]   serves them on a local port, holding the browser session
  irt-playtest call <tool> ['<json>']                   calls a tool on the running serve and prints its result
  irt-playtest call                                     lists the tools and their arguments
--chromium, or IRT_PLAYTEST_CHROMIUM, launches that Chromium or Chrome instead of Playwright's.`;

const [command, ...rest] = process.argv.slice(2);
const where = rest[0];
if (command === "wait" && where) {
  // Run by the coding agent in the background, from play_join's wake: ends when the player has something for it.
  const { get } = await import("node:http");
  const [port, ...path] = where.split("/");
  const ended = await new Promise<boolean>((done) => {
    get({ host: "127.0.0.1", port: Number(port), path: `/${path.join("/")}` }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => process.stdout.write(body, () => done(res.statusCode === 200)));
    }).on("error", (e) => {
      console.log(`the play tools aren't answering (${e.message}); they closed, or the coding agent restarted them`);
      done(false);
    });
  });
  process.exit(ended ? 0 : 1);
}
if (command === "call") {
  try {
    const { url, root } = findServe(process.cwd());
    if (where === undefined) {
      console.log(JSON.stringify(await listTools(url), null, 2));
      process.exit(0);
    }
    let args: Record<string, unknown> = {};
    if (rest[1] !== undefined) {
      try {
        args = JSON.parse(rest[1]) as Record<string, unknown>;
      } catch (e) {
        throw new Error(`the arguments aren't JSON (${(e as Error).message}); quote them, as '{"player":"p1"}'`);
      }
      if (typeof args !== "object" || args === null || Array.isArray(args)) throw new Error(`the arguments must be a JSON object, as '{"player":"p1"}'`);
    }
    const out = await callTool(url, where, args, join(root, SHOTS_DIR));
    console.log(JSON.stringify(out.result));
    process.exit(out.isError ? 1 : 0);
  } catch (e) {
    console.error(`irt-playtest: ${(e as Error).message}`);
    process.exit(1);
  }
}
if (command !== "mcp" && command !== "serve") {
  console.error(USAGE);
  process.exit(1);
}
let port = 0;
let chromium = process.env.IRT_PLAYTEST_CHROMIUM ? resolve(process.env.IRT_PLAYTEST_CHROMIUM) : undefined;
for (let i = 0; i < rest.length; i += 2) {
  const [flag, value] = [rest[i], rest[i + 1]];
  if (flag === "--port" && command === "serve" && /^\d+$/.test(value ?? "") && Number(value) <= 65535) port = Number(value);
  else if (flag === "--chromium" && value && !value.startsWith("-")) chromium = resolve(value);
  else {
    console.error(USAGE);
    process.exit(1);
  }
}
if (chromium && !existsSync(chromium)) {
  console.error(`irt-playtest: there's no Chromium at ${chromium}, the path --chromium or IRT_PLAYTEST_CHROMIUM gives`);
  process.exit(1);
}
let root = process.cwd();
let module: string | undefined;
let speech: SpeechConfig | undefined;
// A directory without irt.config.ts still gets the built-in commands, on full URLs.
if (hasConfig(root)) {
  try {
    const loaded = await loadConfig(root);
    root = loaded.root;
    module = loaded.config.playtest?.module;
    speech = loaded.config.playtest?.speech;
  } catch (e) {
    console.error(`irt-playtest: ${(e as Error).message}`);
    process.exit(1);
  }
}
const runner = new Runner({ root, module, speech, chromium });
if (command === "mcp") {
  await serve(runner);
  process.exit(0);
}
const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());
process.once("SIGHUP", () => stop.abort());
try {
  const { closed } = await serveHttp(runner, root, port, stop.signal);
  console.log(`irt-playtest: serving the play tools; call them with \`npx @irtio/playtest call <tool> '<json>'\` in this project, and stop with Ctrl-C`);
  await closed;
} catch (e) {
  console.error(`irt-playtest: ${(e as Error).message}`);
  await runner.close();
  process.exit(1);
}
process.exit(0);
