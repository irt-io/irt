// The built-in speech engines, in a child process: ONNX Runtime's inference is synchronous
// native work that would otherwise stall the MCP server, Playwright's bindings and the page
// watchdog's pings, and a worker thread stopped while ONNX Runtime loads aborts the whole
// process. Messages are handled one at a time. Kept to syntax Node can run as it is.

export type Engine = "listen" | "speak";

export type EngineRequest =
  | { type: "load"; what: Engine; model: string; dtype: string; cacheDir: string; threads: number }
  | { type: "transcribe"; id: number; samples: Float32Array }
  | { type: "speak"; id: number; text: string; voice: string };

export type EngineReply =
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

function send(m: EngineReply): void {
  process.send!(m);
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Imports an engine's package, which is optional, saying how to fix it when it's missing or broken. */
async function load<T>(name: string, importer: () => Promise<T>): Promise<T> {
  try {
    return await importer();
  } catch (e) {
    throw new Error(
      `can't load ${name}, an optional dependency of @irtio/playtest (${message(e).split("\n")[0]}); reinstall @irtio/playtest, and on Linux x64 set ONNXRUNTIME_NODE_INSTALL_CUDA=skip first, or onnxruntime-node's install fails where it can't download its CUDA binaries`,
    );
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
      const transformers = await load("@huggingface/transformers", () => import("@huggingface/transformers"));
      transformers.env.cacheDir = m.cacheDir;
      // Hugging Face's own switch for working from the cache alone.
      if (process.env.HF_HUB_OFFLINE === "1") transformers.env.allowRemoteModels = false;
      const options = { dtype: m.dtype as "q8", device: "cpu" as const, session_options: { intraOpNumThreads: m.threads }, progress_callback: progress };
      if (m.what === "listen") {
        asr = (await transformers.pipeline("automatic-speech-recognition", m.model, options)) as unknown as Transcriber;
      } else {
        const kokoro = await load("kokoro-js", () => import("kokoro-js"));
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
process.on("disconnect", () => process.exit(0));
