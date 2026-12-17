import { connect } from "node:net";
import { getHeapStatistics } from "node:v8";
import { Worker } from "node:worker_threads";
import { decodeFrame, encodeFrame, FrameReader, isParentFrame } from "./frames.js";
import { RoomHost, type RoomTypes } from "./host.js";
import { RUNNING_BYTES, running } from "./output.js";

/**
 * Runs a room host on the room host socket at `path`, as the agent or host daemon starts it.
 * Resolves when the parent closes the socket; rejects on a socket or framing error.
 */
export function runRoomHost(types: RoomTypes, path: string, build: string, views?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    const reader = new FrameReader();
    const heap = () => {
      const h = getHeapStatistics();
      return { used: h.used_heap_size, limit: h.heap_size_limit };
    };
    const cpu = () => {
      const u = process.cpuUsage();
      return (u.user + u.system) / 1000;
    };
    const host = new RoomHost(types, (f) => socket.write(encodeFrame(f)), undefined, build, false, undefined, heap, undefined, cpu);
    host.views = views;
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const body of reader.push(chunk)) {
          const f = decodeFrame(body);
          if (!isParentFrame(f)) throw new Error(`the parent sent a ${f.type} frame`);
          host.handle(f);
        }
      } catch (e) {
        socket.destroy();
        reject(e);
      }
    });
    socket.on("error", reject);
    socket.on("close", () => {
      host.close();
      resolve();
    });
  });
}

// Runs in a worker thread, so it keeps counting while the main thread's event loop is blocked.
const WATCHDOG = `
const { workerData } = require("node:worker_threads");
const { writeSync } = require("node:fs");
const beat = new Int32Array(workerData.beat);
const lengths = new Int32Array(workerData.running, 0, 3);
const name = (i) => {
  const n = lengths[i];
  return n === 0 ? undefined : new TextDecoder().decode(new Uint8Array(workerData.running, 12 + i * workerData.slot, n).slice());
};
let last = Atomics.load(beat, 0);
let since = Date.now();
setInterval(() => {
  const v = Atomics.load(beat, 0);
  if (v !== last) {
    last = v;
    since = Date.now();
  } else if (Date.now() - since > workerData.timeout) {
    const [room, type, hook] = [0, 1, 2].map(name);
    writeSync(2, JSON.stringify({ level: "error", msg: "event loop blocked; exiting", blockedMs: Date.now() - since, room, type, hook }) + "\\n");
    process.kill(process.pid, "SIGKILL");
  }
}, 100);
`;

/**
 * Kills the process when its event loop is blocked for more than `timeout` milliseconds, naming
 * the room and hook that blocked it when room code did.
 */
export function startWatchdog(timeout = 5000): void {
  const beat = new Int32Array(new SharedArrayBuffer(4));
  setInterval(() => Atomics.add(beat, 0, 1), 100).unref();
  const worker = new Worker(WATCHDOG, { eval: true, workerData: { beat: beat.buffer, timeout, running, slot: RUNNING_BYTES } });
  worker.unref();
}
