import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BuildManifest, Calls, Kind, ProjectSettings } from "@irtio/protocol";
import type { RoomDefinition } from "@irtio/room";
import {
  ARRIVAL_VERSION,
  decodeFrame,
  encodeFrame,
  FrameReader,
  type HostFrame,
  isParentFrame,
  type ParentedHost,
  type ParentFrame,
  ROOM_HOST_VERSION,
  WIDE_HASH_VERSION,
} from "@irtio/room/host";
import { type NativeRoom, standIn, TestClock, TestHost } from "./index.js";

/** The oldest room host socket version a host daemon accepts, as crates/room-link has it. */
const MIN_ROOM_HOST_VERSION = 10;
/** How long the room host has to connect and say hello, as the host daemon allows. */
const START_TIMEOUT = 10_000;

/** Real time: a room host in another process doesn't follow a test clock, so `advance` waits. */
export class RealClock extends TestClock {
  override now(): number {
    return performance.now();
  }
  override wall(): number {
    return Date.now();
  }
  override setTimeout(fn: () => void, ms: number): unknown {
    return setTimeout(fn, ms);
  }
  override clearTimeout(timer: unknown): void {
    clearTimeout(timer as ReturnType<typeof setTimeout>);
  }
  override jump(): void {
    throw new Error("a room host in another process runs in real time, which can't jump");
  }
  override async advance(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
}

/**
 * A room host process on the room host socket, started as the host daemon starts one: it
 * listens, the child connects to IRT_ROOM_HOST_SOCKET, and they trade room-host-hello and
 * parent-hello. Frames for the child wait until then. With `manifest`, its build directory
 * holds it as irt-build.json.
 */
export class SocketHost implements ParentedHost {
  private readonly dir = mkdtempSync(join(tmpdir(), "irt-room-host-"));
  private readonly server: Server;
  private readonly child: ChildProcess;
  private socket: Socket | undefined;
  private waiting: ParentFrame[] = [];
  /** The socket version, from the room host's hello. */
  private spoken = ROOM_HOST_VERSION;
  private closed = false;

  constructor(program: string, project: string, build: string, out: (f: HostFrame) => void, manifest?: BuildManifest) {
    const path = join(this.dir, "rh.sock");
    const buildDir = join(this.dir, "build");
    mkdirSync(buildDir);
    if (manifest) writeFileSync(join(buildDir, "irt-build.json"), JSON.stringify(manifest));
    const timer = setTimeout(() => this.fail("the room host didn't connect and say hello in time"), START_TIMEOUT);
    this.server = createServer((socket) => {
      this.server.close();
      const reader = new FrameReader();
      socket.on("data", (chunk: Buffer) => {
        try {
          for (const body of reader.push(chunk)) {
            const f = decodeFrame(body);
            if (isParentFrame(f)) throw new Error(`the room host sent a ${f.type} frame`);
            if (this.socket) {
              out(f);
              continue;
            }
            if (f.type !== "room-host-hello") throw new Error(`the room host sent ${f.type} before room-host-hello`);
            if (f.version < MIN_ROOM_HOST_VERSION) throw new Error(`the room host speaks socket version ${f.version}`);
            if (f.build !== build) throw new Error(`the room host reports build ${f.build}, expected ${build}`);
            clearTimeout(timer);
            this.spoken = Math.min(f.version, ROOM_HOST_VERSION);
            socket.write(encodeFrame({ type: "parent-hello", version: this.spoken }));
            this.socket = socket;
            for (const w of this.waiting) socket.write(this.encode(w));
            this.waiting = [];
          }
        } catch (e) {
          this.fail((e as Error).message);
        }
      });
      socket.on("error", (e) => this.fail(`room host socket: ${e.message}`));
    });
    this.server.listen(path);
    this.child = spawn(program, [], {
      env: { PATH: process.env.PATH, IRT_ROOM_HOST_SOCKET: path, IRT_BUILD_DIR: buildDir, IRT_PROJECT: project, IRT_BUILD: build },
      stdio: ["ignore", "inherit", "inherit"],
    });
    this.child.on("exit", (code, signal) => {
      clearTimeout(timer);
      if (!this.closed) this.fail(`the room host exited with ${signal ?? code}`);
    });
  }

  handle(f: ParentFrame): void {
    if (this.closed) return;
    if (this.socket) this.socket.write(this.encode(f));
    else this.waiting.push(f);
  }

  /**
   * A frame as the socket's version lays it out: an `open` to version 10 in its own layout, and
   * without a handoff's arrival below 12.
   */
  private encode(f: ParentFrame): Uint8Array {
    if (f.type !== "open") return encodeFrame(f);
    const { handoff, ...open } = f;
    return encodeFrame({ ...open, v10: this.spoken < WIDE_HASH_VERSION, ...(handoff && this.spoken >= ARRIVAL_VERSION ? { handoff } : {}) });
  }

  room(): undefined {
    return undefined;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.child.kill("SIGKILL");
    this.socket?.destroy();
    this.server.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  // The rooms' clients then time out, which fails the test with this reason logged first.
  private fail(why: string): void {
    if (this.closed) return;
    console.error(`external room host failed: ${why}`);
    this.close();
  }
}

/**
 * A test host whose rooms run in the room host binary `program`, such as the native room
 * host, over the room host socket, while the local parent plays the router and host daemon.
 * Time is real. `def` stands for what the program runs: its schema hash, tick rate and settings,
 * and a native type's lobby settings.
 * `manifest` is the build the program serves. Close it with `host.parent.close()`, which kills
 * the process.
 */
export function externalTestHost<S extends Kind<any>, P extends Kind<any>, D extends object, C extends Calls<any>>(
  program: string,
  def: RoomDefinition<S, P, D, C> | NativeRoom,
  opts: { project?: string; settings?: ProjectSettings; manifest?: BuildManifest } = {},
): TestHost<S, P, D, C> {
  const project = opts.project ?? "test";
  const external = { clock: new RealClock(), host: (out: (f: HostFrame) => void) => new SocketHost(program, project, "test", out, opts.manifest) };
  return new TestHost(standIn(def), project, opts.settings, undefined, external, "native" in def ? { default: def } : undefined);
}
