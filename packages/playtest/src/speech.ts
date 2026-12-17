import { type ChildProcess, fork, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { Engine, EnginePackages, EngineReply, EngineRequest } from "./speech-engines.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The sample rate pages send speakers' audio at, and that transcription takes. */
export const HEARING_RATE = 16_000;
const FRAME = HEARING_RATE / 50;

// Moonshine base at q8 transcribed short game sentences as accurately as Whisper base.en in a
// quarter of the time, and Kokoro at fp32 spoke them 3.6 times faster than at q8 on a CPU without
// fast int8 instructions.
const LISTEN_MODEL = { model: "onnx-community/moonshine-base-ONNX", dtype: "q8" };
const SPEAK_MODEL = { model: "onnx-community/Kokoro-82M-v1.0-ONNX", dtype: "fp32" };
export const DEFAULT_VOICE = "af_heart";
const THREADS = 4;
/** Utterances waiting for transcription beyond which new ones are dropped. */
const BACKLOG = 6;
/** How long a transcription or a line may take before it's stopped. */
const REQUEST_TIMEOUT = 30_000;
/** Failed loads in a row after which an engine isn't loaded again. */
const MAX_FAILURES = 3;

export interface SpeechConfig {
  /** A Kokoro voice. */
  voice?: string;
  /** A shell command that prints the transcript of the audio file {wav}. */
  listen?: string;
  /** A shell command that reads text on stdin and writes the audio file {wav}. */
  speak?: string;
}

/**
 * Where the built-in engines' models are kept: IRT_PLAYTEST_CACHE, or irt/playtest in the user's
 * cache directory, never the project.
 */
export function cacheDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.IRT_PLAYTEST_CACHE) return env.IRT_PLAYTEST_CACHE;
  const base = env.XDG_CACHE_HOME || (process.platform === "win32" ? env.LOCALAPPDATA : undefined) || join(homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache");
  return join(base!, "irt", "playtest");
}

// The packages the built-in engines run on, pinned with their dependencies by a lockfile, and
// installed into the cache on first use rather than with @irtio/playtest, since with ONNX Runtime
// they're most of its size.
const ENGINES_SOURCE = fileURLToPath(new URL("../engines/", import.meta.url));

/** Where in `cache` the built-in engines' packages are installed, a directory for each lockfile. */
export function enginePackages(cache: string): EnginePackages {
  const pkg = JSON.parse(readFileSync(join(ENGINES_SOURCE, "package.json"), "utf8")) as { dependencies: Record<string, string> };
  const lock = createHash("sha256").update(readFileSync(join(ENGINES_SOURCE, "package-lock.json"))).digest("hex").slice(0, 8);
  const name = Object.entries(pkg.dependencies)
    .map(([p, version]) => `${p.split("/").at(-1)}-${version}`)
    .join("+");
  return { dir: join(cache, "engines", `${name}-${lock}`), source: ENGINES_SOURCE };
}

/** A mono 16-bit PCM WAV file of `samples`, -1 to 1. */
export function encodeWav(samples: Float32Array, rate: number): Buffer {
  const b = Buffer.alloc(44 + samples.length * 2);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + samples.length * 2, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i]!)) * 32767), 44 + i * 2);
  return b;
}

/** A WAV file's samples, mixed to mono: 8, 16, 24 or 32-bit PCM, or 32-bit float. */
export function decodeWav(b: Buffer): { samples: Float32Array; rate: number } {
  if (b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WAVE") throw new Error("isn't a WAV file");
  let at = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number } | undefined;
  while (at + 8 <= b.length) {
    const id = b.toString("ascii", at, at + 4);
    const size = b.readUInt32LE(at + 4);
    const body = at + 8;
    if (id === "fmt ") {
      const tag = b.readUInt16LE(body);
      // WAVE_FORMAT_EXTENSIBLE names the real format at the start of its subformat.
      fmt = { format: tag === 0xfffe && size >= 26 ? b.readUInt16LE(body + 24) : tag, channels: b.readUInt16LE(body + 2), rate: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14) };
    }
    if (id === "data") {
      if (!fmt) throw new Error("has its data before its format");
      const float = fmt.format === 3;
      const bytes = fmt.bits / 8;
      const n = Math.floor(Math.min(size, b.length - body) / (bytes * fmt.channels));
      const samples = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        let sum = 0;
        for (let c = 0; c < fmt.channels; c++) {
          const o = body + (i * fmt.channels + c) * bytes;
          sum += float ? b.readFloatLE(o) : fmt.bits === 8 ? (b[o]! - 128) / 128 : fmt.bits === 16 ? b.readInt16LE(o) / 32768 : fmt.bits === 24 ? b.readIntLE(o, 3) / 8388608 : b.readInt32LE(o) / 2147483648;
        }
        samples[i] = sum / fmt.channels;
      }
      return { samples, rate: fmt.rate };
    }
    at = body + size + (size % 2);
  }
  throw new Error("has no data");
}

function rms(samples: Float32Array, from = 0, to = samples.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += samples[i]! * samples[i]!;
  return to > from ? Math.sqrt(sum / (to - from)) : 0;
}

/**
 * Cuts one speaker's audio, at 16 kHz, into utterances: an utterance starts on a voiced 20 ms
 * frame, keeps the 300 ms before it, and ends after 700 ms of silence, at 15 s, or on flush. One
 * with less than 150 ms voiced, shorter than a short word, is dropped as noise.
 */
export class Segmenter {
  private frames: Float32Array[] = [];
  private partial = new Float32Array(0);
  private preroll: Float32Array[] = [];
  private voiced = 0;
  private silent = 0;
  /** Frames from the first voiced one to the last. */
  private span = 0;
  private speaking = false;

  constructor(
    private readonly onUtterance: (samples: Float32Array, voicing: Voicing) => void,
    private readonly opts = { threshold: 0.01, silenceMs: 700, maxMs: 15_000, minVoicedMs: 150, prerollMs: 300 },
  ) {}

  push(samples: Float32Array): void {
    const all = new Float32Array(this.partial.length + samples.length);
    all.set(this.partial);
    all.set(samples, this.partial.length);
    let at = 0;
    for (; at + FRAME <= all.length; at += FRAME) this.frame(all.slice(at, at + FRAME));
    this.partial = all.slice(at);
  }

  private frame(f: Float32Array): void {
    const loud = rms(f) > this.opts.threshold;
    if (!this.speaking) {
      if (!loud) {
        this.preroll.push(f);
        if (this.preroll.length > this.opts.prerollMs / 20) this.preroll.shift();
        return;
      }
      this.speaking = true;
      this.frames = [...this.preroll, f];
      this.preroll = [];
      this.voiced = 1;
      this.silent = 0;
      this.span = 1;
      return;
    }
    this.frames.push(f);
    if (loud) {
      this.voiced++;
      this.span += this.silent + 1;
      this.silent = 0;
    } else this.silent++;
    if (this.silent * 20 >= this.opts.silenceMs || this.frames.length * 20 >= this.opts.maxMs) this.flush();
  }

  /** Ends the utterance under way, as when the speaker's audio stops arriving. */
  flush(): void {
    if (!this.speaking) return;
    const [frames, voiced, span] = [this.frames, this.voiced, this.span];
    this.speaking = false;
    this.frames = [];
    this.voiced = this.silent = this.span = 0;
    if (voiced * 20 < this.opts.minVoicedMs) return;
    const samples = new Float32Array(frames.length * FRAME);
    frames.forEach((f, i) => samples.set(f, i * FRAME));
    this.onUtterance(samples, { voicedMs: voiced * 20, density: voiced / span });
  }
}

/** How much of an utterance was voiced: in all, and as a share of the frames from its first voiced one to its last. */
export interface Voicing {
  voicedMs: number;
  density: number;
}

// What a transcription model says for noise or silence.
const BLANK = /^[\s.,!?]*$|^[[(][^\])]*[\])][\s.]*$/;
const NOISE = new Set(["you", "thank you", "thanks for watching", "bye"]);

/**
 * A transcript worth reporting: not empty or a blank marker, and not a stock phrase from sound
 * like noise, which is scattered loud frames or a brief click rather than a voice's steady run.
 */
export function heard(text: string, voicing: Voicing): boolean {
  if (BLANK.test(text.trim())) return false;
  const noiseLike = voicing.voicedMs < 300 || voicing.density < 0.5;
  return !(noiseLike && NOISE.has(text.toLowerCase().replace(/[^a-z ]/g, "").trim()));
}

export type EngineStatus =
  | { state: "not loaded" }
  | { state: "installing" }
  | { state: "downloading"; progress: number }
  | { state: "loading" }
  | { state: "ready"; engine: string }
  | { state: "failed"; error: string; stopped?: boolean; gaveUp?: boolean };

/** Runs a shell engine's command, killing it and everything it started after `timeoutMs`. */
function run(command: string, wav: string, input: string | undefined, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const quoted = `'${wav.replaceAll("'", "'\\''")}'`;
    // In a process group of its own, so the timeout stops what the command started too.
    const child = spawn("sh", ["-c", command.replaceAll("{wav}", quoted)], { stdio: ["pipe", "pipe", "pipe"], detached: true });
    let out = "";
    let err = "";
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    // A command that exits without reading its input closes the pipe under the write.
    child.stdin.on("error", () => {});
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (late) reject(new Error(`${command} took longer than ${timeoutMs / 1000} s and was stopped`));
      else if (code === 0) resolve(out);
      else reject(new Error(`${command} exited with ${code}${err.trim() ? `: ${err.trim().split("\n").at(-1)}` : ""}`));
    });
    child.stdin.end(input ?? "");
  });
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };

/**
 * Transcription and synthesis: the built-in engines in a child process, loaded on start, or the
 * project's shell commands in their place. Requests run one at a time, in order.
 */
export class Speech {
  private engines: ChildProcess | undefined;
  private readonly statuses: Record<Engine, EngineStatus>;
  /** Failed loads in a row, by engine; a load that succeeds resets it. */
  private readonly failures: Record<Engine, number> = { listen: 0, speak: 0 };
  private starts = 0;
  /** Bytes of each model file loaded so far and in all, by engine, for one progress figure. */
  private readonly files: Record<Engine, Map<string, { loaded: number; total: number }>> = { listen: new Map(), speak: new Map() };
  private readonly pending = new Map<number, Pending>();
  private next = 1;
  private transcribing = 0;
  private shellQueue: Promise<unknown> = Promise.resolve();
  private dir: string | undefined;
  private readonly cache: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly config: SpeechConfig,
    opts: {
      /** Where the built-in engines keep their models; cacheDir() by default. */
      cache?: string;
      /** How long one request may take before it's stopped; 30 s by default. */
      timeoutMs?: number;
    } = {},
  ) {
    this.cache = opts.cache ?? cacheDir();
    this.timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT;
    this.statuses = { listen: this.idle("listen"), speak: this.idle("speak") };
  }

  private idle(what: Engine): EngineStatus {
    const command = this.config[what];
    return command ? { state: "ready", engine: `shell: ${command}` } : { state: "not loaded" };
  }

  status(): Record<Engine, EngineStatus> {
    return { listen: { ...this.statuses.listen }, speak: { ...this.statuses.speak } };
  }

  /**
   * Starts loading the built-in engines a shell command doesn't replace, downloading their models
   * the first time. One that failed, or whose process stopped, loads again, up to MAX_FAILURES
   * times in a row.
   */
  start(): void {
    const attempt = ++this.starts;
    for (const what of ["listen", "speak"] as const) {
      const s = this.statuses[what];
      if (s.state === "failed" && this.failures[what] >= MAX_FAILURES) {
        if (!s.gaveUp) this.statuses[what] = { ...s, gaveUp: true };
        continue;
      }
      if (s.state !== "not loaded" && s.state !== "failed") continue;
      this.statuses[what] = { state: "loading" };
      this.files[what].clear();
      const m = what === "listen" ? LISTEN_MODEL : SPEAK_MODEL;
      this.send({ type: "load", what, model: m.model, dtype: m.dtype, cacheDir: this.cache, engines: enginePackages(this.cache), attempt, threads: THREADS });
    }
  }

  private send(m: EngineRequest): void {
    const child = this.process();
    // A process that has just exited refuses the message; its exit handler fails what's pending.
    child.send(m, (e) => e && child.kill());
  }

  private process(): ChildProcess {
    if (this.engines) return this.engines;
    const here = fileURLToPath(import.meta.url);
    const child = fork(join(dirname(here), here.endsWith(".ts") ? "speech-engines.ts" : "speech-engines.js"), {
      execArgv: [],
      serialization: "advanced",
      // stdout carries MCP, so what the engines print goes to stderr.
      stdio: ["ignore", "pipe", "inherit", "ipc"],
    });
    child.stdout!.pipe(process.stderr);
    child.on("message", (m: EngineReply) => this.reply(m));
    child.on("error", () => child.kill());
    child.on("exit", (code, signal) => this.exited(child, `the speech engines' process exited with ${code ?? signal}`));
    // The MCP server's stdin keeps the runner alive; the engines alone mustn't.
    child.unref();
    child.channel?.unref();
    this.engines = child;
    return child;
  }

  private reply(m: EngineReply): void {
    if (m.type === "installing" || m.type === "installed") {
      const [from, to] = m.type === "installing" ? (["loading", "installing"] as const) : (["installing", "loading"] as const);
      for (const what of ["listen", "speak"] as const) if (this.statuses[what].state === from) this.statuses[what] = { state: to };
    } else if (m.type === "progress") {
      const files = this.files[m.what];
      files.set(m.file, { loaded: m.loaded, total: m.total });
      if (!m.downloading) return;
      let [loaded, total] = [0, 0];
      for (const f of files.values()) {
        loaded += f.loaded;
        total += f.total;
      }
      this.statuses[m.what] = { state: "downloading", progress: total ? Math.round((loaded / total) * 100) : 0 };
    } else if (m.type === "ready") {
      this.failures[m.what] = 0;
      this.statuses[m.what] = { state: "ready", engine: (m.what === "listen" ? LISTEN_MODEL : SPEAK_MODEL).model };
    } else if (m.type === "failed") {
      this.failures[m.what]++;
      this.statuses[m.what] = { state: "failed", error: m.error };
    } else {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (!p) return;
      clearTimeout(p.timer);
      if (m.type === "error") p.reject(new Error(m.error));
      else p.resolve(m);
    }
  }

  /** Fails what was waiting on a process that's gone, and marks its engines as stopped. */
  private exited(child: ChildProcess, error: string): void {
    if (this.engines === child) this.engines = undefined;
    for (const what of ["listen", "speak"] as const) {
      const s = this.statuses[what];
      if (this.config[what] || s.state === "not loaded" || (s.state === "failed" && !s.stopped)) continue;
      this.failures[what]++;
      this.statuses[what] = { state: "failed", error, stopped: true };
    }
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(error));
    }
    this.pending.clear();
  }

  private ask<T>(message: { type: "transcribe"; samples: Float32Array } | { type: "speak"; text: string; voice: string }): Promise<T> {
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      // A request that never comes back has stuck the engines' process, which is restarted.
      const timer = setTimeout(() => this.engines?.kill(), this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ ...message, id } as EngineRequest);
    });
  }

  /** Runs a shell engine after those before it, so lines and transcripts keep their order. */
  private shell(command: string, path: string, input: string | undefined): Promise<string> {
    const r = this.shellQueue.then(() => run(command, path, input, this.timeoutMs));
    this.shellQueue = r.catch(() => {});
    return r;
  }

  private wav(samples: Float32Array, rate: number): string {
    this.dir ??= mkdtempSync(join(tmpdir(), "irt-playtest-speech-"));
    const path = join(this.dir, `${this.next++}.wav`);
    if (samples.length) writeFileSync(path, encodeWav(samples, rate));
    return path;
  }

  /** Why an engine can't be used now, or undefined when it can. */
  unready(what: Engine): string | undefined {
    const s = this.statuses[what];
    const name = what === "listen" ? "speech recognition" : "speech synthesis";
    if (s.state === "ready") return undefined;
    if (s.state === "installing") return `${name} is installing its engine, about 400 MB the first time`;
    if (s.state === "downloading") return `${name} is downloading its model (${s.progress}%)`;
    if (s.state === "failed") {
      const why = s.stopped ? `${name} stopped: ${s.error}` : `${name} failed to load: ${s.error}`;
      return s.gaveUp ? `${why}; gave up after ${MAX_FAILURES} tries, until the MCP server restarts` : `${why}; it loads again on next use`;
    }
    return `${name} is still loading`;
  }

  /** The transcript of 16 kHz audio. Rejects when the engine isn't ready, the backlog is full or it takes too long. */
  async transcribe(samples: Float32Array): Promise<string> {
    const why = this.unready("listen");
    if (why) throw new Error(why);
    if (this.transcribing >= BACKLOG) throw new Error(`${BACKLOG} utterances are already waiting to be transcribed`);
    this.transcribing++;
    try {
      if (this.config.listen) {
        const path = this.wav(samples, HEARING_RATE);
        try {
          return (await this.shell(this.config.listen, path, undefined)).trim();
        } finally {
          rmSync(path, { force: true });
        }
      }
      return (await this.ask<{ text: string }>({ type: "transcribe", samples })).text;
    } finally {
      this.transcribing--;
    }
  }

  /** Speech for `text`. Rejects when the engine isn't ready, fails or takes too long. */
  async synthesise(text: string): Promise<{ samples: Float32Array; rate: number }> {
    const why = this.unready("speak");
    if (why) throw new Error(why);
    if (this.config.speak) {
      const path = this.wav(new Float32Array(0), HEARING_RATE);
      try {
        await this.shell(this.config.speak, path, text);
        return decodeWav(readFileSync(path));
      } finally {
        rmSync(path, { force: true });
      }
    }
    const r = await this.ask<{ samples: Float32Array; sampleRate: number }>({ type: "speak", text, voice: this.config.voice ?? DEFAULT_VOICE });
    return { samples: r.samples, rate: r.sampleRate };
  }

  /** Stops the built-in engines, failing what's pending; the next start loads them again. */
  stop(): void {
    const child = this.engines;
    this.engines = undefined;
    if (child) {
      child.kill();
      this.exited(child, "the speech engines were stopped");
    }
    for (const what of ["listen", "speak"] as const) {
      this.statuses[what] = this.idle(what);
      this.failures[what] = 0;
    }
  }

  async close(): Promise<void> {
    this.stop();
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
  }
}
