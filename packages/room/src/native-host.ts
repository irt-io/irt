import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type BuildManifest, defineSchema, manifestKinds, type ManifestRoomType, type NativeLobbySettings, type ResolvedLobby, resolveLobby, type RoomTypeSettings, type Schema } from "@irtio/protocol";
import { decodeFrame, encodeFrame, FrameReader, type HostFrame, type ParentFrame, type RoomAddress } from "./frames.js";
import type { Clock } from "./host.js";
import type { ParentedHost } from "./local.js";

/**
 * A native room type, as irt.config.ts declares one, with its schema rather than the schema's
 * module: no room code, and optionally entity kinds with their rules, a tick rate and lobby
 * settings.
 */
export interface NativeRoomType {
  native: true;
  /** The entity kinds players spawn, own and write; the empty schema when left out. */
  schema?: Schema;
  /** 1 to 60. Default 20. */
  tickRate?: number;
  lobby?: NativeLobbySettings | ResolvedLobby;
}

/** How often the native room core is asked for `stats`, as the native room host sends them. */
const STATS_INTERVAL = 1000;

/**
 * Native types as a build manifest declares them, which the native room core reads, with each
 * type's lobby settings resolved for its size.
 */
export function nativeManifest(types: Record<string, NativeRoomType & RoomTypeSettings>): BuildManifest {
  const entries: Record<string, ManifestRoomType> = {};
  for (const [name, t] of Object.entries(types)) {
    const schema = t.schema ?? defineSchema({});
    // The manifest carries entity kinds only, so the core can't see these to refuse them.
    if (schema.input || schema.events.length > 0 || Object.keys(schema.calls.parse).length > 0) {
      throw new Error(`room type ${name} is native, whose schema has only entity kinds; it can't declare an input kind, events or calls`);
    }
    const lobby = t.lobby && resolveLobby({ ...t.lobby, bots: t.lobby.bots ?? undefined }, `${name}.lobby`, t.size);
    entries[name] = {
      native: true,
      schemaHash: `0x${schema.hash.toString(16).padStart(16, "0")}`,
      schema: manifestKinds(schema),
      stateVersion: 1,
      tickRate: t.tickRate ?? 20,
      ...(t.size !== undefined && { size: t.size }),
      ...(lobby && { lobby }),
    };
  }
  return { format: 2, sdk: "", site: { crossOriginIsolated: false }, types: entries };
}

interface Exports {
  memory: WebAssembly.Memory;
  irt_alloc(len: number): number;
  irt_start(ptr: number, len: number): number;
  irt_handle(ptr: number, len: number, now: number, wall: number): number;
  irt_run(now: number, wall: number): number;
  irt_stats(): number;
  irt_next_timer(): number;
  irt_output(): number;
  irt_output_len(): number;
  irt_panic(): number;
}

let compiled: WebAssembly.Module | undefined;

/** The native room core, crates/native-core built for wasm, which @irtio/room ships. */
function nativeModule(): WebAssembly.Module {
  // A path rather than a URL, as a test in a browser environment gives the module an http: URL.
  compiled ??= new WebAssembly.Module(readFileSync(join(import.meta.dirname, "../wasm/native.wasm")));
  return compiled;
}

/**
 * The native room host in process: the Rust native room core, compiled to wasm, runs the rooms
 * of a build's native types as the hosted native room host does, and this is its shell, which
 * moves the room host socket's frames in and out and keeps its timers on `clock`. A panic in the
 * core stops every room it runs, as a crash of the native room host would, and a new core
 * takes the next rooms. Throws when a type is one the core can't serve.
 */
export class NativeHost implements ParentedHost {
  private core: Exports;
  private readonly manifest: Uint8Array;
  private readonly rooms = new Map<string, RoomAddress>();
  private timer: unknown;
  private timerAt = -1;
  private stats: unknown;
  private closed = false;

  constructor(
    types: Record<string, NativeRoomType & RoomTypeSettings>,
    private readonly out: (f: HostFrame) => void,
    private readonly clock: Clock,
  ) {
    this.manifest = new TextEncoder().encode(JSON.stringify(nativeManifest(types)));
    this.core = this.start();
  }

  private start(): Exports {
    const instance = new WebAssembly.Instance(nativeModule(), { irt: { clock_ms: () => performance.now() } });
    const core = instance.exports as unknown as Exports;
    const ptr = this.input(core, this.manifest);
    if (core.irt_start(ptr, this.manifest.length) !== 0) throw new Error(this.text(core));
    return core;
  }

  handle(f: ParentFrame): void {
    // The handshake is the shell's, and there is no socket to shake hands over.
    if (this.closed || f.type === "parent-hello") return;
    // The native room host speaks version 11, before an `open` carried a handoff's arrival or
    // the client's network.
    const frame = encodeFrame(f.type === "open" ? { ...f, handoff: undefined, network: undefined } : f);
    this.call((core) => core.irt_handle(this.input(core, frame), frame.length, this.clock.now(), this.clock.wall()));
  }

  room(): undefined {
    return undefined;
  }

  close(): void {
    this.closed = true;
    this.clock.clearTimeout(this.timer);
    this.clock.clearTimeout(this.stats);
  }

  private input(core: Exports, bytes: Uint8Array): number {
    const ptr = core.irt_alloc(bytes.length);
    new Uint8Array(core.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  }

  private output(core: Exports): Uint8Array {
    return new Uint8Array(core.memory.buffer, core.irt_output(), core.irt_output_len()).slice();
  }

  private text(core: Exports): string {
    return new TextDecoder().decode(this.output(core));
  }

  /** Runs one call into the core and sends on the frames it made. */
  private call(fn: (core: Exports) => number): void {
    let status: number;
    try {
      status = fn(this.core);
    } catch (e) {
      if (!(e instanceof WebAssembly.RuntimeError)) throw e;
      this.crashed(e);
      return;
    }
    if (status !== 0) throw new Error(`the native room core refused a call: ${this.text(this.core)}`);
    for (const body of new FrameReader().push(this.output(this.core))) {
      const f = decodeFrame(body) as HostFrame;
      const key = "room" in f ? `${f.room.project}/${f.room.id}` : "";
      if (f.type === "room-started") this.rooms.set(key, f.room);
      else if ((f.type === "room-stopped" || f.type === "room-hibernated") && this.rooms.get(key)?.generation === f.room.generation) this.rooms.delete(key);
      this.out(f);
    }
    this.schedule();
  }

  private crashed(e: Error): void {
    const message = this.core.irt_panic() > 0 ? this.text(this.core) : e.message;
    const stopped = [...this.rooms.values()];
    this.rooms.clear();
    this.core = this.start();
    for (const room of stopped) this.out({ type: "room-stopped", room, reason: `the native room host panicked: ${message}` });
    this.schedule();
  }

  private schedule(): void {
    if (this.closed) return;
    const at = this.core.irt_next_timer();
    if (at !== this.timerAt) {
      this.clock.clearTimeout(this.timer);
      this.timerAt = at;
      this.timer =
        at < 0
          ? undefined
          : this.clock.setTimeout(() => {
              this.timerAt = -1;
              this.call((core) => core.irt_run(this.clock.now(), this.clock.wall()));
            }, Math.max(0, at - this.clock.now()));
    }
    if (this.rooms.size === 0) {
      this.clock.clearTimeout(this.stats);
      this.stats = undefined;
    } else {
      this.stats ??= this.clock.setTimeout(() => {
        this.stats = undefined;
        this.call((core) => core.irt_stats());
      }, STATS_INTERVAL);
    }
  }
}
