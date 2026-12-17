import { type Calls, DataClient, type DataOptions, type Entity, type EntityJSON, IrtError, type Kind, type OwnedEntity, type Prediction, type PredictOptions, type ReadyRoomClient, RoomClient, type StateUpdateStats, type Stepper, type ValuesOf, type WritableOf } from "@irtio/client";
import { type DevConnectInit, type Dial, type NetworkConditions, simulateNetwork, type Transport } from "@irtio/client/dev";
import type { Room, RoomDefinition } from "@irtio/room";
import { brand, Collection, CLIENT_MESSAGE_TYPES, DATA_STATUS, decodeClient, type DataOp, type DataReply, DEFAULT_ROOM_TYPE, defineSchema, Leaderboard, type LobbySettings, type PartySettings, PlayerData, type ProjectSettings, problemResponse, replyResult, resolveLobbyType, type Retention, type RoomTypeSettings, type Schema } from "@irtio/protocol";
import { type DataCaller, decodeRoomState, LocalError, localNetwork, LocalParent, type LocalParentOptions, type LocalRoomType, MemoryStorage, type NativeRoomType, outsideRoom, type ReplayKind, type RoomState, type RoomRuntime, type RoomStatus, UNTICKED_REPLAY_RATE } from "@irtio/room/host";
import { type ClipSource, loadClip, loadReplay, type Replay, type ReplayOptions } from "@irtio/client/replay";
import { accepted, type EntityValues, leaks, roomView, same, TickBytes, viewDifferences } from "./checks.js";
import { checkDeterminism, type DeterminismOptions, tapStepper } from "./determinism.js";
import { Hold } from "./hold.js";

export type { StateUpdateStats } from "@irtio/client";
export { accepted, type EntityValues, entityValues, leaks, plain, roomView, type RoomView, same, type ViewCache, TickBytes, values, viewDifferences } from "./checks.js";
export { DeterminismError, type DeterminismOptions, type Difference } from "./determinism.js";
export { Frames, type FrameOptions, ppm } from "./frames.js";
export { expectSmooth, type PredictedSource, type RemoteSource, type SmoothLimits, type SmoothnessOptions, SmoothnessProbe, type SmoothnessResult, type Tally, type Unevenness, type Vector } from "./smoothness.js";

/** Fewer than a call's default 10-second timeout at 20 ticks a second, so a hung call is reported as one. */
const SETTLE_TICKS = 100;
/** How far settle() moves the clock each step in a room without ticks: one tick of the 20 Hz clock its replays count. */
const SETTLE_STEP = 1000 / UNTICKED_REPLAY_RATE;

/** Lets every pending promise and in-memory delivery run. */
const HIBERNATE_WAIT = 10_000;

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Timers a clock runs at one instant before it gives up: past this, one keeps setting another due at once. */
const STALLED_TIMERS = 10_000;

interface Timer {
  id: number;
  at: number;
  fn: () => void;
  /** Where it was set, recorded only once the clock has run STALLED_TIMERS at one instant. */
  stack?: string;
}

/** A clock that moves only when the test moves it. Shared by the room host and every test client. */
export class TestClock {
  private t = 0;

  /** `start` is the wall-clock time the clock starts at, in milliseconds since the epoch. */
  constructor(private readonly start = Date.now()) {}

  private nextId = 1;
  private readonly timers = new Map<number, Timer>();
  private stalled = false;

  now(): number {
    return this.t;
  }
  wall(): number {
    return this.start + this.t;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { id, at: this.t + Math.max(0, ms), fn, stack: this.stalled ? new Error().stack : undefined });
    return id;
  }
  clearTimeout(timer: unknown): void {
    this.timers.delete(timer as number);
  }

  /** Moves time forward without running timers, as a blocked event loop would; the next advance runs the overdue ones. */
  jump(ms: number): void {
    this.t += ms;
  }

  /**
   * Moves time forward, running each timer that falls due and letting its effects settle. Throws
   * ClockStalledError when timers keep falling due at one instant, so time can never pass.
   */
  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    await settle();
    let at = this.t;
    let run = 0;
    try {
      for (;;) {
        let next: Timer | undefined;
        for (const timer of this.timers.values()) {
          if (timer.at <= target && (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id))) next = timer;
        }
        if (!next) break;
        this.timers.delete(next.id);
        this.t = Math.max(this.t, next.at);
        if (this.t !== at) {
          at = this.t;
          run = 0;
          this.stalled = false;
        }
        if (this.stalled && next.stack !== undefined) throw new ClockStalledError(this.t, target, next.stack);
        if (++run >= STALLED_TIMERS) this.stalled = true;
        next.fn();
        await settle();
      }
    } finally {
      this.stalled = false;
    }
    this.t = target;
    await settle();
  }
}

/** A test clock's timers kept falling due at one instant, so it couldn't move on. */
export class ClockStalledError extends Error {
  /** What stalled, in one line. */
  readonly reason: string;
  /** The frames that set the timer that fell due last. */
  readonly setAt: string;

  constructor(
    readonly at: number,
    readonly target: number,
    stack: string,
  ) {
    const reason =
      `the test clock ran ${STALLED_TIMERS} timers at ${Math.round(at * 1000) / 1000} ms without moving on to ` +
      `${Math.round(target * 1000) / 1000} ms, as a timer kept setting another due at once`;
    const setAt = stack.split("\n").slice(2, 10).join("\n");
    super(`${reason}. The last was set\n${setAt}`);
    this.name = "ClockStalledError";
    this.reason = reason;
    this.setAt = setAt;
  }
}
brand(ClockStalledError, "irt.clock-stalled-error");

/** A room stopped: its code threw outside the hooks whose errors are contained, or its state outgrew the limit. */
export class RoomStoppedError extends Error {
  constructor(
    readonly room: string,
    readonly tick: number,
    readonly reason: string,
  ) {
    super(
      `Room ${room} stopped at tick ${tick}:\n${reason}\n` +
        "Other rooms in the room host keep running. If the test expects this, catch it, for example " +
        "`await expect(host.tick()).rejects.toThrow(RoomStoppedError)`.",
    );
    this.name = "RoomStoppedError";
  }
}
brand(RoomStoppedError, "irt.room-stopped-error");

export interface TestHostOptions {
  /** The project rooms belong to. Defaults to "test". */
  project?: string;
  /** The project's settings in place of `config.settings`; a room type's own size in `config.rooms` still wins over rooms.size. */
  settings?: ProjectSettings;
  /**
   * The project's config, the default export of irt.config.ts, which the host doesn't read
   * itself. Its `settings` apply, and each room type's `size`, `maxPlayers`, `retention` and `joinCode` apply
   * to the host's type of the same name: the definition's from `type`, and each of `types`.
   */
  config?: { settings?: ProjectSettings; rooms?: Record<string, string | RoomTypeSettings | LobbyRoom> };
  /**
   * The definition's room type in `config.rooms`, whose settings it takes, and which lobbies,
   * handoffs, and clients and requests naming no type reach. Defaults to "default".
   */
  type?: string;
  /**
   * The wall-clock time the host's clock starts at, in milliseconds since the epoch, as room.now()
   * reads it. Defaults to the real time when the host is created, so room state moved to another
   * host made later wakes with the time between them as `elapsed`.
   */
  startAt?: number;
  /**
   * The build's other room types by name, beside the definition, which is the type `type` names,
   * such as the room a lobby hands off to: a definition, `{ room, size?, maxPlayers?, retention?, joinCode? }`,
   * or a lobby or party type.
   */
  types?: Record<string, RoomDefinition<any, any, any, any> | (RoomTypeSettings & { room: RoomDefinition<any, any, any, any> }) | LobbyRoom>;
  /** Room code's `env`, the project's secrets by name. Empty when left out. */
  env?: Record<string, string>;
  /**
   * Seeds `Math.random()` in room code, as `irt simulate`'s seed does, so a run that failed can be
   * run again exactly. Unseeded when left out.
   */
  seed?: number;
}

/**
 * A lobby or party type, as irt.config.ts declares one, which a test host runs as IRT does: with
 * no room code.
 */
export type LobbyRoom = { lobby: LobbySettings; retention?: Retention } | { party: PartySettings; retention?: Retention };

/** @internal A native room type of any kind, which only the native room core's own tests run. */
export type NativeRoom = NativeRoomType & RoomTypeSettings;

/** @internal What a native type stands for where the test host reads a definition: its schema and tick rate. */
export function standIn(def: RoomDefinition<any, any, any, any> | NativeRoom): RoomDefinition<any, any, any, any> {
  return isNative(def) ? ({ schema: def.schema ?? defineSchema({}), tickRate: def.tickRate ?? 20 } as RoomDefinition<any, any, any, any>) : def;
}

function isNative(t: object): t is NativeRoom {
  return (t as { native?: unknown }).native === true;
}

/** A lobby or party type as the native type it runs as; anything else as it is. */
function lobbyType<T extends object>(t: T | LobbyRoom, at: string): T | NativeRoom {
  if ("native" in t) throw new Error(`${at} is { native: true, ... }; a room type is a definition, a lobby as { lobby: {...} } or a party as { party: {...} }`);
  const kind = "lobby" in t ? "lobby" : "party" in t ? "party" : undefined;
  if (!kind) return t as T;
  const { size, lobby } = resolveLobbyType(kind, (t as Record<string, unknown>)[kind], `${at}.${kind}`);
  const retention = (t as LobbyRoom).retention;
  return { native: true, size, ...(retention !== undefined && { retention }), lobby };
}

/**
 * Runs a room definition, or a lobby or party type, in process with no network: a room host, the
 * router and storage it talks to, and test clients that use @irtio/client. Time moves only
 * through `tick` and `advance`.
 */
export function createTestHost(def: LobbyRoom, opts?: TestHostOptions): TestHost;
export function createTestHost<S extends Kind<any>, P extends Kind<any>, D extends object, C extends Calls<any>>(def: RoomDefinition<S, P, D, C>, opts?: TestHostOptions): TestHost<S, P, D, C>;
export function createTestHost<S extends Kind<any>, P extends Kind<any>, D extends object, C extends Calls<any>>(
  def: RoomDefinition<S, P, D, C> | LobbyRoom,
  opts: TestHostOptions = {},
): TestHost<S, P, D, C> {
  const types: NativeTestHostOptions["types"] = Object.fromEntries(
    Object.entries(opts.types ?? {}).map(([name, t]) => [name, lobbyType<RoomDefinition<any, any, any, any> | LocalRoomType>(t as LocalRoomType | LobbyRoom, `types.${name}`)]),
  );
  return nativeTestHost(lobbyType(def, "the room type") as RoomDefinition<S, P, D, C>, { ...opts, types });
}

/** @internal Test host options whose types may be native types of any kind. */
export type NativeTestHostOptions = Omit<TestHostOptions, "types"> & { types?: Record<string, RoomDefinition<any, any, any, any> | LocalRoomType> };

/**
 * @internal A test host that also runs native types of any kind, `{ native: true, schema?,
 * tickRate?, lobby?, size? }`, for the native room core's own tests, which tenants can't declare.
 */
export function nativeTestHost(def: NativeRoom, opts?: NativeTestHostOptions): TestHost;
export function nativeTestHost<S extends Kind<any>, P extends Kind<any>, D extends object, C extends Calls<any>>(def: RoomDefinition<S, P, D, C>, opts?: NativeTestHostOptions): TestHost<S, P, D, C>;
export function nativeTestHost<S extends Kind<any>, P extends Kind<any>, D extends object, C extends Calls<any>>(
  def: RoomDefinition<S, P, D, C> | NativeRoom,
  opts: NativeTestHostOptions = {},
): TestHost<S, P, D, C> {
  if (opts.type !== undefined) {
    if (!opts.config) throw new Error(`type ${JSON.stringify(opts.type)} names a room type in config.rooms; pass config too`);
    const known = Object.keys(opts.config.rooms ?? { [DEFAULT_ROOM_TYPE]: "" });
    if (!known.includes(opts.type)) throw new Error(`config has no room type ${JSON.stringify(opts.type)}; its types are ${known.join(", ")}`);
  }
  const configured = (name: string): RoomTypeSettings => {
    const t = opts.config?.rooms?.[name];
    if (typeof t !== "object") return {};
    const settings = t as RoomTypeSettings;
    return Object.fromEntries((["size", "maxPlayers", "retention", "joinCode"] as const).filter((k) => settings[k] !== undefined).map((k) => [k, settings[k]]));
  };
  const own = opts.type ?? DEFAULT_ROOM_TYPE;
  const entry = (name: string, t: RoomDefinition<any, any, any, any> | LocalRoomType): LocalRoomType =>
    "room" in t || isNative(t) ? { ...configured(name), ...(t as LocalRoomType) } : { ...configured(name), room: t };
  const types: Record<string, LocalRoomType> = { [own]: entry(own, def) };
  for (const [name, t] of Object.entries(opts.types ?? {})) types[name] = entry(name, t);
  return new TestHost(standIn(def), opts.project ?? "test", opts.settings ?? opts.config?.settings, opts.startAt, undefined, types, own, opts.env, opts.seed);
}

/** A test host with one room, "room". */
export function testRoom(def: LobbyRoom, opts?: TestHostOptions): TestRoom;
export function testRoom<S extends Kind<any>, P extends Kind<any>, D extends object, C extends Calls<any>>(def: RoomDefinition<S, P, D, C>, opts?: TestHostOptions): TestRoom<S, P, D, C>;
export function testRoom<S extends Kind<any>, P extends Kind<any>, D extends object, C extends Calls<any>>(
  def: RoomDefinition<S, P, D, C> | LobbyRoom,
  opts: TestHostOptions = {},
): TestRoom<S, P, D, C> {
  return createTestHost(def as RoomDefinition<S, P, D, C>, opts).room("room");
}

/**
 * @internal Uniform numbers in [0, 1) from `seed`, one stream for each `stream`: room code's is
 * -2, in a test host and in `irt simulate` alike.
 */
export function seededRandom(seed: number, stream: number): () => number {
  let s = (Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(stream + 1, 0xc2b2ae35)) >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** @internal testRoom for native types of any kind; see nativeTestHost. */
export function nativeTestRoom(def: NativeRoom, opts?: NativeTestHostOptions): TestRoom {
  return nativeTestHost(def, opts).room("room");
}

/**
 * The TestRoom that testRoom(room) returns, for typing test helpers: `TestRoomOf<typeof room>`.
 * Writing out `TestRoom<...>` needs every type parameter, the calls among them, since Room is
 * invariant in its state kinds.
 */
export type TestRoomOf<R> = R extends RoomDefinition<infer S, infer P, infer D, infer C> ? TestRoom<S, P, D, C> : never;

/** The TestClient that connecting to a test room of `room` gives: `TestClientOf<typeof room>`. */
export type TestClientOf<R> = R extends RoomDefinition<infer S, infer P, any, infer C> ? TestClient<S, P, C> : never;

export class TestHost<S extends Kind<any> = Kind, P extends Kind<any> = Kind, D extends object = Record<string, any>, C extends Calls<any> = Calls> {
  readonly clock: TestClock;
  readonly storage = new MemoryStorage();
  readonly parent: LocalParent;
  private readonly rooms = new Map<string, TestRoom<S, P, D, C>>();
  private readonly reported = new Set<object>();
  /** @internal Whether the room host runs in another process, with a stepper of its own. */
  readonly external: boolean;
  private readonly hostHold: Hold;

  constructor(
    readonly def: RoomDefinition<S, P, D, C>,
    readonly project: string,
    settings?: ProjectSettings,
    startAt?: number,
    /** @internal A room host in another process, which runs on `clock`'s time rather than test time. */
    external?: { clock: TestClock; host: LocalParentOptions["host"] },
    types?: NativeTestHostOptions["types"],
    /** The definition's type, which clients and requests naming none get. */
    readonly type = DEFAULT_ROOM_TYPE,
    /** Room code's `env`; empty when left out. */
    env: Record<string, string> = {},
    /** Seeds room code's `Math.random()`. */
    seed?: number,
  ) {
    this.clock = external?.clock ?? new TestClock(startAt);
    this.external = external !== undefined;
    this.hostHold = new Hold(this.clock);
    const rooms: Record<string, RoomDefinition<any, any, any, any> | LocalRoomType> = { [type]: def, ...types };
    // So that checkDeterminism can see the room's steps; copies, so the caller's definitions are left as they are.
    for (const [name, t] of Object.entries(rooms)) {
      if (isNative(t)) continue;
      if ("room" in t) {
        if (t.room?.stepper) rooms[name] = { ...t, room: { ...t.room, stepper: tapStepper(t.room.stepper) } };
      } else if (t.stepper) rooms[name] = { ...t, stepper: tapStepper(t.stepper) };
    }
    this.parent = new LocalParent({
      rooms,
      storage: this.storage,
      signingKeys: ["irt-testing-key"],
      guestKey: "irt-testing-guest-key",
      clock: this.clock,
      build: "test",
      settings,
      host: external?.host,
      hostClock: external ? undefined : { ...this.hostHold.view(), defer: (fn) => this.hostHold.defer(fn), ...(seed !== undefined && { random: seededRandom(seed, -2) }) },
      env,
    });
  }

  /** Each room type's schema by name, which test clients connect and follow handoffs with. */
  schemas(): Record<string, Schema<any, any, any>> {
    return Object.fromEntries([...this.parent.types].map(([name, t]) => [name, t.native ? this.parent.schemaOf(name) : t.room.schema]).filter(([, schema]) => schema !== undefined));
  }

  /** The room's ticks per second; 0 for a room without ticks. */
  get tickRate(): number {
    return this.def.tickRate ?? 0;
  }

  /** A handle on a room of this host. The room starts when a client connects or `start` is called. */
  room(id: string): TestRoom<S, P, D, C> {
    let r = this.rooms.get(id);
    if (!r) this.rooms.set(id, (r = new TestRoom<S, P, D, C>(this, id)));
    return r;
  }

  /**
   * Creates a room as `createRoom` from @irtio/client does, with the project's settings applied.
   * Connect to it with `room(id).connect()`. Rejects with an IrtError whose code is the HTTP
   * status the router would answer, such as 403 when `players.createRooms` is off.
   */
  async createRoom(opts: { id?: string; type?: string; public?: boolean; joinCode?: boolean; code?: string; meta?: unknown; maxPlayers?: number; creator?: string } = {}): Promise<{ id: string; joinCode: string | null }> {
    return this.local(() => this.parent.createRoom(this.project, { ...opts, type: opts.type ?? this.type }));
  }

  /** Returns the room ID for a join code, in any case, as `joinByCode` does. Rejects with code 404 for an unknown one. */
  async joinByCode(code: string): Promise<string> {
    const id = this.local(() => this.parent.roomForCode(this.project, code));
    if (!id) throw new IrtError(404, `no room in project ${this.project} has the join code ${JSON.stringify(code)}`);
    return id;
  }

  /**
   * Joins any public room with space, or creates one, as `quickJoin` from @irtio/client does, and
   * holds its slot for 10 seconds. Connect with `room(id).connect()`. Rejects with code 403 when
   * `players.quickJoin` is off. A room that has banned the network of `address`, 127.0.0.1 by
   * default, isn't picked.
   */
  async quickJoin(opts: { type?: string; meta?: Record<string, unknown>; maxPlayers?: number; address?: string } = {}): Promise<{ id: string; joinCode: string | null }> {
    const { address, ...rest } = opts;
    return this.local(() => this.parent.quickJoin(this.project, { ...rest, type: opts.type ?? this.type, network: localNetwork(address) }));
  }

  /** Lists the project's active public rooms, as `listPublic` does. */
  async listPublic(): Promise<{ id: string; players: number; maxPlayers: number; type: string; meta: unknown }[]> {
    return this.local(() => this.parent.publicRooms(this.project));
  }

  /**
   * Runs a data service operation, as the server API by default, such as
   * `{ op: "player.get", player: "ada", key: "save" }`, and resolves with the reply.
   */
  async query(op: DataOp, caller: DataCaller = { kind: "server" }): Promise<DataReply> {
    return this.parent.query(this.project, caller, JSON.parse(JSON.stringify(op)));
  }

  /** A player's data as the server API reads and writes it, to seed it before a test and assert on it after. Nothing is cached. */
  playerData(player: string): PlayerData {
    return new PlayerData(this.serverQuery, () => player);
  }

  /** A collection as the server API reads and writes it. */
  collection(name: string): Collection {
    return new Collection(this.serverQuery, name);
  }

  /** A leaderboard as the server API reads and writes it. */
  leaderboard(name: string): Leaderboard {
    return new Leaderboard(this.serverQuery, name);
  }

  /**
   * The client SDK's data calls with no room connection, as `dataClient` from @irtio/client makes
   * them: as `player` with a token, or as a new guest without one.
   */
  dataClient(opts: { player?: string } = {}): DataClient {
    const token = opts.player ? this.parent.token(this.project, opts.player) : undefined;
    // fetch is a hook DataOptions leaves out of its type, for tests.
    return new DataClient(memoryProject(this.project), { token, fetch: memoryFetch(this.parent) } as DataOptions);
  }

  private readonly serverQuery = async (op: DataOp): Promise<unknown> => replyResult(await this.query(op));

  private local<T>(fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      if (e instanceof LocalError) throw new IrtError(e.status, e.message);
      throw e;
    }
  }

  /**
   * Runs `n` ticks of the room's tick rate, by moving the clock `n / tickRate` seconds. Each
   * running room runs exactly `n` ticks, and `room.tick` grows by `n`. Throws RoomStoppedError if
   * a room's code threw, and an Error for a room without ticks, whose clock moves with `advance`.
   */
  async tick(n = 1): Promise<void> {
    if (this.tickRate === 0) throw new Error("the room has no tickRate, so it has no ticks to run; move the clock with advance(ms), or wait for what's pending with settle()");
    await this.advance((n * 1000) / this.tickRate);
  }

  /** @internal One step of settle(): a tick, or SETTLE_STEP ms in a room without ticks. */
  async step(): Promise<void> {
    await (this.tickRate > 0 ? this.tick() : this.advance(SETTLE_STEP));
  }

  /** Moves the clock forward. Throws RoomStoppedError if a room's code threw meanwhile. */
  async advance(ms: number): Promise<void> {
    await this.clock.advance(ms);
    this.check();
  }

  /**
   * Stalls the room host for `ms`, as a blocked event loop would: its timers and the messages
   * sent to it wait, then run late. Each room then runs up to 4 late ticks and skips the rest,
   * so its tick falls behind the clock. Clients and the router keep running.
   */
  stall(ms: number): void {
    if (this.external) throw new Error("a room host in another process runs in real time, which can't stall");
    this.hostHold.hold(ms);
  }

  /**
   * Crashes the room host. Its rooms restart in a new one from the room state the parent holds,
   * and their clients reconnect on the next tick or advance.
   */
  async crash(): Promise<void> {
    for (const r of this.rooms.values()) for (const c of r.clients) c.lost();
    this.parent.restartHost();
    await settle();
    this.check();
  }

  /** @internal */
  check(): void {
    for (const r of this.rooms.values()) {
      const stop = this.parent.stopped(this.project, r.id);
      if (!stop || this.reported.has(stop)) continue;
      this.reported.add(stop);
      throw new RoomStoppedError(`${this.project}/${r.id}`, stop.tick, stop.reason);
    }
  }

  /**
   * What the clients of this host's rooms wait on, one line each; a client a handoff connected is
   * its new room's.
   * @internal
   */
  unsettled(): string[] {
    const lines: string[] = [];
    for (const r of this.rooms.values()) {
      for (const c of r.clients) {
        const { calls, writes } = c.client.unsettled;
        if (calls.length > 0) lines.push(`${c.label} waits for the reply to ${calls.map((name) => `call ${name}`).join(", ")}`);
        if (writes) lines.push(`${c.label} has owner writes to send`);
      }
    }
    lines.push(...this.onTheWire());
    return lines;
  }

  /**
   * What test clients' simulated links still carry: messages on their way to the room, and the
   * room's answer to the last that arrived, which is what it sends any client within a step.
   */
  private onTheWire(): string[] {
    const wired = [...this.rooms.values()].flatMap((r) => r.clients).filter((c) => c.wireState);
    const now = this.clock.now();
    const step = this.tickRate > 0 ? 1000 / this.tickRate : SETTLE_STEP;
    const lastUp = Math.max(-Infinity, ...wired.map((c) => c.wireState!.lastUp));
    const lines: string[] = [];
    for (const c of wired) {
      const w = c.wireState!;
      if (w.up > 0) lines.push(`${c.label} has ${w.up} message${w.up === 1 ? "" : "s"} on the way to the room`);
      else if (w.lastUp === lastUp && now <= lastUp + step) lines.push(`${c.label}'s last message reached the room, which hasn't answered yet`);
      else if (w.down[0] !== undefined && w.down[0] <= lastUp + step) lines.push(`${c.label} waits for the room's answer on the way back`);
    }
    return lines;
  }

  /** @internal */
  runtime(id: string): RoomRuntime | undefined {
    return this.parent.host.room(this.project, id);
  }
}

/**
 * A handoff that moved a test client's player: the new room's ID, URL and type, and the test
 * client connected to it, or the error that kept the player where it was.
 */
export type TestHandoff =
  | {
      room: string;
      url: string;
      type: string;
      client: TestClient<any, any, any>;
      error?: undefined;
      /** The client, typed for `schema`. Throws an Error when the room's schema hash isn't `schema`'s. */
      as<S extends Kind<any>, P extends Kind<any>, C extends Calls<any>>(schema: Schema<S, P, C>): TestClient<S, P, C>;
    }
  | {
      room: string;
      url: string;
      type: string;
      client?: undefined;
      error: IrtError;
      /** Throws `error`, since no client connected. */
      as(schema: Schema<any, any, any>): never;
    };

export interface ConnectOptions {
  /** The player ID. Without one, the client joins as a guest. */
  player?: string;
  /** The `meta` claim of the player's token, passed to onJoin as `connection.meta`. */
  meta?: unknown;
  /** Delays and drops messages between this client and the room, as `simulateNetwork` does, on the test clock. */
  network?: NetworkConditions;
  /**
   * The client's IP address, which its `connection.network` is made from as the router makes
   * it: one for an IPv4 address or an IPv6 /64. Clients share 127.0.0.1 when left out, as
   * clients on one machine share an address.
   */
  address?: string;
  /** Uniform in [0, 1), for the network's jitter and loss and the client's reconnect backoff. Defaults to Math.random. */
  random?: () => number;
  /** The room type the client expects, of the host's `types`; the `default` type when left out. */
  type?: string;
  /**
   * Connects with `schemas` in place of one schema, as a page that doesn't know the room's type
   * does; `type` then picks the type a room created by connecting gets.
   */
  schemas?: Readonly<Record<string, Schema<any, any, any>>>;
  /**
   * How fast the client's clock runs against the room's, such as 1.0001 for one that gains
   * 0.1 ms a second, as clocks on different machines drift apart. 1 when left out.
   */
  clockRate?: number;
}

export class TestRoom<S extends Kind<any> = Kind, P extends Kind<any> = Kind, D extends object = Record<string, any>, C extends Calls<any> = Calls> {
  readonly clients: TestClient<S, P, C>[] = [];

  /** @internal */
  constructor(
    readonly host: TestHost<S, P, D, C>,
    readonly id: string,
  ) {}

  private get name(): string {
    return `${this.host.project}/${this.id}`;
  }

  get status(): RoomStatus | "not created" {
    return this.host.parent.status(this.host.project, this.id) ?? "not created";
  }

  /** The running room, to read and write its entities and state from the test. */
  get live(): Room<S, P, D> {
    const rt = this.host.runtime(this.id);
    if (!rt || this.status !== "active") {
      throw new Error(`Room ${this.name} isn't running; its status is ${this.status}. Connect a client or call room.wake() first.`);
    }
    return rt as unknown as Room<S, P, D>;
  }

  /** The room state the parent holds for the room, decoded: what a wake would start from. */
  stored(): RoomState {
    const { base, log } = this.host.storage.load(this.host.project, this.id);
    if (base.length === 0 && log.length === 0) throw new Error(`Room ${this.name} has no stored room state yet`);
    return decodeRoomState(base, log);
  }

  /** The IDs of the room's replays, oldest first, including one still recording. */
  replays(): string[] {
    return this.host.storage.listReplays(this.host.project, this.id, "replays");
  }

  /** The IDs of the room's clips, oldest first. */
  clips(): string[] {
    return this.host.storage.listReplays(this.host.project, this.id, "clips");
  }

  /**
   * Loads a replay, as recorded so far, with @irtio/client/replay, at its first tick. Its kinds
   * are the room definition's own where they match.
   */
  replay(id: string): Replay {
    return this.load("replays", id);
  }

  /** Loads a clip, at the first tick it keeps. */
  clip(id: string): Replay {
    return this.load("clips", id);
  }

  /**
   * Downloads a clip as a player would, with `loadClip` from @irtio/client/replay through the
   * router's client HTTP API: as `player` with a token, else as a guest. Rejects with an
   * IrtError with status 404 when the room didn't share the clip.
   */
  loadClip(id: string, opts: { player?: string } = {}): Promise<Replay> {
    const { project, parent } = this.host;
    const token = opts.player ? parent.token(project, opts.player) : undefined;
    // The parent writes a clip as the room makes it, so a 404 is final.
    // fetch, wait and clock are hooks ClipSource and ReplayOptions leave out of their types, for tests.
    const source = { room: memoryRoom(project, this.id), clip: id, token, fetch: memoryFetch(parent), wait: async () => {} } as ClipSource;
    return loadClip(source, { schema: this.host.def.schema, clock: this.host.clock } as ReplayOptions);
  }

  private load(kind: ReplayKind, id: string): Replay {
    const bytes = this.host.storage.readReplay(this.host.project, this.id, kind, id);
    if (!bytes) {
      const have = this.host.storage.listReplays(this.host.project, this.id, kind);
      throw new Error(`Room ${this.name} has no ${kind === "replays" ? "replay" : "clip"} ${JSON.stringify(id)}; it has ${have.length ? have.join(", ") : "none"}`);
    }
    return loadReplay(bytes, { schema: this.host.def.schema, clock: this.host.clock } as ReplayOptions);
  }

  /** Starts or wakes the room with no connection, as a server API call would. */
  async wake(): Promise<void> {
    this.host.parent.wake(this.host.project, this.id, this.host.type);
    await settle();
    this.host.check();
    if (this.status !== "active") throw new Error(`Room ${this.name} didn't become active after wake; its status is ${this.status}`);
  }

  /**
   * Sends an HTTP request to the room's `fetch` and resolves with its response, as the server
   * API's `/projects/{p}/rooms/{id}/fetch/*` does, waking the room first if it isn't running. A
   * string URL is a path below `/fetch`, such as `"/scores?top=10"`; a Request's path and query
   * are taken the same way. A fetch that throws gives a 500, as the server API does.
   */
  async fetch(input: Request | string, init?: RequestInit): Promise<Response> {
    const request = new Request(new URL(typeof input === "string" ? input : input.url, "https://room.invalid"), typeof input === "string" ? init : input);
    const url = new URL(request.url);
    const body = request.body ? Buffer.from(await request.arrayBuffer()).toString("base64") : null;
    const headers: [string, string][] = [];
    request.headers.forEach((value, name) => headers.push([name, value]));
    if (this.status !== "active") await this.wake();
    const call = { type: "fetch", method: request.method, path: url.pathname, query: url.search.slice(1), headers, body };
    const reply = this.host.parent.api(this.host.project, this.id, call);
    await settle();
    const { ok, result } = await reply;
    this.host.check();
    if (!ok) throw new Error(`Request to room ${this.name} failed: ${typeof result === "string" ? result : JSON.stringify(result)}`);
    const r = result as { status: number; headers: [string, string][]; body: string };
    const bytes = Buffer.from(r.body, "base64");
    return new Response(r.status === 204 || r.status === 304 || bytes.length === 0 ? null : bytes, { status: r.status, headers: r.headers });
  }

  /**
   * Hibernates the room now. Clients still connected are closed with 4011 and don't reconnect by
   * themselves. Waits up to 10 seconds of real time for async leave hooks and `onHibernate`, which
   * may wait on real I/O such as a `fetch`; the test clock doesn't move meanwhile.
   */
  async hibernate(): Promise<void> {
    if (this.status !== "active") throw new Error(`Room ${this.name} can't hibernate; its status is ${this.status}`);
    this.host.parent.hibernate(this.host.project, this.id);
    await settle();
    const deadline = Date.now() + HIBERNATE_WAIT;
    while ((this.status as RoomStatus | "not created") === "hibernating" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await settle();
    }
    this.host.check();
    const after = this.status as RoomStatus | "not created";
    if (after === "hibernating") {
      throw new Error(
        `Room ${this.name} is still hibernating after ${HIBERNATE_WAIT / 1000} s: its onLeave, onPlayerLeave or onHibernate, or a fetch that asked to hibernate, hasn't finished`,
      );
    }
    if (after !== "hibernated") {
      throw new Error(`Room ${this.name} didn't hibernate; its status is ${after}`);
    }
  }

  /**
   * Deletes the room for its retention now, as IRT does once it has stayed hibernated past its
   * retention, hibernating it first if it's active. The room's `status` becomes "not created",
   * and the next room created with its ID gets `previous` in onCreate.
   */
  async expire(): Promise<void> {
    if (this.status === "active") await this.hibernate();
    if (this.host.parent.expire(this.host.project, this.id)) return;
    if (this.status === "not created") throw new Error(`Room ${this.name} doesn't exist, so it can't be deleted for its retention`);
    throw new Error(`Room ${this.name} can't be deleted for its retention while it sleeps with its connections held, as IRT never does; its status is ${this.status}`);
  }

  /**
   * Ticks until nothing is pending: every call in flight from the host's test clients has its
   * reply or error, their owner writes have been sent and applied, and they hold the state that
   * followed. It runs at least one tick, and ends with a tick that began with nothing pending; in
   * a room without ticks, each step moves the clock 50 ms instead. Given `pending`, such as a
   * call, it waits for that too and resolves or rejects as it does, so a call that fails isn't
   * left unhandled while the clock moves. Throws after 100 steps, naming what is still pending.
   */
  async settle(): Promise<void>;
  async settle<T>(pending: Promise<T>): Promise<T>;
  async settle<T>(pending?: Promise<T>): Promise<T | undefined> {
    let done = pending === undefined;
    pending?.then(
      () => (done = true),
      () => (done = true),
    );
    for (let ticks = 0; ; ticks++) {
      const left = this.host.unsettled();
      if (!done) left.push("the promise passed to settle() hasn't settled");
      if (ticks === SETTLE_TICKS) {
        throw new Error(
          `settle() ran ${SETTLE_TICKS} ticks and these are still pending:\n${left.map((l) => `  ${l}`).join("\n")}\n` +
            "A call whose handler never returns, or a promise that waits on something else, keeps the room from settling; move the clock with host.tick() or host.advance() instead.",
        );
      }
      await this.host.step();
      if (left.length === 0) return pending;
    }
  }

  /**
   * Runs `ticks` ticks, stepping each client's prediction world with the same inputs as the room,
   * and rejects with a DeterminismError at the first field that differs of a root, or of an
   * entity the stepper's `attached` lists, naming the likely cause. A prediction a client runs
   * is stopped first, since the check sends the client's inputs itself.
   */
  async checkDeterminism<I>(opts: DeterminismOptions<I, TestClient<S, P, C>, RoomClient<S, P, C>>): Promise<void> {
    const host = this.host;
    await checkDeterminism(
      {
        stepper: host.def.stepper,
        tickRate: host.tickRate,
        external: host.external,
        entities: () => this.live.entities,
        tick: () => this.live.tick,
        step: () => host.tick(),
        settle: () => this.settle(),
      },
      { ...opts, find: opts.find as (room: RoomClient<any, any, any>) => Entity | readonly (Entity | undefined)[] | undefined, clients: opts.clients.map((c) => ({ client: c.client, label: c.label })) },
    );
  }

  /**
   * Connects a test client and moves the clock until it holds its first state update, which a
   * running room sends once onJoin has run. Rejects with an IrtError carrying the close code
   * when the room refuses the connection, as `connect` from @irtio/client does.
   */
  async connect(opts: ConnectOptions = {}): Promise<TestClient<S, P, C>> {
    const c = new TestClient<S, P, C>(this, opts);
    this.clients.push(c);
    await c.untilReady();
    return c;
  }

  private get open(): TestClient<S, P, C>[] {
    return this.clients.filter((c) => c.client.readyState === "open");
  }

  /**
   * Asserts that no open client of this room holds an entity its connection's interest excludes
   * now, with every interest function called afresh. Passes for a room without interest.
   */
  expectNoVisibilityLeaks(): void {
    const rt = this.live as unknown as RoomRuntime;
    const view = roomView(rt);
    const found = this.open.flatMap((c) => leaks(c.client, view).map((e) => `  ${c.label} sees ${e.kind} ${e.id}`));
    if (found.length === 0) return;
    throw new Error(`Expected no client of room ${this.name} to see what its interest excludes at tick ${rt.tick}, but:\n${found.join("\n")}`);
  }

  /**
   * Asserts that every open client of this room holds what the room sends its connection now:
   * the shared state, its private state, and the fields of every entity it's sent. Call it after
   * `settle()`, so owner writes have been applied or corrected.
   */
  expectConverged(): void {
    const rt = this.live as unknown as RoomRuntime;
    const view = roomView(rt);
    const found: string[] = [];
    for (const c of this.open) {
      const { problems, entities } = viewDifferences(c.client, view);
      if (problems.length === 0) continue;
      const behind = c.client.tick === rt.tick ? "" : `, holding tick ${c.client.tick}`;
      found.push(`  ${c.label}${behind}: ${problems.join("; ")}`, ...entities.slice(0, 5).map((e) => `    ${describeEntity(e)}`));
    }
    if (found.length === 0) return;
    throw new Error(`Expected every client of room ${this.name} to hold what the room sends it at tick ${rt.tick}, but:\n${found.join("\n")}`);
  }

  /**
   * Asserts that the room never sent one of this room's clients more than `bytesPerTick` bytes in
   * one tick, or in one 50 ms tick of a 20 Hz clock in a room without ticks, leaving out full
   * state updates, which joining and reconnecting send once.
   */
  expectUnderBandwidth(bytesPerTick: number): void {
    const over = this.clients.filter((c) => (c.peakTickBytes?.bytes ?? 0) > bytesPerTick);
    if (over.length === 0) return;
    const lines = over.map((c) => `  ${c.label} was sent ${c.peakTickBytes!.bytes} bytes at tick ${c.peakTickBytes!.tick}`);
    throw new Error(`Expected the room ${this.name} to send each client at most ${bytesPerTick} bytes a tick, but:\n${lines.join("\n")}`);
  }

  /**
   * Settles a call and asserts that the room rejected it, with an error whose message contains
   * `message` or matches it. Resolves with the error. Throws as `settle()` does when the call
   * never gets a reply.
   */
  async expectRejected(call: Promise<unknown>, message?: string | RegExp): Promise<Error> {
    let outcome: { value: unknown } | { error: unknown } | undefined;
    const done = call.then(
      (value) => void (outcome = { value }),
      (error) => void (outcome = { error }),
    );
    await this.settle(done);
    if (!outcome || "value" in outcome) {
      throw new Error(`Expected the call to room ${this.name} to be rejected, but it resolved with ${JSON.stringify(outcome && "value" in outcome ? outcome.value : undefined)}`);
    }
    const error = outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
    const fits = message === undefined || (typeof message === "string" ? error.message.includes(message) : message.test(error.message));
    if (!fits) throw new Error(`Expected the call to room ${this.name} to be rejected with ${String(message)}, but it was rejected with: ${error.message}`);
    return error;
  }
}

function describeEntity(e: EntityValues): string {
  return `${e.kind} ${e.id}: the room has ${JSON.stringify(e.room)}, the client ${JSON.stringify(e.client)}`;
}

/** A client of a test room, using @irtio/client over an in-memory transport. */
export class TestClient<S extends Kind<any> = Kind, P extends Kind<any> = Kind, C extends Calls<any> = Calls> {
  readonly client: ReadyRoomClient<S, P, C>;
  /**
   * `from` is the sender's player ID in a native room, "" from the server API, and undefined from
   * room code. `tick` is the client's tick when it arrived, 0 in a room without ticks.
   */
  readonly messages: { message: unknown; unreliable: boolean; from?: string; tick: number }[] = [];
  /** Corrections from the room to this client's owner writes, in the order they arrived. */
  readonly corrections: { tick: number; kind: string; id: number; fields: string[] }[] = [];
  /** The close code of the connection, once it ended for good. */
  closedWith: number | undefined;
  /** The close reason the connection ended with, such as `room.kick`'s; "" for none. */
  closedReason: string | undefined;
  /** How many times the client reconnected and was resynced. */
  reconnects = 0;
  /**
   * The handoffs that moved this client's player, in order: each new room's ID and type, with
   * the test client connected to it, which is also in that room's `clients`, or the error that
   * kept it here.
   */
  readonly handoffs: TestHandoff[] = [];
  /** The test clients this client's handoffs connected, by their RoomClient. */
  private readonly followers = new WeakMap<RoomClient<any, any, any>, TestClient<any, any, any>>();
  /** The client's connection events in order, such as "waking", "reconnecting 4008", "open" after a reconnect, "close 4006". */
  readonly events: string[] = [];
  /** Bytes the room sent this client and the client sent the room, as the room's end of the network sees them. */
  bytesReceived = 0;
  bytesSent = 0;
  /**
   * Each input the room took in from this client, once however often it was repeated, with the
   * room's last run tick when it arrived: one for a tick no later than `arrived` came too late.
   */
  readonly inputs: { seq: number; tick: number; arrived: number }[] = [];
  private lastInput = 0;
  private backgrounded = false;
  private suspendedUntil = -Infinity;
  private readonly traffic: TickBytes;
  private transport: { drop(): void } | undefined;
  /** The reliable messages on this client's simulated link now, or undefined without `network`. */
  private wire: Wire | undefined;
  private readonly hold: Hold;
  /** `reconnects` when the connection was last lost. */
  private reconnectsAtLoss: number | undefined;
  private readonly room: TestRoom<S, P, any, C>;
  private readonly wanted: string;

  /**
   * @internal A handoff's client is `followed`: it connects with the type, token and schema the
   * client it follows chose, and the rest of `opts` that client was made with.
   */
  constructor(room: TestRoom<S, P, any, C>, opts: ConnectOptions, followed?: DevConnectInit<S, P, C>) {
    this.room = room;
    this.wanted = opts.player ?? "a guest";
    const host = room.host;
    this.traffic = new TickBytes(host.clock);
    const token = followed ? followed.token : opts.player ? host.parent.token(host.project, opts.player, opts.meta === undefined ? {} : { meta: opts.meta }) : undefined;
    // Tests get a TestClient only once it is ready.
    const memoryDial = async () => {
      const pair = memoryPair(
        host.parent,
        localNetwork(opts.address),
        (data) => {
          this.bytesReceived += data.length;
          this.traffic.add(host.runtime(room.id), data);
        },
        (data) => {
          this.bytesSent += data.length;
          this.tookIn(data);
        },
      );
      this.transport = pair;
      return opts.network ? tapRoomEnd(pair.transport, this.wire!, host.clock) : pair.transport;
    };
    const type = followed ? (followed.type ?? DEFAULT_ROOM_TYPE) : (opts.type ?? host.type);
    this.hold = new Hold(host.clock);
    const init: DevConnectInit<S, P, C> = {
      ...(followed ? { type, schema: followed.schema } : opts.schemas ? { type: opts.type, schemas: opts.schemas } : { type, schema: type === host.type ? host.def.schema : host.schemas()[type] }),
      token,
      targets: host.schemas(),
      clock: this.hold.view({ rate: opts.clockRate, throttles: true }),
      fetch: memoryFetch(host.parent),
      random: opts.random,
      dial: opts.network
        ? tapClientEnd(heldDelivery(simulateNetwork(opts.network, { dial: memoryDial, clock: host.clock, random: opts.random, allowRemote: true }), this.hold), (w) => (this.wire = w))
        : memoryDial,
      follow: (url, next) => {
        const to = host.room(decodeURIComponent(new URL(url).pathname.split("/").at(-1)!));
        const c = new TestClient<any, any, any>(to as TestRoom<any, any, any, any>, { ...opts, type: undefined }, next);
        this.followers.set(c.client, c);
        return c.client;
      },
    };
    this.client = new RoomClient<S, P, C>(memoryRoom(host.project, room.id), init) as ReadyRoomClient<S, P, C>;
    // A call is answered only while the test moves the clock, before the test's next line can
    // handle a failure, as when it settles another call first, so a rejection isn't reported as
    // unhandled. Awaiting the call still throws.
    const calls = this.client.calls;
    Object.defineProperty(this.client, "calls", {
      value: new Proxy(calls, {
        get: (target, name) => {
          const call: unknown = Reflect.get(target, name);
          if (typeof call !== "function") return call;
          return (...args: unknown[]) => {
            const pending = call(...args) as Promise<unknown>;
            pending.catch(() => {});
            return pending;
          };
        },
      }),
    });
    this.client.addEventListener("message", (e) => this.messages.push({ message: e.data, unreliable: e.unreliable, from: e.from, tick: this.client.tick }));
    for (const kind of this.client.schema.kinds) {
      this.client.entities.onCorrect(kind, (e, fields) => this.corrections.push({ tick: this.client.tick, kind: kind.name, id: e.id, fields: [...fields] }));
    }
    this.client.addEventListener("handoff", ({ detail: h }) => {
      const client = h.client && this.followers.get(h.client);
      // Listed in its new room once the room took it, as a test's own connect() lists its client.
      if (client) host.room(h.room).clients.push(client);
      this.handoffs.push(
        client
          ? {
              room: h.room,
              url: h.url,
              type: h.type,
              client,
              as: <S2 extends Kind<any>, P2 extends Kind<any>, C2 extends Calls<any>>(schema: Schema<S2, P2, C2>) => {
                h.as(schema);
                return client as unknown as TestClient<S2, P2, C2>;
              },
            }
          : {
              room: h.room,
              url: h.url,
              type: h.type,
              error: h.error!,
              as: (): never => {
                throw h.error;
              },
            },
      );
      this.events.push(h.error ? `handoff failed ${h.error.code}` : `handoff ${h.room}`);
    });
    this.client.addEventListener("waking", () => this.events.push("waking"));
    this.client.addEventListener("reconnecting", (e) => {
      this.lost();
      this.events.push(`reconnecting ${e.code}`);
    });
    this.client.addEventListener("open", (e) => {
      if (!e.reconnected) return;
      this.reconnects++;
      this.events.push("open");
    });
    this.client.addEventListener("close", (e) => {
      this.closedWith = e.code;
      this.closedReason = e.reason;
      this.events.push(`close ${e.code}`);
    });
  }

  private tookIn(data: Uint8Array): void {
    if (data[0] !== CLIENT_MESSAGE_TYPES.input && data[0] !== CLIENT_MESSAGE_TYPES.typedInput) return;
    const rt = this.room.host.runtime(this.room.id);
    if (!rt) return;
    const m = decodeClient(data, this.client.schema.input);
    if (m.type !== "input" && m.type !== "typedInput") return;
    for (const i of m.inputs) {
      if (i.seq <= this.lastInput) continue;
      this.lastInput = i.seq;
      this.inputs.push({ seq: i.seq, tick: i.tick, arrived: rt.tick });
    }
  }

  /** @internal The reliable messages on this client's simulated link, or undefined without `network`. */
  get wireState(): Wire | undefined {
    return this.wire;
  }

  /**
   * The last whole state update the client applied: its tick, how many messages it was split
   * into and their total size on the wire, as `client.stats.lastUpdate` has it. A tick that sent
   * the client nothing leaves it as is.
   */
  get lastUpdate(): StateUpdateStats | undefined {
    return this.client.stats.lastUpdate;
  }

  /**
   * The most bytes the room sent this client in one tick, and that tick, leaving out full state
   * updates. In a room without ticks, a tick is 50 ms of a 20 Hz clock. Undefined until the room
   * sends it something else.
   */
  get peakTickBytes(): { tick: number; bytes: number } | undefined {
    return this.traffic.peak;
  }

  /** The player ID and connection, for failure messages. */
  get label(): string {
    const who = this.client.player ? JSON.stringify(this.client.player) : this.wanted === "a guest" ? "a guest" : JSON.stringify(this.wanted);
    const conn = this.client.connection ? `connection ${this.client.connection}` : "not connected yet";
    return `client ${who} (${conn}) in room ${this.room.host.project}/${this.room.id}`;
  }

  /** @internal */
  async untilReady(): Promise<void> {
    let ready = false;
    let failure: unknown;
    this.client.ready.then(
      () => (ready = true),
      (e) => (failure = e),
    );
    for (let waited = 0; waited < 10_000 && !ready && failure === undefined; waited += 5) {
      await this.room.host.clock.advance(5);
    }
    this.room.host.check();
    if (failure instanceof IrtError) throw new IrtError(failure.code, `connect ${this.label} failed: ${failure.message}`, failure.reason, failure.name);
    if (failure !== undefined) throw new Error(`connect ${this.label} failed: ${(failure as Error).message}`);
    if (!ready) {
      throw new Error(`connect ${this.label} timed out after 10 s of test time; the client is ${this.client.readyState} and the room is ${this.room.status}`);
    }
  }

  /** Entities of a kind this client sees, as plain objects sorted by ID. */
  view<K extends Kind<any>>(kind: K): EntityJSON<K>[] {
    return [...this.client.entities.all(kind)].map((e) => e.toJSON()).sort((a, b) => a.id - b.id);
  }

  /** This player's private state as the client holds it, the same object as `client.private`. */
  get private(): OwnedEntity<P> {
    return this.client.private;
  }

  /** The entities of a kind this client's player owns, as live objects whose writable fields can be set. */
  mine<K extends Kind<any>>(kind: K): OwnedEntity<K>[] {
    return [...this.client.entities.mine(kind)];
  }

  /** Asserts that the room corrected this client's writes to entity `id`, and to `field` when given. */
  expectCorrected(id: number, field?: string): void {
    if (this.corrections.some((c) => c.id === id && (field === undefined || c.fields.includes(field)))) return;
    const got = this.corrections.length === 0 ? "none" : this.corrections.map((c) => `  tick ${c.tick}: ${c.kind} ${c.id} ${c.fields.join(", ")}`).join("\n");
    throw new Error(
      `Expected ${this.label} to have had its writes to entity ${id}${field ? `.${field}` : ""} corrected by tick ${this.client.tick}. Corrections it received:\n${got}`,
    );
  }

  /**
   * Writes `values` to an entity this client owns, settles, and asserts that the room refused
   * or changed each field: it doesn't hold the value written, and it sent a correction.
   */
  async expectWriteRejected<K extends Kind<any>>(entity: OwnedEntity<K>, values: { [N in WritableOf<K>]?: ValuesOf<K>[N] }): Promise<void> {
    const from = this.corrections.length;
    const e = entity as unknown as Entity & Record<string, unknown>;
    const written: [string, unknown][] = Object.entries(values).map(([field, v]) => {
      e[field] = v;
      return [field, e[field]];
    });
    await this.room.settle();
    const view = roomView(this.room.live as unknown as RoomRuntime);
    const held = e.kind === this.client.schema.private ? view.private[this.client.player] : view.entities.get(e.id)?.values;
    const corrected = this.corrections.slice(from);
    for (const [field, v] of written) {
      const what = `${e.kind.name} ${e.id}.${field} = ${JSON.stringify(v)}`;
      if (held && same(held[field], v)) {
        throw new Error(`Expected the room to reject ${this.label}'s write ${what}, but it applied it: ${accepted(this.room.host.def, e.kind.name)}`);
      }
      if (!corrected.some((c) => c.id === e.id && c.fields.includes(field))) {
        throw new Error(`Expected the room to correct ${this.label}'s write ${what}, which it didn't apply, but it sent no correction by tick ${this.client.tick}`);
      }
    }
  }

  /** The player IDs this client hears, as the room's voice rule last told it. */
  get speakers(): readonly string[] {
    return this.client.peers.speakers;
  }

  /** The player IDs that hear this client. */
  get listeners(): readonly string[] {
    return this.client.peers.listeners;
  }

  /** Whether this client sees the entity with this ID. */
  sees(id: number): boolean {
    return this.client.entities.get(id) !== undefined;
  }

  expectSees(id: number): void {
    if (this.sees(id)) return;
    throw new Error(
      `Expected ${this.label} to see entity ${id} at tick ${this.client.tick}, but it doesn't. ` +
        `It sees ${this.client.entities.count - this.client.presence.size} entities: ${describeIds(this)}.`,
    );
  }

  expectNotSees(id: number): void {
    if (!this.sees(id)) return;
    throw new Error(
      `Expected ${this.label} not to see entity ${id} at tick ${this.client.tick}, but it does: ` +
        `${JSON.stringify(this.client.entities.get(id))}.`,
    );
  }

  /** Asserts that a received message matches `expected`: objects match when every key of `expected` matches. */
  expectMessage(expected: unknown): void {
    if (this.messages.some((m) => matches(m.message, expected))) return;
    const got = this.messages.length === 0 ? "none" : this.messages.map((m) => `  tick ${m.tick}: ${JSON.stringify(m.message)}`).join("\n");
    throw new Error(`Expected ${this.label} to have received a message matching ${JSON.stringify(expected)} by tick ${this.client.tick}. Messages it received:\n${got}`);
  }

  /**
   * Predicts this client's roots with `stepper`, sampling `sample` once per room tick as the
   * test moves the clock, the way a game's prediction runs.
   */
  predict<I, K extends Kind<any> = Kind>(
    stepper: Stepper<I>,
    opts: PredictOptions<I, RoomClient<S, P, C>, K> & { sample: (prediction: Prediction<I, K>) => I },
  ): Prediction<I, K> {
    return this.client.predict(stepper, opts);
  }

  send(message: unknown, opts?: { unreliable?: boolean }): void {
    if (this.client.readyState !== "open") throw new Error(`${this.label} can't send; it is ${this.client.readyState}`);
    this.client.send(message, opts);
  }

  /**
   * Pauses the client for `ms`, as a long task on a page's main thread would: its timers, and
   * the messages a simulated `network` delivers, wait, then run late in order.
   */
  hitch(ms: number): void {
    this.hold.hold(ms);
  }

  /**
   * Hides or shows the client's page. While hidden, its timers fire only on whole seconds of the
   * clock, as a browser throttles a background tab's; messages still arrive on time.
   */
  background(hidden: boolean): void {
    this.backgrounded = hidden;
    this.hold.throttle(hidden ? 1000 : 0);
  }

  /**
   * Suspends the client's page for `ms`, as a phone does to a page in the background: nothing
   * runs and the messages a simulated `network` delivers wait. With `drop`, the phone closes the
   * connection too, which the client finds out about when it resumes.
   */
  suspend(ms: number, opts?: { drop?: boolean }): void {
    this.suspendedUntil = Math.max(this.suspendedUntil, this.room.host.clock.now() + ms);
    this.hold.hold(ms);
    if (opts?.drop) this.drop();
  }

  /** Whether the page is hidden or suspended, so a game draws no frames. */
  get hidden(): boolean {
    return this.backgrounded || this.room.host.clock.now() < this.suspendedUntil;
  }

  /**
   * Drops the network connection without a close handshake; the client reconnects with backoff.
   * With `reconnect: false` it never comes back, as when a tab is closed: the room still sees a
   * dropped connection, so the player's presence keeps its grace.
   */
  drop(opts?: { reconnect?: boolean }): void {
    this.lost();
    this.transport?.drop();
    // The drop has closed the transport, so leaving only stops the client reconnecting.
    if (opts?.reconnect === false) this.client.close();
  }

  /**
   * Records `reconnects` as of a lost connection. crash() calls it before restarting the room
   * host rather than waiting for each client's `reconnecting` event, so a reconnected() right
   * after the crash waits for this crash's reconnect, not an earlier one.
   * @internal
   */
  lost(): void {
    this.reconnectsAtLoss = this.reconnects;
  }

  /**
   * Waits, moving the clock, until the client has reconnected since it last lost its connection
   * and holds a full state update again. Resolves at once if it already has, as when moving the
   * clock for another client reconnected this one too.
   */
  async reconnected(): Promise<void> {
    const before = this.reconnectsAtLoss ?? this.reconnects;
    for (let waited = 0; waited < 30_000 && this.reconnects === before && this.closedWith === undefined; waited += 5) {
      await this.room.host.clock.advance(5);
    }
    this.room.host.check();
    if (this.reconnects === before) {
      throw new Error(`${this.label} didn't reconnect within 30 s of test time; it is ${this.client.readyState}${this.closedWith ? ` and closed with ${this.closedWith}` : ""}`);
    }
  }

  close(): Promise<void> {
    this.client.close();
    return settle();
  }
}

function describeIds(c: TestClient<any, any>): string {
  const ids: string[] = [];
  // Presence is listed by client.presence, not as entities.
  for (const kind of c.client.schema.kinds.slice(0, -1)) for (const e of c.client.entities.all(kind)) ids.push(`${kind.name} ${e.id}`);
  return ids.join(", ") || "none";
}

function matches(actual: unknown, expected: unknown): boolean {
  if (expected instanceof Uint8Array) {
    return actual instanceof Uint8Array && actual.length === expected.length && actual.every((b, i) => b === expected[i]);
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object") return false;
    if (Array.isArray(expected)) {
      return Array.isArray(actual) && actual.length === expected.length && expected.every((e, i) => matches(actual[i], e));
    }
    return Object.entries(expected).every(([k, v]) => matches((actual as Record<string, unknown>)[k], v));
  }
  return Object.is(actual, expected);
}

/** The in-memory router's base URL, which test clients' room and project URLs are under. */
const MEMORY = "http://memory.test";

function memoryProject(project: string): string {
  return `${MEMORY}/${encodeURIComponent(project)}/`;
}

function memoryRoom(project: string, id: string): string {
  return `${memoryProject(project)}${encodeURIComponent(id)}`;
}

/** The router's `/v1/guest`, `/v1/data/{project}` and `/v1/clips/...`, answered by the parent in memory. */
function memoryFetch(parent: LocalParent): typeof fetch {
  return async (input, init) => {
    await settle();
    const url = new URL(String(input));
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const answer = (data: DataReply) => (data.ok ? json(200, data) : problemResponse(DATA_STATUS[data.error.code], data.error.code, data.error.message));
    const body = JSON.parse(String(init?.body ?? "null")) as Record<string, unknown> | null;
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    try {
      if (url.pathname === "/v1/guest") return json(200, parent.guest(String(body?.project)));
      if (parts.length === 3 && parts[0] === "v1" && parts[1] === "data") {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        const sub = auth.startsWith("Bearer ") ? parent.verify(auth.slice(7), parts[2]!)?.sub : undefined;
        const read = auth ? undefined : parent.queryWithoutToken(parts[2]!, body);
        if (read) return answer(read);
        if (typeof sub !== "string") return problemResponse(401, "unauthorized", "token invalid or expired");
        return answer(parent.query(parts[2]!, { kind: "client", player: sub }, body));
      }
      if (parts.length === 5 && parts[0] === "v1" && parts[1] === "clips") {
        const auth = new Headers(init?.headers).get("authorization");
        if (auth !== null && !(auth.startsWith("Bearer ") && parent.verify(auth.slice(7), parts[2]!))) {
          return problemResponse(401, "unauthorized", "token invalid or expired");
        }
        const clip = parent.sharedClip(parts[2]!, parts[3]!, parts[4]!);
        if (!clip) return problemResponse(404, "not_found", "clip not found");
        return new Response(clip.slice(), { status: 200, headers: { "content-type": "application/octet-stream" } });
      }
    } catch (e) {
      if (e instanceof LocalError) return problemResponse(e.status, e.code, e.message);
      throw e;
    }
    return problemResponse(404, "not_found", "no such endpoint");
  };
}

/** A client transport and the parent's socket, joined in memory. Delivery is asynchronous and ordered. */
// Server message types 3 and 5, unreliable messages and pongs, which a simulated link may drop.
const UNRELIABLE = 3;
const PONG = 5;
const reliableDown = (data: Uint8Array) => data[0] !== UNRELIABLE && data[0] !== PONG;

/**
 * The reliable messages on a simulated link: how many the client sent that haven't reached the
 * room, when the last of them did, and when each the room sent left it, until the client has it.
 */
interface Wire {
  up: number;
  lastUp: number;
  down: number[];
}

/**
 * A transport over `t` whose sends, deliveries and close go through the given functions, each
 * handed what does the plain thing.
 */
function wrap(
  t: Transport,
  hooks: {
    send?: (data: Uint8Array, unreliable: boolean, send: () => void) => void;
    deliver?: (data: Uint8Array, deliver: () => void) => void;
    closed?: (closed: () => void) => void;
  },
): Transport {
  const out: Transport = {
    kind: t.kind,
    send: (data, unreliable) => (hooks.send ? hooks.send(data, unreliable, () => t.send(data, unreliable)) : t.send(data, unreliable)),
    close: (code, reason) => t.close(code, reason),
    onmessage: () => {},
    onclose: () => {},
  };
  t.onmessage = (data) => (hooks.deliver ? hooks.deliver(data, () => out.onmessage(data)) : out.onmessage(data));
  t.onclose = (code, reason) => (hooks.closed ? hooks.closed(() => out.onclose(code, reason)) : out.onclose(code, reason));
  return out;
}

/**
 * Hands the client what a simulated link delivers through `hold`, as a blocked page takes in
 * nothing; what the link carries meanwhile, either way, moves on the test clock.
 */
function heldDelivery(dial: Dial, hold: Hold): Dial {
  return async (room) => wrap(await dial(room), { deliver: (_, deliver) => hold.defer(deliver), closed: (closed) => hold.defer(closed) });
}

/** Counts the reliable messages a simulated link takes from the client and hands it, in a new `Wire` for each connection. */
function tapClientEnd(dial: Dial, onWire: (wire: Wire) => void): Dial {
  return async (room) => {
    const wire: Wire = { up: 0, lastUp: -Infinity, down: [] };
    onWire(wire);
    // What was on a closed link is lost with it.
    const forget = () => {
      wire.up = 0;
      wire.down.length = 0;
    };
    const t = wrap(await dial(room), {
      send: (_, unreliable, send) => {
        if (!unreliable) wire.up++;
        send();
      },
      deliver: (data, deliver) => {
        if (reliableDown(data)) wire.down.shift();
        deliver();
      },
      closed: (closed) => {
        forget();
        closed();
      },
    });
    const close = t.close;
    t.close = (code, reason) => {
      forget();
      close(code, reason);
    };
    return t;
  };
}

/** Counts the reliable messages a simulated link hands the room and takes from it. */
function tapRoomEnd(t: Transport, wire: Wire, clock: TestClock): Transport {
  return wrap(t, {
    send: (_, unreliable, send) => {
      if (!unreliable && wire.up > 0) {
        wire.up--;
        wire.lastUp = clock.now();
      }
      send();
    },
    deliver: (data, deliver) => {
      if (reliableDown(data)) wire.down.push(clock.now());
      deliver();
    },
  });
}

function memoryPair(parent: LocalParent, network: string, received: (data: Uint8Array) => void, sent: (data: Uint8Array) => void): { transport: Transport; drop(): void } {
  let open = true;
  const transport: Transport = {
    send: (data) => {
      if (!open) return;
      sent(data);
      const copy = data.slice();
      queueMicrotask(() => handle.message(copy));
    },
    close: (code) => {
      if (!open) return;
      open = false;
      queueMicrotask(() => handle.closed(code));
    },
    onmessage: () => {},
    onclose: () => {},
  };
  const handle = parent.accept({
    send: (data) => {
      if (!open) return;
      received(data);
      const copy = data.slice();
      // The room sends from its own context, which the client's handlers mustn't run in: a
      // seeded room's Math.random() would give them its numbers.
      queueMicrotask(() => outsideRoom(() => transport.onmessage(copy)));
    },
    close: (code, reason) => {
      if (!open) return;
      open = false;
      queueMicrotask(() => outsideRoom(() => transport.onclose(code, reason)));
    },
  }, undefined, network);
  return {
    transport,
    drop: () => {
      if (!open) return;
      open = false;
      queueMicrotask(() => {
        handle.closed(1006);
        transport.onclose(1006, "network dropped");
      });
    },
  };
}
