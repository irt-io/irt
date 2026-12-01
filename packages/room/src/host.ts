import { CloseCode, DataError, type DataOp, type DataReply, DEFAULT_ROOM_TYPE, type Handoff, HANDOFF_DEADLINE, type HandoffReply, replyResult } from "@irtio/protocol";
import type { HostFrame, ParentFrame, RoomAddress } from "./frames.js";
import { CLIENT_PROTOCOL, ROOM_HOST_VERSION } from "./frames.js";
import { type RoomOutput, roomOutput } from "./output.js";
import type { ProfileSummary } from "./profile.js";
import { type RoomDefinition, RoomRuntime, type RoomStart, WOKEN_WAIT } from "./room.js";

/** Time and timers, so tests can drive the room host's scheduler. */
export interface Clock {
  /** Monotonic milliseconds. */
  now(): number;
  /** Wall-clock milliseconds since the epoch. */
  wall(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

export const systemClock: Clock = {
  now: () => performance.now(),
  wall: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

/** Names IRT reserves, which `irt secrets set` refuses, as it does names starting with IRT_. */
const RESERVED_ENV = new Set(["PATH", "NODE_OPTIONS", "HTTPS_PROXY", "NODE_USE_ENV_PROXY"]);

/** Room code's `env` from a room host's environment: the project's secrets, without the names IRT reserves. */
export function projectEnv(env: Readonly<Record<string, string | undefined>>): Readonly<Record<string, string | undefined>> {
  return Object.freeze(Object.fromEntries(Object.entries(env).filter(([k, v]) => v !== undefined && !k.startsWith("IRT_") && !RESERVED_ENV.has(k))));
}

/** Ticks a room runs at most to catch up after a stall; the rest are dropped. */
export const MAX_CATCH_UP = 4;

/** How often the room host sends its parent a `stats` frame while it has rooms running. */
export const STATS_INTERVAL = 1000;

/** The JSON of a `stats` frame. Measured inside the VM, so it's for dashboards and `irt dev`, never billing. */
export interface HostStats {
  /** Milliseconds the frame covers. */
  window: number;
  rooms: { project: string; id: string; generation: number; tickRate?: number; profile: ProfileSummary }[];
  /** The room host's heap in bytes, shared by all its rooms, when its runtime can say. */
  heap?: HeapUse;
}

export interface HeapUse {
  used: number;
  limit: number;
}

const GOLDEN = 0.6180339887498949;

/** How long a data call waits for its `query-reply`; the parent answers within 6 seconds. */
export const QUERY_TIMEOUT = 7000;

interface PendingQuery {
  resolve(result: unknown): void;
  reject(e: DataError): void;
  timer: unknown;
}

/** JSON from the router, which checked it with the token or the record; a bad one is null rather than the room's problem. */
function parseMeta(json: string): unknown {
  if (json === "") return null;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/** A start-room's handoff, which the parent took from the room record; one it can't read is none. */
function parseHandoff(json: string | null | undefined): Handoff | null {
  if (!json) return null;
  try {
    const h = JSON.parse(json) as Handoff;
    const list = (v: unknown) => Array.isArray(v) && v.every((p) => typeof p?.id === "string" && typeof p?.name === "string");
    if (typeof h?.lobby !== "string" || !list(h.players) || !list(h.bots)) return null;
    return { lobby: h.lobby, players: h.players, bots: h.bots, ...(typeof h.behaviour === "string" ? { behaviour: h.behaviour } : {}) };
  } catch {
    return null;
  }
}

/**
 * Whether an `open`'s schema hash is the room's. A version 10 parent, which a rollback of the
 * platform brings back, passes on only the low 32 bits.
 */
function sameSchema(f: { schemaHash: bigint; v10?: boolean }, hash: bigint): boolean {
  return f.v10 ? f.schemaHash === BigInt.asUintN(32, hash) : f.schemaHash === hash;
}

/** The close reason for a client whose schema hash isn't the room's, naming both. */
export function schemaMismatch(client: bigint, room: bigint): string {
  const hex = (n: bigint) => n.toString(16).padStart(16, "0");
  return `hash ${hex(client)} vs ${hex(room)}`;
}

/**
 * A build's standard room types by name: each one's definition, or a loader the room host calls
 * the first time one of its rooms starts.
 */
export type RoomTypes = Record<string, RoomDefinition<any, any, any, any> | (() => Promise<RoomDefinition<any, any, any, any>>)>;

/** A running room's place in the scheduler: its next tick, Infinity without ticks, and its next housekeeping. */
interface Slot {
  room: RoomRuntime;
  next: number;
  interval: number;
  wake: number;
}

function key(project: string, id: string): string {
  return `${project}\0${id}`;
}

/**
 * Runs the rooms of one build. Takes frames from its parent with `handle` and sends frames to
 * it through `out`. A room whose code throws is stopped and reported; the others keep running.
 */
export class RoomHost {
  private readonly rooms = new Map<string, RoomRuntime>();
  private readonly outputs = new Map<RoomRuntime, RoomOutput>();
  private readonly slots = new Map<RoomRuntime, Slot>();
  /** Server API calls each room hasn't answered yet, by request, each settled once answered. */
  private readonly calls = new Map<RoomRuntime, Map<number, Promise<void>>>();
  /** Data calls each room is waiting on, by request. */
  private readonly queries = new Map<RoomRuntime, Map<number, PendingQuery>>();
  /** Handoffs each room is waiting on, by request. */
  private readonly handoffs = new Map<RoomRuntime, Map<number, { resolve(reply: HandoffReply): void; timer: unknown }>>();
  private nextQuery = 1;
  private timer: unknown;
  private timerAt = Infinity;
  private phases = 0;
  private closed = false;
  private statsFrom: number;
  private readonly types: Map<string, RoomDefinition<any, any, any, any> | Promise<RoomDefinition<any, any, any, any>> | (() => Promise<RoomDefinition<any, any, any, any>>)>;
  /**
   * Rooms whose type's entry is loading, by room, with the generation that asked and whether the
   * parent has since asked it to hibernate.
   */
  private readonly loading = new Map<string, { generation: number; hibernate: boolean }>();
  /**
   * Rooms waking from sleep that wait for the router's `woken`, with the frames that came
   * meanwhile, which they take once it does.
   */
  private readonly waiting = new Map<RoomRuntime, { frames: ParentFrame[]; timer: unknown; woken: boolean }>();

  constructor(
    types: RoomTypes,
    private readonly out: (f: HostFrame) => void,
    private readonly clock: Clock = systemClock,
    private readonly build = "",
    /** Keeps each room's recent messages and calls for the inspector; `irt dev` turns it on. */
    private readonly trace = false,
    /** The room code's `env`. */
    private readonly env: Readonly<Record<string, string | undefined>> = projectEnv(globalThis.process?.env ?? {}),
    private readonly heap?: () => HeapUse,
  ) {
    this.types = new Map(Object.entries(types));
    this.statsFrom = clock.now();
    out({ type: "room-host-hello", version: ROOM_HOST_VERSION, build, clientProtocol: CLIENT_PROTOCOL });
  }

  /** The running room with this address, for inspection in tests. */
  room(project: string, id: string): RoomRuntime | undefined {
    return this.rooms.get(key(project, id));
  }

  private find(room: RoomAddress): RoomRuntime | undefined {
    const rt = this.rooms.get(key(room.project, room.id));
    return rt && rt.address.generation === room.generation && !rt.stopped ? rt : undefined;
  }

  /**
   * Runs `fn` as room code of `rt`, so what it prints, and what the timers and promises it starts
   * print later, is tagged with the room. Every way into room code in the room host goes through
   * here; timers the room host shares between rooms are made under `roomOutput.exit`, so they
   * don't carry the context of the room that happened to make them.
   */
  private enter<T>(rt: RoomRuntime, fn: () => T): T {
    return roomOutput.run(this.outputs.get(rt)!, fn);
  }

  handle(f: ParentFrame): void {
    if (this.closed) return;
    if (f.type === "parent-hello") return;
    if (f.type === "start-room") {
      const opts: RoomStart = {
        joinCode: f.joinCode,
        maxSpeakers: f.maxSpeakers,
        meta: parseMeta(f.meta ?? ""),
        creator: f.creator ?? null,
        maxPlayers: f.maxPlayers ?? null,
        from: parseHandoff(f.handoff),
        reason: f.reason ?? "connect",
      };
      const type = f.roomType ?? DEFAULT_ROOM_TYPE;
      const output = { room: f.room.id, type };
      roomOutput.run(output, () => this.startOfType(output, f.room, f.base, f.log, opts));
      return;
    }
    const loading = this.loading.get(key(f.room.project, f.room.id));
    if (loading?.generation === f.room.generation) {
      if (f.type === "stop-room") {
        this.loading.delete(key(f.room.project, f.room.id));
        this.out({ type: "room-stopped", room: f.room, reason: "stopped" });
        return;
      }
      // The parent replaces the room's stored state with the base a room-hibernated carries, so
      // the room starts from the state it was given and hibernates once it's running, rather
      // than answering with a base that leaves out the log.
      if (f.type === "hibernate-room") {
        loading.hibernate = true;
        return;
      }
    }
    const rt = this.find(f.room);
    if (rt) this.enter(rt, () => this.handleRoom(rt, f));
  }

  private handleRoom(rt: RoomRuntime, f: Exclude<ParentFrame, { type: "parent-hello" | "start-room" }>): void {
    const waiting = this.waiting.get(rt);
    if (waiting) {
      // A slept open restores its connection now, so the room knows who's back before onWake.
      if (f.type === "woken") {
        void this.woke(rt);
        return;
      } else if (f.type === "open" && f.slept && sameSchema(f, rt.schema.hash) && rt.restore(f.connection, f.player, parseMeta(f.meta), f.client)) return;
      else if (f.type !== "stop-room" && f.type !== "request-base") {
        waiting.frames.push(f);
        return;
      }
    }
    switch (f.type) {
      case "open": {
        // The router only knows the live build's schema hashes, so a room still on an older build
        // is the one to refuse a client built for another.
        if (!sameSchema(f, rt.schema.hash)) {
          const reason = schemaMismatch(f.schemaHash, rt.schema.hash);
          this.out({ type: "kick", room: rt.address, connection: f.connection, code: CloseCode.SchemaMismatch, reason });
          break;
        }
        const meta = parseMeta(f.meta);
        // Another router's held connection, after the wake, still resumes in the grace.
        if (!(f.slept && rt.restore(f.connection, f.player, meta, f.client))) rt.open(f.connection, f.player, meta, f.client);
        break;
      }
      case "data":
        if (this.slots.has(rt)) rt.receive(f.connection, f.payload);
        break;
      case "close":
        rt.close(f.connection, f.code);
        break;
      case "api": {
        if (!this.slots.has(rt)) {
          this.out({ type: "api-reply", room: rt.address, request: f.request, ok: false, result: JSON.stringify("the room is hibernating") });
          break;
        }
        let calls = this.calls.get(rt);
        if (!calls) this.calls.set(rt, (calls = new Map()));
        // Registered before fetch runs, since a room.hibernate() in it can begin the hibernation at once.
        let answered!: () => void;
        calls.set(f.request, new Promise((resolve) => (answered = resolve)));
        void rt.api(f.call).then(({ ok, result }) => {
          this.reply(rt, f.request, ok, result);
          answered();
        });
        break;
      }
      case "query-reply": {
        const pending = this.queries.get(rt)?.get(f.request);
        if (!pending) break;
        this.queries.get(rt)!.delete(f.request);
        this.clock.clearTimeout(pending.timer);
        let reply: DataReply;
        try {
          reply = JSON.parse(f.json) as DataReply;
        } catch {
          pending.reject(new DataError("E_UNAVAILABLE", "the room host's parent sent a reply that isn't JSON"));
          break;
        }
        try {
          pending.resolve(replyResult(reply));
        } catch (e) {
          pending.reject(e as DataError);
        }
        break;
      }
      case "handoff-reply": {
        const pending = this.handoffs.get(rt)?.get(f.request);
        if (!pending) break;
        this.handoffs.get(rt)!.delete(f.request);
        this.clock.clearTimeout(pending.timer);
        let reply: HandoffReply;
        try {
          reply = JSON.parse(f.json) as HandoffReply;
        } catch {
          reply = { error: "unavailable" };
        }
        const ok = typeof reply === "object" && reply !== null && (("room" in reply && typeof reply.room === "string" && typeof reply.type === "string") || "error" in reply);
        pending.resolve(ok ? reply : { error: "unavailable" });
        break;
      }
      case "request-base":
        rt.emitBase();
        break;
      case "hibernate-room":
        void this.hibernate(rt, f.sleep === true);
        break;
      case "stop-room":
        this.unschedule(rt);
        this.stopWaiting(rt);
        if (f.save) rt.emitBase();
        rt.stopRecording();
        this.abandonCalls(rt, "the room stopped before answering");
        this.remove(rt);
        this.out({ type: "room-stopped", room: rt.address, reason: "stopped" });
        break;
    }
  }

  /** Starts a room of `output.type`, loading the type's entry first if no room of it has started yet. */
  private startOfType(output: RoomOutput, room: RoomAddress, base: Uint8Array, log: Uint8Array[], opts: RoomStart): void {
    const type = output.type;
    const k = key(room.project, room.id);
    this.loading.delete(k);
    let def = this.types.get(type);
    if (!def) {
      this.out({ type: "room-stopped", room, reason: `the build has no room type ${JSON.stringify(type)}` });
      return;
    }
    if (typeof def === "function") {
      // A type's module is shared by all its rooms, so what its top level prints is no room's.
      const loaded = roomOutput.exit(def);
      def = loaded;
      this.types.set(type, loaded);
      // A failed load stays failed, as the entry won't change while this room host runs.
      loaded.then((d) => this.types.set(type, d)).catch(() => {});
    }
    if (!(def instanceof Promise)) {
      void this.start(def, room, base, log, opts, output);
      return;
    }
    const pending = { generation: room.generation, hibernate: false };
    this.loading.set(k, pending);
    def.then(
      async (d) => {
        if (this.closed || this.loading.get(k) !== pending) return;
        this.loading.delete(k);
        await this.start(d, room, base, log, opts, output);
        const rt = this.find(room);
        if (pending.hibernate && rt) await this.hibernate(rt);
      },
      (e: unknown) => {
        if (this.closed || this.loading.get(k) !== pending) return;
        this.loading.delete(k);
        console.error(JSON.stringify({ level: "error", project: room.project, room: room.id, msg: "room type failed to load", type, error: String(e) }));
        this.out({ type: "room-stopped", room, reason: `room type ${type} failed to load: ${e instanceof Error ? e.message : String(e)}` });
      },
    );
  }

  private async start(def: RoomDefinition<any, any, any, any>, room: RoomAddress, base: Uint8Array, log: Uint8Array[], opts: RoomStart, output: RoomOutput): Promise<void> {
    const existing = this.rooms.get(key(room.project, room.id));
    if (existing) {
      this.unschedule(existing);
      this.remove(existing);
    }
    const rt: RoomRuntime = new RoomRuntime(def, room, opts, {
      out: (f) => {
        if (this.rooms.get(key(room.project, room.id)) === rt) this.send(f);
      },
      now: () => this.clock.now(),
      wall: () => this.clock.wall(),
      failed: (r, reason) => this.failed(r, reason),
      query: (op): Promise<unknown> => this.query(rt, op),
      handoff: (json) => this.handoff(rt, json),
      trace: this.trace,
      build: this.build,
      flushSoon: () => this.flushSoon(rt),
      wake: (at) => this.wake(rt, at),
      env: this.env,
    });
    this.rooms.set(key(room.project, room.id), rt);
    this.outputs.set(rt, output);
    if (!(await rt.start(base, log))) return;
    if (this.rooms.get(key(room.project, room.id)) !== rt) return;
    if (rt.alarm !== undefined) this.send({ type: "alarm", room, at: rt.alarm });
    // A room waking from sleep doesn't tick or send state until its connections are back.
    if (rt.awaitingWoken) {
      const timer = this.clock.setTimeout(() => void this.woke(rt), WOKEN_WAIT);
      this.waiting.set(rt, { frames: [], timer, woken: false });
    } else this.startTicks(rt);
    const canSleep = rt.def.sleep !== undefined;
    // The mutes go with the start, so the parent has them before it tells routers the room is active.
    this.out({ type: "room-started", room, tickRate: rt.tickRate, migratedFrom: rt.migratedFrom, voiceMutes: rt.voiceMutes().map((m) => m.player), canSleep });
  }

  /** Starts scheduling a room: its ticks, staggered from other rooms', and its housekeeping. */
  private startTicks(rt: RoomRuntime): void {
    const now = this.clock.now();
    if (rt.ticks) {
      const interval = 1000 / rt.tickRate;
      const phase = ((++this.phases * GOLDEN) % 1) * interval;
      this.slots.set(rt, { room: rt, next: now + phase, interval, wake: rt.wakeAt });
    } else {
      this.slots.set(rt, { room: rt, next: Infinity, interval: 0, wake: rt.wakeAt });
    }
    this.schedule();
    // Changes made while it waited to run, such as a slept room's before its connections came back.
    if (rt.flushPending) this.flushSoon(rt);
  }

  /** Runs a room without ticks' flush once the task that changed something is done. */
  private flushSoon(rt: RoomRuntime): void {
    queueMicrotask(() => {
      if (this.slots.has(rt)) this.enter(rt, () => rt.flushNow());
    });
  }

  /** A room has housekeeping due sooner than it said. */
  private wake(rt: RoomRuntime, at: number): void {
    const slot = this.slots.get(rt);
    if (!slot || at >= slot.wake) return;
    slot.wake = at;
    if (at < this.timerAt) this.arm(at);
  }

  /**
   * A room that woke from sleep has its connections back, or waited long enough: it runs, then
   * takes what came meanwhile, including while its onWake ran.
   */
  private async woke(rt: RoomRuntime): Promise<void> {
    const waiting = this.waiting.get(rt);
    if (!waiting || waiting.woken) return;
    waiting.woken = true;
    this.clock.clearTimeout(waiting.timer);
    const ok = await rt.woke();
    if (this.waiting.get(rt) !== waiting) return;
    this.waiting.delete(rt);
    if (!ok || rt.stopped || this.rooms.get(key(rt.project, rt.id)) !== rt) return;
    this.startTicks(rt);
    for (const f of waiting.frames) this.handle(f);
  }

  private stopWaiting(rt: RoomRuntime): void {
    const waiting = this.waiting.get(rt);
    if (!waiting) return;
    this.clock.clearTimeout(waiting.timer);
    this.waiting.delete(rt);
  }

  private send(f: HostFrame): void {
    this.out(f);
  }

  private query(rt: RoomRuntime, op: DataOp): Promise<unknown> {
    if (rt.stopped || this.rooms.get(key(rt.project, rt.id)) !== rt) return Promise.reject(new DataError("E_UNAVAILABLE", `room ${rt.id} isn't running`));
    let pending = this.queries.get(rt);
    if (!pending) this.queries.set(rt, (pending = new Map()));
    const request = this.nextQuery++;
    const json = JSON.stringify(op);
    return new Promise((resolve, reject) => {
      const timer = this.clock.setTimeout(() => {
        if (pending.delete(request)) reject(new DataError("E_UNAVAILABLE", `the data service didn't answer within ${QUERY_TIMEOUT / 1000} s; a write may or may not have happened`));
      }, QUERY_TIMEOUT);
      pending.set(request, { resolve, reject, timer });
      this.out({ type: "query", room: rt.address, request, json });
    });
  }

  private handoff(rt: RoomRuntime, json: string): Promise<HandoffReply> {
    if (rt.stopped || this.rooms.get(key(rt.project, rt.id)) !== rt) return Promise.resolve({ error: "unavailable" });
    let pending = this.handoffs.get(rt);
    if (!pending) this.handoffs.set(rt, (pending = new Map()));
    const request = this.nextQuery++;
    return new Promise((resolve) => {
      const timer = this.clock.setTimeout(() => {
        if (pending.delete(request)) resolve({ error: "unavailable" });
      }, HANDOFF_DEADLINE);
      pending.set(request, { resolve, timer });
      this.out({ type: "handoff", room: rt.address, request, json });
    });
  }

  /** Fails the data calls a room still waits on, once its parent will never answer them. */
  private abandonQueries(rt: RoomRuntime, why: string): void {
    for (const q of this.queries.get(rt)?.values() ?? []) {
      this.clock.clearTimeout(q.timer);
      q.reject(new DataError("E_UNAVAILABLE", why));
    }
    this.queries.delete(rt);
    for (const h of this.handoffs.get(rt)?.values() ?? []) {
      this.clock.clearTimeout(h.timer);
      h.resolve({ error: "unavailable" });
    }
    this.handoffs.delete(rt);
  }

  private reply(rt: RoomRuntime, request: number, ok: boolean, result: string): void {
    if (this.calls.get(rt)?.delete(request)) this.out({ type: "api-reply", room: rt.address, request, ok, result });
  }

  /** Answers with an error the calls the room won't answer, before the parent forgets the room. */
  private abandonCalls(rt: RoomRuntime, why: string): void {
    for (const request of this.calls.get(rt)?.keys() ?? []) this.reply(rt, request, false, JSON.stringify(why));
    this.calls.delete(rt);
  }

  /**
   * Hibernates a room. One going to sleep keeps its connections, so it also answers the calls in
   * flight, applies the owner writes that came since the last tick, sends the replies and state
   * the tick's flush holds, and saves who's in it.
   */
  private async hibernate(rt: RoomRuntime, sleep = false): Promise<void> {
    if (!this.slots.has(rt)) return;
    this.unschedule(rt);
    // A fetch that asked for this hibernation, or is still running, answers before the room
    // saves, so its reply reaches the parent and its writes are in the room state.
    await Promise.all(this.calls.get(rt)?.values() ?? []);
    if (sleep) await rt.settled();
    if (rt.stopped || this.rooms.get(key(rt.project, rt.id)) !== rt) return;
    if (sleep) {
      try {
        rt.applyQueuedWrites();
        rt.flush();
      } catch (e) {
        rt.fail(e);
        return;
      }
    } else rt.closeAll();
    if (!(await rt.run(rt.def.onHibernate, rt.context))) return;
    rt.stopRecording();
    let base: Uint8Array;
    try {
      base = rt.base(sleep);
    } catch (e) {
      rt.fail(e);
      return;
    }
    this.out({ type: "room-hibernated", room: rt.address, base });
    this.remove(rt);
  }

  private failed(rt: RoomRuntime, reason: string): void {
    console.error(JSON.stringify({ level: "error", project: rt.project, room: rt.id, tick: rt.tick, msg: "room stopped", reason }));
    this.unschedule(rt);
    if (this.rooms.get(key(rt.project, rt.id)) === rt) {
      this.abandonCalls(rt, "the room stopped before answering");
      this.out({ type: "room-stopped", room: rt.address, reason });
      this.remove(rt);
    }
  }

  private remove(rt: RoomRuntime): void {
    this.stopWaiting(rt);
    this.calls.delete(rt);
    this.outputs.delete(rt);
    rt.abort();
    this.abandonQueries(rt, `room ${rt.id} stopped or hibernated before the data service answered`);
    if (this.rooms.get(key(rt.project, rt.id)) === rt) this.rooms.delete(key(rt.project, rt.id));
    try {
      rt.def.stepper?.release?.(rt.entities);
    } catch (e) {
      console.error(JSON.stringify({ level: "error", project: rt.project, room: rt.id, msg: "stepper release failed", error: String(e) }));
    }
  }

  private unschedule(rt: RoomRuntime): void {
    this.slots.delete(rt);
  }

  private schedule(): void {
    if (this.closed) return;
    let at = this.slots.size > 0 ? this.statsFrom + STATS_INTERVAL : Infinity;
    for (const s of this.slots.values()) at = Math.min(at, s.next, s.wake);
    this.arm(at);
  }

  private arm(at: number): void {
    if (this.closed || at === this.timerAt) return;
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    this.timer = undefined;
    this.timerAt = at;
    if (at === Infinity) return;
    this.timer = roomOutput.exit(() => this.clock.setTimeout(() => this.run(), Math.max(0, at - this.clock.now())));
  }

  private run(): void {
    // The time the timer was armed for, not the clock's: a delay under the clock's float
    // resolution fires at a now short of it, and that run would find nothing due and arm the
    // same timer again, forever.
    const now = Math.max(this.clock.now(), this.timerAt);
    this.timer = undefined;
    this.timerAt = Infinity;
    for (const s of [...this.slots.values()].sort((a, b) => Math.min(a.next, a.wake) - Math.min(b.next, b.wake))) {
      if (s.wake <= now && this.slots.has(s.room)) {
        this.enter(s.room, () => s.room.housekeep());
        s.wake = s.room.wakeAt;
      }
      let steps = 0;
      while (s.next <= now && steps < MAX_CATCH_UP && this.slots.has(s.room)) {
        this.enter(s.room, () => s.room.step());
        s.next += s.interval;
        steps++;
      }
      if (s.next <= now) s.next = now + s.interval;
    }
    if (now >= this.statsFrom + STATS_INTERVAL) this.sendStats(now);
    this.schedule();
  }

  private sendStats(now: number): void {
    const stats: HostStats = { window: Math.round(now - this.statsFrom), rooms: [], ...(this.heap && { heap: this.heap() }) };
    this.statsFrom = now;
    for (const rt of this.slots.keys()) {
      const profile = rt.profile.take();
      rt.lastProfile = { window: stats.window, profile };
      stats.rooms.push({ project: rt.project, id: rt.id, generation: rt.address.generation, ...(rt.ticks && { tickRate: rt.tickRate }), profile });
    }
    this.out({ type: "stats", json: JSON.stringify(stats) });
  }

  /** Stops every timer and drops every room without saving, as a crash would. */
  close(): void {
    this.closed = true;
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    this.slots.clear();
    this.loading.clear();
    for (const w of this.waiting.values()) this.clock.clearTimeout(w.timer);
    this.waiting.clear();
    this.calls.clear();
    for (const rt of new Set([...this.queries.keys(), ...this.handoffs.keys()])) this.abandonQueries(rt, "the room host closed");
    this.rooms.clear();
    this.outputs.clear();
  }
}
