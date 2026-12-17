import { AsyncLocalStorage } from "node:async_hooks";

/** The room whose code is running, which its output is tagged with. */
export interface RoomOutput {
  room: string;
  type: string;
  /** Room code's `Math.random`, once `routeRandom` has run; the platform's own when left out. */
  random?: () => number;
}

export const roomOutput = new AsyncLocalStorage<RoomOutput>();

let routed = false;

/**
 * Makes `Math.random` take its numbers from the running room's `random`, where it has one, for
 * the rest of the process. Room code in one process with other code, as in tests, can then be
 * seeded without seeding the rest.
 */
export function routeRandom(): void {
  if (routed) return;
  routed = true;
  const own = Math.random;
  Math.random = () => (roomOutput.getStore()?.random ?? own)();
}

/** Runs `fn` outside any room's context, as code that isn't the room's, such as a test's client, must. */
export function outsideRoom<T>(fn: () => T): T {
  return roomOutput.exit(fn);
}

/** The room's ID, type and hook names the watchdog can report, in UTF-8 bytes each. */
export const RUNNING_BYTES = 128;

/**
 * Which room, its type and which hook the main thread is running, for the watchdog's thread to
 * read while the main thread is blocked: three lengths, then each name's UTF-8 bytes in a slot of
 * RUNNING_BYTES, empty for none.
 */
export const running = new SharedArrayBuffer(4 * 3 + RUNNING_BYTES * 3);
const lengths = new Int32Array(running, 0, 3);
const slots = [0, 1, 2].map((i) => new Uint8Array(running, 12 + i * RUNNING_BYTES, RUNNING_BYTES));
const marks: (string | undefined)[] = [undefined, undefined, undefined];
const encoder = new TextEncoder();

/** Runs `fn` as code of the room `output`, for the watchdog to name if it blocks. */
export function runningRoom<T>(output: RoomOutput, fn: () => T): T {
  const [room, type, hook] = marks;
  setMark(0, output.room);
  setMark(1, output.type);
  setMark(2, undefined);
  try {
    return fn();
  } finally {
    setMark(0, room);
    setMark(1, type);
    setMark(2, hook);
  }
}

/** Runs `fn` as the hook `name` of the room running, for the watchdog to name if it blocks. */
export function runningHook<T>(name: string, fn: () => T): T {
  const hook = marks[2];
  setMark(2, name);
  try {
    return fn();
  } finally {
    setMark(2, hook);
  }
}

function setMark(slot: number, name: string | undefined): void {
  if (marks[slot] === name) return;
  marks[slot] = name;
  lengths[slot] = name === undefined ? 0 : encoder.encodeInto(name, slots[slot]!).written;
}

/** The longest line of room code's output a tag carries when cut, in UTF-16 code units; the host daemon keeps 4096 bytes. */
const MAX_TEXT = 4096;

/** The level a console method logs at, in its tag; a direct write to a stream has none. */
const LEVELS = { debug: "debug", trace: "debug", info: "info", log: "info", dir: "info", table: "info", warn: "warn", error: "error" } as const;

type Level = (typeof LEVELS)[keyof typeof LEVELS];

/** The level of the console method running, whose writes are tagged with it. */
let level: Level | undefined;

type Write = (chunk: string | Uint8Array, encoding?: BufferEncoding | ((e?: Error | null) => void), cb?: (e?: Error | null) => void) => boolean;

/**
 * Makes what room code writes to stdout and stderr, through console or directly, one JSON line
 * per line of text, `{"room","type","console"}`, so the host daemon can tell whose it is, with
 * `level` for what a console method wrote. Writes outside any room's context pass through
 * unchanged. The room host binary calls it once, with `cut` under a host daemon, whose lines are
 * bounded, so each line's text is cut to 4096.
 */
export function tagOutput(cut: boolean): void {
  const max = cut ? MAX_TEXT : Infinity;
  const methods = console as unknown as Record<keyof typeof LEVELS, (...args: unknown[]) => void>;
  for (const [name, at] of Object.entries(LEVELS) as [keyof typeof LEVELS, Level][]) {
    const method = methods[name].bind(console);
    methods[name] = (...args: unknown[]) => {
      // Console methods write synchronously, so the stream's write below sees the level.
      const outer = level;
      level = at;
      try {
        method(...args);
      } finally {
        level = outer;
      }
    };
  }
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream) as Write;
    const tagged: Write = (chunk, encoding, cb) => {
      const output = roomOutput.getStore();
      if (!output) return write(chunk, encoding, cb);
      if (typeof encoding === "function") {
        cb = encoding;
        encoding = undefined;
      }
      const s = decode(chunk, encoding);
      return write(s === "" ? s : tag(output, s, max, level), cb);
    };
    stream.write = tagged as typeof stream.write;
  }
}

function decode(chunk: string | Uint8Array, encoding: BufferEncoding | undefined): string {
  if (typeof chunk !== "string") return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("utf8");
  if (encoding === undefined || encoding === "utf8" || encoding === "utf-8") return chunk;
  return Buffer.from(chunk, encoding).toString("utf8");
}

/** The JSON lines for one write. A write that doesn't end in a newline still makes a line of its own. */
function tag(output: RoomOutput, s: string, max: number, level: Level | undefined): string {
  const lines = (s.endsWith("\n") ? s.slice(0, -1) : s).split("\n");
  let out = "";
  for (const line of lines) {
    // A cut can split a surrogate pair, and the host daemon's JSON parser refuses a lone surrogate.
    const text = (line.length > max ? line.slice(0, max) : line) as string & { toWellFormed(): string };
    out += JSON.stringify({ room: output.room, type: output.type, console: text.toWellFormed(), ...(level && { level }) }) + "\n";
  }
  return out;
}
