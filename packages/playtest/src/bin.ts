#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CONFIG, loadConfig } from "@irtio/cli/build";
import { serve } from "./mcp.js";
import { Runner } from "./runner.js";
import type { SpeechConfig } from "./speech.js";

function hasConfig(dir: string): boolean {
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (existsSync(join(at, CONFIG))) return true;
    if (dirname(at) === at) return false;
  }
}

const [command] = process.argv.slice(2);
if (command !== "mcp") {
  console.error("usage: irt-playtest mcp, in the project's directory; it serves the play tools over stdio for a coding agent");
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
await serve(new Runner({ root, module, speech }));
process.exit(0);
