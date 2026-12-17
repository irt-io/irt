// The built-in speech engines, in a child process: ONNX Runtime's inference is synchronous
// native work that would otherwise stall the MCP server, Playwright's bindings and the page
// watchdog's pings, and a worker thread stopped while ONNX Runtime loads aborts the whole
// process. Messages are handled one at a time. Kept to syntax Node can run as it is.

import { type ChildProcess, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export type Engine = "listen" | "speak";

/** Where the engines' packages are installed, and the directory with the package.json and lockfile that pin them. */
export interface EnginePackages {
  dir: string;
  source: string;
}

export type EngineRequest =
  | { type: "load"; what: Engine; model: string; dtype: string; cacheDir: string; engines: EnginePackages; attempt: number; threads: number }
  | { type: "transcribe"; id: number; samples: Float32Array }
  | { type: "speak"; id: number; text: string; voice: string };

export type EngineReply =
  | { type: "installing" }
  | { type: "installed" }
  | { type: "progress"; what: Engine; file: string; downloading: boolean; loaded: number; total: number }
  | { type: "ready"; what: Engine }
  | { type: "failed"; what: Engine; error: string }
  | { type: "done"; id: number; text: string }
  | { type: "done"; id: number; samples: Float32Array; sampleRate: number }
  | { type: "error"; id: number; error: string };

type Transcriber = (samples: Float32Array) => Promise<{ text: string } | { text: string }[]>;
type Speaker = { stream(text: unknown, opts: { voice: string }): AsyncIterable<{ audio: { audio: Float32Array; sampling_rate: number } }> };

let asr: Transcriber | undefined;
let tts: Speaker | undefined;
let splitter: (new () => { push(text: string): void; close(): void }) | undefined;
let queue: Promise<unknown> = Promise.resolve();
// One install for both engines of a start, failed or not.
let installing: { attempt: number; entry: Promise<string> } | undefined;
let npm: { child: ChildProcess; dir: string } | undefined;

function send(m: EngineReply): void {
  process.send!(m);
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// Stopped while npm installs, as when the speech engines are stopped or their parent goes, the
// install is stopped too and its directory removed, rather than left running.
function stopInstall(): void {
  if (!npm) return;
  npm.child.kill();
  try {
    rmSync(npm.dir, { recursive: true, force: true });
  } catch {
    // The next install sweeps it once this process is gone.
  }
}
process.once("SIGTERM", () => {
  stopInstall();
  // Dies of the signal as it would have, which the parent reports.
  process.kill(process.pid, "SIGTERM");
});
process.once("disconnect", () => {
  stopInstall();
  process.exit(0);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Removes from beside `dir` the directories of installs whose process is gone. Other sets of
 * engines stay, since an older @irtio/playtest running elsewhere may be loading them.
 */
function sweep(dir: string): void {
  let names: string[];
  try {
    names = readdirSync(dirname(dir));
  } catch {
    return;
  }
  for (const name of names) {
    const pid = /\.(\d+)$/.exec(name)?.[1];
    if (pid === undefined || alive(Number(pid))) continue;
    try {
      rmSync(join(dirname(dir), name), { recursive: true, force: true });
    } catch {
      // Left for the next install's sweep.
    }
  }
}

/**
 * Installs the engines' packages into `engines.dir` with `npm ci` from the lockfile in
 * `engines.source`, the first time, in a directory of its own renamed into place, so a failed
 * install or another process installing at once leaves no half-installed one. Returns the module
 * that imports them from there.
 */
function install(engines: EnginePackages, attempt: number): Promise<string> {
  if (installing?.attempt !== attempt) installing = { attempt, entry: installNow(engines) };
  return installing.entry;
}

async function installNow(engines: EnginePackages): Promise<string> {
  const entry = join(engines.dir, "engines.mjs");
  if (existsSync(entry)) return entry;
  // Hugging Face's switch for working from the cache alone, which the engines' packages are in too.
  if (process.env.HF_HUB_OFFLINE === "1") throw new Error(`the speech engines aren't installed in ${engines.dir}, and HF_HUB_OFFLINE=1 keeps them from installing`);
  send({ type: "installing" });
  sweep(engines.dir);
  const next = `${engines.dir}.${process.pid}`;
  rmSync(next, { recursive: true, force: true });
  mkdirSync(next, { recursive: true });
  for (const file of ["package.json", "package-lock.json"]) copyFileSync(join(engines.source, file), join(next, file));
  try {
    await npmInstall(next);
    writeFileSync(join(next, "engines.mjs"), "export const load = (name) => import(name);\n");
    try {
      renameSync(next, engines.dir);
    } catch (e) {
      if (!existsSync(entry)) throw e;
    }
  } finally {
    rmSync(next, { recursive: true, force: true });
    send({ type: "installed" });
  }
  return entry;
}

// How many of npm's last lines of output a failed install's error carries.
const NPM_LINES = 5;

function npmInstall(dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const windows = process.platform === "win32";
    const child = spawn(windows ? "npm.cmd" : "npm", ["ci", "--no-audit", "--no-fund", "--omit=dev"], {
      cwd: dir,
      shell: windows,
      stdio: ["ignore", "pipe", "pipe"],
      // Its CUDA binaries are a download that fails where GitHub's releases can't be reached, and the engines run on the CPU.
      env: { ...process.env, ONNXRUNTIME_NODE_INSTALL_CUDA: "skip" },
    });
    npm = { child, dir };
    let tail = "";
    // stdout carries MCP in the runner, so npm's output goes to stderr.
    for (const stream of [child.stdout!, child.stderr!]) {
      stream.on("data", (d: Buffer) => {
        process.stderr.write(d);
        tail = (tail + d.toString()).split("\n").slice(-NPM_LINES - 1).join("\n");
      });
    }
    const failed = (why: string) => {
      const last = tail.trim();
      return new Error(`can't install the speech engines: ${why}${last ? `:\n${last}` : ""}`);
    };
    child.on("error", (e) => {
      npm = undefined;
      reject(failed(`npm didn't start (${message(e)})`));
    });
    child.on("close", (code, signal) => {
      npm = undefined;
      if (code === 0) resolve();
      else reject(failed(`npm ci exited with ${code ?? signal}`));
    });
  });
}

/** Imports an engine's package from where `install` put it, saying how to fix it when it's broken. */
async function load<T>(entry: string, name: string): Promise<T> {
  try {
    const { load: from } = (await import(pathToFileURL(entry).href)) as { load(name: string): Promise<T> };
    return await from(name);
  } catch (e) {
    throw new Error(`can't load ${name} from the speech engines installed in ${join(entry, "..")} (${message(e).split("\n")[0]}); delete that directory to install them again`);
  }
}

async function handle(m: EngineRequest): Promise<void> {
  if (m.type === "load") {
    // A file only reports "download" when it isn't in the cache yet.
    const fetching = new Set<string>();
    const progress = (p: { status: string; file?: string; loaded?: number; total?: number }) => {
      if (p.status === "download" && p.file) fetching.add(p.file);
      if (p.status === "progress" && p.file) send({ type: "progress", what: m.what, file: p.file, downloading: fetching.has(p.file), loaded: p.loaded ?? 0, total: p.total ?? 0 });
    };
    try {
      const entry = await install(m.engines, m.attempt);
      const transformers = await load<typeof import("@huggingface/transformers")>(entry, "@huggingface/transformers");
      transformers.env.cacheDir = m.cacheDir;
      // Hugging Face's own switch for working from the cache alone.
      if (process.env.HF_HUB_OFFLINE === "1") transformers.env.allowRemoteModels = false;
      const options = { dtype: m.dtype as "q8", device: "cpu" as const, session_options: { intraOpNumThreads: m.threads }, progress_callback: progress };
      if (m.what === "listen") {
        asr = (await transformers.pipeline("automatic-speech-recognition", m.model, options)) as unknown as Transcriber;
      } else {
        const kokoro = await load<typeof import("kokoro-js")>(entry, "kokoro-js");
        splitter = kokoro.TextSplitterStream as unknown as typeof splitter;
        // KokoroTTS.from_pretrained drops session options, so its model is built here.
        const model = await transformers.StyleTextToSpeech2Model.from_pretrained(m.model, options);
        const tokenizer = await transformers.AutoTokenizer.from_pretrained(m.model, { progress_callback: progress });
        tts = new kokoro.KokoroTTS(model, tokenizer) as unknown as Speaker;
      }
      send({ type: "ready", what: m.what });
    } catch (e) {
      send({ type: "failed", what: m.what, error: message(e) });
    }
    return;
  }
  try {
    if (m.type === "transcribe") {
      const r = await asr!(m.samples);
      send({ type: "done", id: m.id, text: (Array.isArray(r) ? r.map((x) => x.text).join(" ") : r.text).trim() });
      return;
    }
    // Kokoro truncates a text of more than about 510 phonemes, so it's spoken a sentence at a
    // time. A splitter given a plain string is never closed and waits for more, so it's made here.
    const sentences = new splitter!();
    sentences.push(m.text);
    sentences.close();
    const parts: Float32Array[] = [];
    let sampleRate = 24_000;
    for await (const chunk of tts!.stream(sentences, { voice: m.voice })) {
      parts.push(chunk.audio.audio);
      sampleRate = chunk.audio.sampling_rate;
    }
    const samples = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      samples.set(p, at);
      at += p.length;
    }
    send({ type: "done", id: m.id, samples, sampleRate });
  } catch (e) {
    send({ type: "error", id: m.id, error: message(e) });
  }
}

process.on("message", (m: EngineRequest) => {
  queue = queue.then(() => handle(m));
});
