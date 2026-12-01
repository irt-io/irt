import { AsyncLocalStorage } from "node:async_hooks";

/** The room whose code is running, which its output is tagged with. */
export interface RoomOutput {
  room: string;
  type: string;
}

export const roomOutput = new AsyncLocalStorage<RoomOutput>();

/** The longest line of room code's output a tag carries when cut, in UTF-16 code units; the host daemon keeps 4096 bytes. */
const MAX_TEXT = 4096;

type Write = (chunk: string | Uint8Array, encoding?: BufferEncoding | ((e?: Error | null) => void), cb?: (e?: Error | null) => void) => boolean;

/**
 * Makes what room code writes to stdout and stderr, through console or directly, one JSON line
 * per line of text, `{"room","type","console"}`, so the host daemon can tell whose it is.
 * Writes outside any room's context pass through unchanged. The room host binary calls it once,
 * with `cut` under a host daemon, whose lines are bounded, so each line's text is cut to 4096.
 */
export function tagOutput(cut: boolean): void {
  const max = cut ? MAX_TEXT : Infinity;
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
      return write(s === "" ? s : tag(output, s, max), cb);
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
function tag(output: RoomOutput, s: string, max: number): string {
  const lines = (s.endsWith("\n") ? s.slice(0, -1) : s).split("\n");
  let out = "";
  for (const line of lines) {
    // A cut can split a surrogate pair, and the host daemon's JSON parser refuses a lone surrogate.
    const text = (line.length > max ? line.slice(0, max) : line) as string & { toWellFormed(): string };
    out += JSON.stringify({ room: output.room, type: output.type, console: text.toWellFormed() }) + "\n";
  }
  return out;
}
