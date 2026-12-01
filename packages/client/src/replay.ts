import {
  applyPatches,
  CHUNK_FULL,
  decodeReplayFile,
  decodeServer,
  ENTRY_MESSAGE,
  ENTRY_OP,
  ENTRY_PRIVATE,
  FLAG_JSON,
  type Kind,
  type Op,
  ProtocolError,
  Reader,
  type ReplayChunk,
  readOp,
  readProblem,
  replaySchema,
  type Schema,
} from "@irtio/protocol";
import { abortError, IrtError } from "./error.js";
import { RoomMessageEvent, TypedEventTarget } from "./events.js";
import { PresenceList } from "./presence.js";
import { type ClientEntity, type EntityEvent, EntityStore } from "./store.js";
import { type Clock, systemClock } from "./transport.js";
import { resolveRoom } from "./url.js";

export interface ReplayOptions {
  /**
   * The game's schema. A recorded kind with the same fields is the game's own kind object, so
   * `entities.all(Player)` finds its entities; kinds that changed since are read from the
   * replay's header, and `kind(name)` returns them.
   */
  schema?: Schema;
}

/** The events a replay fires, by type, for `addEventListener`. */
export interface ReplayEventMap {
  /** A tick was shown, by playing through it or seeking to it; read it from `tick`. */
  tick: Event;
  /** A broadcast the room recorded, when playing through the tick it was sent in. */
  message: RoomMessageEvent;
  /** Playback reached the last tick. */
  ended: Event;
}

const decoder = new TextDecoder();

/**
 * A replay or clip, played into an EntityStore a tick at a time. Entities are read-only and
 * their events fire as in a room client, so a game renders a replay with its usual code.
 */
export class Replay extends TypedEventTarget<ReplayEventMap> {
  readonly schema: Schema;
  readonly entities: EntityStore;
  readonly presence: PresenceList;
  readonly tickRate: number;
  /** Wall-clock milliseconds when the recording began. */
  readonly startedAt: number;
  /** Whether players' private state was recorded, for privateOf. */
  readonly recordedPrivate: boolean;
  /** Whether the room's broadcasts were recorded. */
  readonly recordedMessages: boolean;
  readonly firstTick: number;
  readonly lastTick: number;
  /** How fast `play` runs, as a multiple of the room's tick rate. */
  speed = 1;

  private readonly chunks: ReplayChunk[];
  private readonly clock: Clock;
  private readonly privateKind: Kind;
  private readonly privates = new Map<string, unknown[]>();
  private shown: number;
  /** The index of the first chunk after the tick shown. */
  private next = 0;
  private timer: unknown;

  constructor(bytes: Uint8Array, opts: ReplayOptions = {}) {
    super();
    const file = decodeReplayFile(bytes);
    this.schema = replaySchema(file.header, opts.schema);
    this.entities = new EntityStore(this.schema);
    this.presence = new PresenceList(this.entities);
    this.privateKind = this.schema.kinds[1]!;
    this.tickRate = file.header.tickRate;
    this.startedAt = file.header.startedAt;
    this.recordedPrivate = file.header.private;
    this.recordedMessages = file.header.messages;
    this.chunks = file.chunks;
    this.clock = (opts as { clock?: Clock }).clock ?? systemClock;
    const first = this.chunks.find((c) => c.flags & CHUNK_FULL);
    if (!first) throw new ProtocolError("the replay has no full state to start from");
    this.firstTick = Math.max(first.tick, file.fromTick);
    this.lastTick = Math.max(this.firstTick, this.chunks.at(-1)!.tick);
    this.shown = this.firstTick;
    this.seek(this.firstTick);
  }

  /** The shared state at the tick shown. */
  get state(): ClientEntity<any> {
    return this.entities.get(0)!;
  }

  /** The tick shown. */
  get tick(): number {
    return this.shown;
  }

  get playing(): boolean {
    return this.timer !== undefined;
  }

  /** A kind of the replay's schema by name, for kinds whose fields changed since it was recorded. */
  kind(name: string): Kind | undefined {
    return this.schema.kinds.find((k) => k.name === name);
  }

  /** A player's private state at the tick shown, when the replay recorded private state. */
  privateOf(player: string): Readonly<Record<string, unknown>> | undefined {
    const values = this.privates.get(player);
    return values && Object.fromEntries(this.privateKind.fields.map((f, i) => [f.name, values[i]]));
  }

  /** The players whose private state the replay holds at the tick shown. */
  get players(): string[] {
    return [...this.privates.keys()];
  }

  /**
   * Shows the state at `tick`, clamped to the replay: from the last full state at or before it,
   * applying the ticks after. Entities that were shown leave and those at `tick` enter, without
   * the changes in between. Recorded messages are skipped.
   */
  seek(tick: number): void {
    const target = Math.min(this.lastTick, Math.max(this.firstTick, Math.floor(tick)));
    let start = -1;
    for (let i = 0; i < this.chunks.length && this.chunks[i]!.tick <= target; i++) if (this.chunks[i]!.flags & CHUNK_FULL) start = i;
    const leaves = this.entities.clear();
    this.entities.emit(leaves);
    this.presence.update(leaves);
    this.privates.clear();
    this.apply(this.chunks[start]!, "full");
    let i = start + 1;
    for (; i < this.chunks.length && this.chunks[i]!.tick <= target; i++) this.apply(this.chunks[i]!, "silent");
    const enters: EntityEvent[] = [];
    for (const kind of this.schema.kinds) for (const entity of this.entities.all(kind)) enters.push({ type: "enter", entity });
    this.entities.emit(enters);
    this.presence.update(enters);
    this.next = i;
    this.shown = target;
    this.dispatchEvent(new Event("tick"));
  }

  /** Shows the next tick, with its events and messages. Returns false at the last tick. */
  step(): boolean {
    if (this.shown >= this.lastTick) return false;
    this.shown++;
    while (this.next < this.chunks.length && this.chunks[this.next]!.tick <= this.shown) this.apply(this.chunks[this.next++]!, "play");
    this.dispatchEvent(new Event("tick"));
    if (this.shown >= this.lastTick) {
      this.pause();
      this.dispatchEvent(new Event("ended"));
    }
    return true;
  }

  /** Plays from the tick shown at `speed` times the room's tick rate, until the last tick or pause. */
  play(): void {
    if (this.playing || this.tick >= this.lastTick) return;
    const run = () => {
      this.timer = this.clock.setTimeout(() => {
        this.timer = undefined;
        if (this.step() && this.tick < this.lastTick) run();
      }, 1000 / (this.tickRate * this.speed));
    };
    run();
  }

  pause(): void {
    if (this.timer === undefined) return;
    this.clock.clearTimeout(this.timer);
    this.timer = undefined;
  }

  /**
   * Applies a chunk: "full" its full state, as a seek starts from; "silent" its changes without
   * events; "play" its messages and changes with events.
   */
  private apply(chunk: ReplayChunk, how: "full" | "silent" | "play"): void {
    const r = new Reader(chunk.records);
    if (chunk.flags & CHUNK_FULL) {
      const full = r.bytes();
      if (how === "full") {
        const ops = this.read(new Reader(full));
        this.entities.apply(ops, false);
        return;
      }
    }
    const ops = this.read(r, how === "play");
    const events = this.entities.apply(ops, false);
    if (how !== "play") return;
    this.entities.emit(events);
    this.presence.update(events);
  }

  /** Reads entries into the room's ops, applying private state as it goes. */
  private read(r: Reader, messages = false): Op[] {
    const ops: Op[] = [];
    // Entities entered earlier in the same records aren't in the store yet.
    const entered = new Map<number, number | undefined>();
    const kindOf = (id: number) => (entered.has(id) ? entered.get(id) : this.entities.kindOf(id));
    while (r.remaining > 0) {
      const entry = r.u8();
      if (entry === ENTRY_OP) {
        const op = readOp(r, this.schema, kindOf);
        if (!op) continue;
        if (op.op === "enter") entered.set(op.id, op.kind);
        else if (op.op === "leave") entered.set(op.id, undefined);
        ops.push(op);
      } else if (entry === ENTRY_PRIVATE) {
        const player = r.string();
        const op = readOp(r, this.schema, () => 1);
        if (op?.op === "enter") this.privates.set(player, [...op.values]);
        else if (op?.op === "change") {
          const values = this.privates.get(player);
          if (values) for (const c of op.changes) values[c.field] = "patches" in c ? applyPatches(values[c.field] as Uint8Array, c.patches) : c.value;
        }
      } else if (entry === ENTRY_MESSAGE) {
        const bytes = r.bytes();
        if (messages) this.message(bytes);
      } else {
        throw new ProtocolError(`unknown replay entry ${entry}`);
      }
    }
    return ops;
  }

  private message(bytes: Uint8Array): void {
    const m = decodeServer(bytes);
    if (m.type !== "message" && m.type !== "unreliable") return;
    let message: unknown = m.payload;
    if (m.flags & FLAG_JSON) {
      try {
        message = JSON.parse(decoder.decode(m.payload));
      } catch {
        return;
      }
    }
    this.dispatchEvent(new RoomMessageEvent(message, m.type === "unreliable", undefined));
  }
}

/** Loads a replay or clip file, as the control server's download returns it, at its first tick. */
export function loadReplay(bytes: Uint8Array, opts?: ReplayOptions): Replay {
  return new Replay(bytes, opts);
}

/** A clip a room shared, as `loadClip` downloads it. */
export interface ClipSource {
  /** The URL of the room that made the clip, or one relative to the project URL. */
  room: string | URL;
  /** The project URL a relative room URL resolves against; the page's `irt-project` meta tag when left out. */
  project?: string | URL;
  /** The clip's ID, as `room.clip` returned it. */
  clip: string;
  /** A player token. Guests leave it out, which needs the project's guests setting. */
  token?: string;
  /** Aborts the download, rejecting with an AbortError, or a TimeoutError for `AbortSignal.timeout`. */
  signal?: AbortSignal;
}

/** @internal What @irtio/testing adds to a ClipSource: its own fetch and waits between tries. */
interface TestClipSource extends ClipSource {
  fetch?: typeof fetch;
  wait?: (ms: number) => Promise<void>;
}

/**
 * Waits before each retry of a 404: a clip is written after `room.clip` returns, so a player
 * told of it at once may ask first.
 */
const CLIP_RETRIES = [250, 500, 1000, 2000];

/**
 * Downloads a clip its room made with `share: true`, through the router's client HTTP API, and
 * loads it as loadReplay does, at its first tick. A 404 is tried again after 0.25, 0.5, 1 and
 * 2 seconds, since the clip may not be written yet. Rejects with an IrtError: with the HTTP
 * status, 404 for a clip that doesn't exist or isn't shared and 429 past the router's rate
 * limit; or with code 0, a NetworkError when the router can't be reached and an AbortError or
 * TimeoutError when `signal` aborts.
 */
export async function loadClip(source: ClipSource, opts?: ReplayOptions): Promise<Replay> {
  const { base, slug, room } = resolveRoom(source.room, source.project);
  const path = `/v1/clips/${encodeURIComponent(slug)}/${encodeURIComponent(room)}/${encodeURIComponent(source.clip)}`;
  const headers: Record<string, string> = {};
  if (source.token) headers.authorization = `Bearer ${source.token}`;
  const { signal, fetch: fetcher = (input, init) => fetch(input, init), wait = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)) } = source as TestClipSource;
  const get = async (): Promise<Response> => {
    try {
      return await fetcher(`${base}${path}`, { headers, signal });
    } catch (e) {
      throw signal?.aborted ? abortError(`GET ${path}`, signal) : new IrtError(0, `GET ${path} failed: ${(e as Error).message}`, "", undefined, { cause: e });
    }
  };
  let res = await get();
  for (const ms of CLIP_RETRIES) {
    if (res.status !== 404) break;
    await wait(ms);
    if (signal?.aborted) throw abortError(`GET ${path}`, signal);
    res = await get();
  }
  if (!res.ok) {
    const { code, detail } = readProblem(await res.json().catch(() => ({})));
    throw new IrtError(res.status, `GET ${path} failed with ${res.status}: ${detail ?? code ?? "no details"}`);
  }
  return loadReplay(new Uint8Array(await res.arrayBuffer()), opts);
}
