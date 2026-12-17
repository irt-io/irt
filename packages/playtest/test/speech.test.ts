import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { decodeWav, encodeWav, enginePackages, heard, Segmenter, Speech } from "../src/speech.js";
import { shellSpeech, until } from "./project.js";

const shell = shellSpeech;

/** 16 kHz audio: a 440 Hz tone of amplitude `level` for `ms`. */
function tone(ms: number, level = 0.3): Float32Array {
  return Float32Array.from({ length: (16_000 * ms) / 1000 }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / 16_000) * level);
}

function silence(ms: number): Float32Array {
  return new Float32Array((16_000 * ms) / 1000);
}

function cuts(...parts: Float32Array[]): { seconds: number; voicedMs: number; density: number }[] {
  const out: { seconds: number; voicedMs: number; density: number }[] = [];
  const s = new Segmenter((samples, v) => out.push({ seconds: Math.round((samples.length / 16_000) * 100) / 100, voicedMs: v.voicedMs, density: Math.round(v.density * 100) / 100 }));
  // In odd sizes, as the page's batches arrive.
  for (const p of parts) for (let i = 0; i < p.length; i += 777) s.push(p.subarray(i, i + 777));
  s.flush();
  return out;
}

function cut(...parts: Float32Array[]): { seconds: number; voicedMs: number }[] {
  return cuts(...parts).map(({ seconds, voicedMs }) => ({ seconds, voicedMs }));
}

/** A short spoken word, as bursts of voice with the gaps of its consonants. */
function word(...bursts: number[]): Float32Array[] {
  return bursts.flatMap((ms, i) => (i % 2 === 0 ? [tone(ms)] : [silence(ms)]));
}

describe("cutting a speaker's audio into utterances", () => {
  it("ends an utterance after 700 ms of silence, keeping 300 ms before it", () => {
    const u = cut(silence(1000), tone(1000), silence(800), tone(500), silence(200));
    expect(u).toEqual([
      { seconds: 2, voicedMs: 1000 },
      // Only 100 ms of silence came between the first's end and the second's start.
      { seconds: 0.8, voicedMs: 500 },
    ]);
  });

  it("keeps a pause shorter than 700 ms inside one utterance", () => {
    expect(cut(tone(600), silence(500), tone(600), silence(700))).toEqual([{ seconds: 2.4, voicedMs: 1200 }]);
  });

  it("drops a sound with less than 150 ms voiced, and ignores what's too quiet", () => {
    expect(cut(tone(100), silence(800), tone(2000, 0.005), silence(800))).toEqual([]);
  });

  it("keeps short words: go, no, stop, yes", () => {
    const words = { go: word(180), no: word(200), stop: word(60, 40, 160, 40, 20), yes: word(160, 20, 80) };
    for (const [name, bursts] of Object.entries(words)) {
      const u = cuts(silence(400), ...bursts, silence(800));
      expect(u, name).toHaveLength(1);
      expect(u[0]!.density, name).toBeGreaterThan(0.5);
    }
  });

  it("cuts an utterance at 15 s", () => {
    const u = cut(tone(16_000), silence(800));
    expect(u.map((x) => x.seconds)).toEqual([15, 1.7]);
  });
});

it("drops blank transcripts, and stock phrases only from sound like noise", () => {
  const voice = { voicedMs: 600, density: 0.9 };
  expect(heard("", voice)).toBe(false);
  expect(heard(" [BLANK_AUDIO]", voice)).toBe(false);
  expect(heard("(wind blowing)", voice)).toBe(false);
  // A person saying it briefly, against clicks and scattered noise.
  expect(heard("Thank you.", voice)).toBe(true);
  expect(heard("Thank you.", { voicedMs: 200, density: 1 })).toBe(false);
  expect(heard("Thank you.", { voicedMs: 600, density: 0.3 })).toBe(false);
  expect(heard("Come over here.", { voicedMs: 200, density: 0.3 })).toBe(true);
});

it("writes and reads WAV files", () => {
  const samples = tone(100);
  const back = decodeWav(encodeWav(samples, 16_000));
  expect(back.rate).toBe(16_000);
  expect(back.samples).toHaveLength(samples.length);
  expect(Math.max(...back.samples.map((v, i) => Math.abs(v - samples[i]!)))).toBeLessThan(1e-4);
});

it("runs the project's shell commands in place of the built-in engines", async () => {
  const speech = new Speech(shell, { cache: "/nonexistent" });
  try {
    expect(speech.status()).toEqual({ listen: { state: "ready", engine: `shell: ${shell.listen}` }, speak: { state: "ready", engine: `shell: ${shell.speak}` } });
    expect(await speech.transcribe(tone(1500))).toBe("rate 16000 seconds 1.50 rms 0.212");
    const spoken = await speech.synthesise("hello");
    expect(spoken.rate).toBe(24_000);
    expect(spoken.samples.length).toBe(24_000 * 0.06 * 5);
    const failing = new Speech({ listen: "exit 3" }, { cache: "/nonexistent" });
    await expect(failing.transcribe(tone(100))).rejects.toThrow("exit 3 exited with 3");
    await failing.close();
  } finally {
    await speech.close();
  }
});

it("says an engine isn't ready before it has loaded", async () => {
  const speech = new Speech({}, { cache: "/nonexistent" });
  await expect(speech.transcribe(tone(100))).rejects.toThrow("speech recognition is still loading");
  await expect(speech.synthesise("hi")).rejects.toThrow("speech synthesis is still loading");
});

describe("the built-in engines' packages", () => {
  it("aren't installed with @irtio/playtest, and load from the cache directory they're installed into on first use", async () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as Record<string, Record<string, string> | undefined>;
    for (const deps of [pkg.dependencies, pkg.optionalDependencies]) expect(Object.keys(deps ?? {})).not.toContain("kokoro-js");
    expect(pkg.files).toContain("engines");
    // The types come from the same versions the lockfile installs.
    const engines = JSON.parse(readFileSync(new URL("../engines/package.json", import.meta.url), "utf8")) as { dependencies: Record<string, string> };
    for (const [name, version] of Object.entries(engines.dependencies)) expect(pkg.devDependencies?.[name], name).toBe(version);

    const cache = mkdtempSync(join(tmpdir(), "irt-playtest-engines-"));
    const { dir } = enginePackages(cache);
    mkdirSync(dir, { recursive: true });
    // Stand-ins for transformers.js and kokoro-js, as installed.
    writeFileSync(
      join(dir, "engines.mjs"),
      `const transformers = {
  env: {},
  pipeline: async () => async () => ({ text: " heard from the cache " }),
  StyleTextToSpeech2Model: { from_pretrained: async () => ({}) },
  AutoTokenizer: { from_pretrained: async () => ({}) },
};
const kokoro = {
  TextSplitterStream: class { push() {} close() {} },
  KokoroTTS: class { async *stream() { yield { audio: { audio: new Float32Array(240), sampling_rate: 24000 } }; } },
};
export const load = async (name) => (name === "kokoro-js" ? kokoro : transformers);
`,
    );
    const speech = new Speech({}, { cache });
    try {
      speech.start();
      await until(() => speech.status().listen.state === "ready" && speech.status().speak.state === "ready", 30_000);
      expect(await speech.transcribe(tone(500))).toBe("heard from the cache");
      expect((await speech.synthesise("hi")).samples).toHaveLength(240);
    } finally {
      await speech.close();
      rmSync(cache, { recursive: true, force: true });
    }
  });
});

// npm as the engines' install runs it: logs how it was run, then installs stand-ins for the packages,
// fails, or hangs, as FAKE_NPM says.
const FAKE_NPM = `#!/bin/sh
echo "$$ $* CUDA=$ONNXRUNTIME_NODE_INSTALL_CUDA $(ls package-lock.json)" >> "$FAKE_NPM_LOG"
if [ "$FAKE_NPM" = fail ]; then echo "npm error code E404" >&2; echo "npm error 404 Not Found - GET https://registry.npmjs.org/kokoro-js" >&2; exit 1; fi
if [ "$FAKE_NPM" = hang ]; then exec sleep 60; fi
mkdir -p node_modules/@huggingface/transformers node_modules/kokoro-js
echo '{"name":"@huggingface/transformers","type":"module","main":"index.js"}' > node_modules/@huggingface/transformers/package.json
cat > node_modules/@huggingface/transformers/index.js <<'J'
export const env = {};
export const pipeline = async () => async () => ({ text: " installed by npm " });
export const StyleTextToSpeech2Model = { from_pretrained: async () => ({}) };
export const AutoTokenizer = { from_pretrained: async () => ({}) };
J
echo '{"name":"kokoro-js","type":"module","main":"index.js"}' > node_modules/kokoro-js/package.json
cat > node_modules/kokoro-js/index.js <<'J'
export class TextSplitterStream { push() {} close() {} }
export class KokoroTTS { async *stream() { yield { audio: { audio: new Float32Array(240), sampling_rate: 24000 } }; } }
J
`;

describe.skipIf(process.platform === "win32")("installing the built-in engines' packages", () => {
  /** A cache directory, and a Speech whose engines run `FAKE_NPM` as npm in `mode`; returns npm's log. */
  const withNpm = async (mode: string, test: (speech: Speech, cache: string, log: () => string[]) => Promise<void>) => {
    const root = mkdtempSync(join(tmpdir(), "irt-playtest-npm-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "npm"), FAKE_NPM, { mode: 0o755 });
    const cache = join(root, "cache");
    const env = { PATH: process.env.PATH, FAKE_NPM: process.env.FAKE_NPM, FAKE_NPM_LOG: process.env.FAKE_NPM_LOG };
    Object.assign(process.env, { PATH: `${bin}:${process.env.PATH}`, FAKE_NPM: mode, FAKE_NPM_LOG: join(root, "npm.log") });
    const speech = new Speech({}, { cache });
    try {
      await test(speech, cache, () => (existsSync(join(root, "npm.log")) ? readFileSync(join(root, "npm.log"), "utf8").trim().split("\n") : []));
    } finally {
      for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
      await speech.close();
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("runs npm ci once from the lockfile, without CUDA, and sweeps installs whose process is gone", async () => {
    await withNpm("ok", async (speech, cache, log) => {
      const { dir } = enginePackages(cache);
      const old = join(cache, "engines", "transformers-3.0.0+kokoro-js-1.0.0-00000000");
      const abandoned = `${dir}.999999999`;
      const running = `${dir}.${process.pid}`;
      for (const d of [old, abandoned, running]) mkdirSync(d, { recursive: true });
      speech.start();
      expect(speech.status().listen.state).toBe("loading");
      await until(() => speech.status().listen.state === "ready" && speech.status().speak.state === "ready", 30_000);
      expect(log()).toEqual([expect.stringMatching(/^\d+ ci --no-audit --no-fund --omit=dev CUDA=skip package-lock\.json$/)]);
      expect(await speech.transcribe(tone(500))).toBe("installed by npm");
      // Another process's install stays, as does a set of engines an older version may be loading.
      expect(readdirSync(join(cache, "engines")).sort()).toEqual([basename(dir), basename(running), basename(old)].sort());
    });
  });

  it("fails both engines on one failed install, with npm's last lines, and tries again on the next start", async () => {
    await withNpm("fail", async (speech, _cache, log) => {
      speech.start();
      await until(() => speech.status().listen.state === "failed" && speech.status().speak.state === "failed", 30_000);
      expect(log()).toHaveLength(1);
      expect(speech.unready("listen")).toContain("can't install the speech engines: npm ci exited with 1:\nnpm error code E404\nnpm error 404 Not Found");
      speech.start();
      await until(() => speech.status().listen.state === "failed" && speech.status().speak.state === "failed" && log().length === 2, 30_000);
    });
  });

  it("stops npm and removes its directory when the speech engines stop during the install", async () => {
    await withNpm("hang", async (speech, cache, log) => {
      speech.start();
      await until(() => log().length === 1 && speech.status().listen.state === "installing", 30_000);
      const pid = Number(log()[0]!.split(" ")[0]);
      speech.stop();
      await until(() => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      }, 10_000);
      await until(() => readdirSync(join(cache, "engines")).length === 0, 10_000);
    });
  });
});

describe("the built-in engines, without models", () => {
  // Offline, the engines fail to load at once instead of downloading.
  const offline = () => {
    const before = process.env.HF_HUB_OFFLINE;
    process.env.HF_HUB_OFFLINE = "1";
    return () => (before === undefined ? delete process.env.HF_HUB_OFFLINE : (process.env.HF_HUB_OFFLINE = before));
  };

  it("reports a failed load, loads again on the next start, and gives up after 3 tries", async () => {
    const restore = offline();
    const dir = mkdtempSync(join(tmpdir(), "irt-playtest-nomodels-"));
    const speech = new Speech({}, { cache: dir });
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        speech.start();
        expect(speech.status().listen.state).toBe("loading");
        await until(() => speech.status().listen.state === "failed", 30_000);
        expect(speech.unready("listen")).toMatch(/^speech recognition failed to load: /);
      }
      speech.start();
      expect(speech.status().listen).toMatchObject({ state: "failed" });
      expect(speech.unready("listen")).toMatch(/gave up after 3 tries/);
    } finally {
      restore();
      await speech.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says when the engines' process stopped, and starts it again on the next start", async () => {
    const restore = offline();
    const dir = mkdtempSync(join(tmpdir(), "irt-playtest-nomodels-"));
    const speech = new Speech({}, { cache: dir });
    try {
      speech.start();
      (speech as unknown as { engines: { kill(): void } }).engines.kill();
      await until(() => speech.status().listen.state === "failed");
      expect(speech.unready("listen")).toMatch(/^speech recognition stopped: the speech engines' process exited with SIGTERM/);
      speech.start();
      expect(speech.status().listen.state).toBe("loading");
    } finally {
      restore();
      await speech.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("kills a shell engine that runs too long, freeing its place for the next", async () => {
  const speech = new Speech({ listen: "sleep 30; echo late", speak: "sleep 30" }, { timeoutMs: 500 });
  try {
    const started = Date.now();
    const all = await Promise.allSettled(Array.from({ length: 8 }, () => speech.transcribe(tone(100))));
    // One at a time, each cut off at 0.5 s; the backlog of 6 refuses the rest at once.
    expect(all.map((r) => (r.status === "rejected" ? String(r.reason.message) : r.value))).toEqual([
      ...Array.from({ length: 6 }, () => "sleep 30; echo late took longer than 0.5 s and was stopped"),
      "6 utterances are already waiting to be transcribed",
      "6 utterances are already waiting to be transcribed",
    ]);
    expect(Date.now() - started).toBeLessThan(10_000);
    await expect(speech.synthesise("hi")).rejects.toThrow("sleep 30 took longer than 0.5 s and was stopped");
    // Its place is free again.
    await expect(speech.transcribe(tone(100))).rejects.toThrow("took longer than 0.5 s");
  } finally {
    await speech.close();
  }
}, 30_000);

// Downloads about 370 MB of models into IRT_PLAYTEST_MODELS, a directory, the first time, so only
// when asked.
it.runIf(process.env.IRT_PLAYTEST_MODELS)("hears what it says, with the built-in engines", async () => {
  const speech = new Speech({}, { cache: process.env.IRT_PLAYTEST_MODELS });
  try {
    speech.start();
    const deadline = Date.now() + 600_000;
    while (speech.unready("listen") || speech.unready("speak")) {
      const s = speech.status();
      if (s.listen.state === "failed" || s.speak.state === "failed" || Date.now() > deadline) throw new Error(JSON.stringify(s));
      await new Promise((r) => setTimeout(r, 500));
    }
    const said = await speech.synthesise("Goblin at the north door with a club.");
    const at16k = Float32Array.from({ length: Math.floor((said.samples.length * 16_000) / said.rate) }, (_, i) => said.samples[Math.floor((i * said.rate) / 16_000)]!);
    expect((await speech.transcribe(at16k)).toLowerCase()).toContain("goblin at the north door");
    // Past Kokoro's limit of about 510 phonemes, which it would otherwise cut off: 14 sentences
    // that take a second or more each.
    const long = Array.from({ length: 14 }, (_, i) => `Sentence number ${i + 1} is here, and the goblin walks to the north gate slowly.`).join(" ");
    const all = await speech.synthesise(long);
    expect(all.samples.length / all.rate).toBeGreaterThan(45);
    // A request the engines' process can't answer because it stopped fails, and the engine says so.
    const pending = speech.transcribe(at16k);
    (speech as unknown as { engines: { kill(): void } }).engines.kill();
    await expect(pending).rejects.toThrow("the speech engines' process exited with SIGTERM");
    expect(speech.unready("listen")).toMatch(/^speech recognition stopped: /);
  } finally {
    await speech.close();
  }
}, 660_000);
