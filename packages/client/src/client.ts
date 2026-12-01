import {
  type CallFunctions,
  type CallOptions,
  type CallReply,
  type Calls,
  CloseCode,
  type Collection,
  decodePart,
  decodeServer,
  DEFAULT_ROOM_TYPE,
  encodeClient,
  FLAG_JSON,
  type Kind,
  type LobbyState,
  MAX_RECIPIENTS,
  MAX_PART,
  MAX_WRITES,
  type Op,
  opsOffset,
  type PlayerData,
  PART_DEFLATE,
  PART_END,
  PART_RESET,
  PART_RESUME,
  PROTOCOL_VERSION,
  WRITE_SEQ_PROTOCOL,
  PRIVATE_ID,
  ProtocolError,
  SHARED_ID,
  defineSchema,
  hashHex,
  reconnectAfter,
  type Schema,
  type ServerMessage,
  type Stepper,
  type ValuesOf,
} from "@irtio/protocol";
import { inflateSync } from "fflate";
import { type ClientLeaderboard, DataClient, type GuestTokens, storedGuestToken, type TestDataOptions } from "./data.js";
import { abortError, IrtError } from "./error.js";
import { type Listener, RoomCloseEvent, RoomMessageEvent, RoomOpenEvent } from "./events.js";
import { Interpolator, Prediction, type PredictOptions, type SmoothField } from "./predict.js";
import { registerRoom } from "./playtest.js";
import { PresenceList } from "./presence.js";
import { type ClientEntity, EntityStore, type OwnedEntity } from "./store.js";
import { type Clock, type Dial, defaultDial, metered, systemClock, type Transport, type TransportKind, WireStats } from "./transport.js";
import { movedUrl, resolveConnect, resolveRoom, type RoomAddress, roomUrl } from "./url.js";

// The server API answers 422 when room code rejects a request with CallRejected, so a call the
// room rejected uses the same number.
const CALL_FAILED_IN_ROOM = 422;

export { IrtError };

/** What `connect` takes besides the room URL, as `fetch` takes a `RequestInit`. */
export interface ConnectInit<S extends Kind<any> = Kind, P extends Kind<any> = Kind, C extends Calls<any> = Calls> {
  /**
   * The project URL a relative room URL resolves against, such as `https://rooms.irt.io/my-game/`;
   * the page's `irt-project` meta tag when left out.
   */
  project?: string | URL;
  /**
   * The room type the client expects, the one whose schema `schema` is; the build's `default`
   * type when left out. A room of another type closes the connection with 4015.
   */
  type?: string;
  /** A player token from the game's backend. Without one, the client joins as a guest. */
  token?: string;
  /**
   * Where a guest's token is kept: `"tab"`, the default, keeps it in sessionStorage, so each tab
   * is its own player and keeps it across reloads; `"browser"` keeps it in localStorage, so every
   * tab of a browser is one player, the newest tab's connection closing an older one's with 4012.
   * Unused with a `token`.
   */
  guest?: "browser" | "tab";
  /** The schema from defineSchema, the same module the room's defineRoom uses. */
  schema?: Schema<S, P, C>;
  /** Milliseconds the first connection may take to become ready, waking included. Default 15000. */
  timeout?: number;
  /**
   * Aborts connecting, rejecting with an AbortError, or a TimeoutError for `AbortSignal.timeout`,
   * with the signal's reason as `cause`; once the client is ready, close it instead.
   */
  signal?: AbortSignal;
  /**
   * The schemas of the room types this room may hand the player off to, by type name, so the
   * client can connect there; a type left out gets the empty schema.
   */
  targets?: Record<string, Schema<any, any, any>>;
}

/**
 * ConnectInit with the development hooks `@irtio/client/dev` documents: a dial in place of the
 * transport, a fetch for data calls and a clock for timers.
 */
export interface DevConnectInit<S extends Kind<any> = Kind, P extends Kind<any> = Kind, C extends Calls<any> = Calls> extends ConnectInit<S, P, C> {
  /** Opens the transport, such as `simulateNetwork()` or a wrapped `dialWebSocket`. */
  dial?: Dial;
  /** Replaces fetch for data calls. */
  fetch?: typeof fetch;
  /** Replaces the timers and the clock. */
  clock?: Clock;
  /** Replaces Math.random, which spreads out reconnect attempts, so a test can reconnect at the same time every run. */
  random?: () => number;
}

/** A state update the client applied: its update number and, in a room with ticks, its tick. */
export interface StateUpdate {
  update: number;
  tick?: number;
}

/** Who this player hears and who hears it, by player ID, as the room decides. */
export interface VoicePeers {
  speakers: readonly string[];
  listeners: readonly string[];
}

export type ReadyState = "connecting" | "waking" | "open" | "reconnecting" | "closed";

/**
 * Where a handoff took the player: the new room's ID, URL and type, and the client connected to it,
 * which holds the new room's state, or the error that kept it from connecting, in which case
 * this client stays connected. The client's kinds are `any`, since the room type is known only
 * at runtime; `as(schema)` gives it typed for the schema `targets` names for the type.
 */
export type Handoff =
  | {
      room: string;
      url: string;
      type: string;
      client: RoomClient<any, any, any> & { readonly state: any; readonly private: any };
      error?: undefined;
      /** The client, typed for `schema`. Throws an Error when the room's schema hash isn't `schema`'s. */
      as<S extends Kind<any>, P extends Kind<any>, C extends Calls<any>>(schema: Schema<S, P, C>): ReadyRoomClient<S, P, C>;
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

/** The events a room client fires, by type, for `addEventListener`. */
export interface RoomClientEventMap {
  /** The room isn't running, as when hibernated or new, and the connection waits for it to start. */
  waking: Event;
  /** The client holds the room's full state after having no connection; `reconnected` says whether it had one before. */
  open: RoomOpenEvent;
  /** The connection dropped and the client is reconnecting. */
  reconnecting: RoomCloseEvent;
  /** The connection ended for good. */
  close: RoomCloseEvent;
  message: RoomMessageEvent;
  /** A whole state update was applied; the room sends one only when something this client sees changed. */
  update: CustomEvent<StateUpdate>;
  /** The router granted voice: the voice server's URL and this connection's token. */
  voice: CustomEvent<{ url: string; token: string }>;
  /** The players this one hears, or is heard by, changed. */
  peers: CustomEvent<VoicePeers>;
  /** A lobby's state changed; `room.lobby` holds it. */
  lobby: CustomEvent<LobbyState>;
  /** A handoff connected the player to another room, or failed to. */
  handoff: CustomEvent<Handoff>;
  /** The room went to sleep, and the router holds the connection; see `asleep`. */
  sleep: Event;
  /** The room woke from sleep and the client holds its full state again. */
  wake: Event;
}

const MAX_BACKOFF = 10_000;
const CALL_TIMEOUT = 10_000;
/**
 * How long a handoff keeps the old room's connection for the calls in flight to it, so a call
 * whose handler hands off its own caller still gets its reply.
 */
const HANDOFF_CALL_WAIT = 3000;
const DEFAULT_TIMEOUT = 15_000;
/**
 * The close code of a connect that took too long: not 1000, which tells the room the player
 * left on purpose. Browsers let a page close a WebSocket only with 1000 or 3000 to 4999.
 */
const CONNECT_TIMED_OUT = 3000;
const PING_INTERVAL = 2000;
/** While the room sleeps only the router answers, so pings just keep the connection open. */
const SLEEP_PING_INTERVAL = 15_000;
const PING_SAMPLES = 8;
/**
 * How fast the room's clock estimate moves to a new pong's, as a share of the time passing, so
 * nothing timed by it jumps. Past CLOCK_SNAP ticks off, it moves at once. A pong places the
 * room's clock only within half a tick, as the room answers some time in a tick, so a change of
 * the fastest pong, as when one ages out, moves the estimate by up to a tick and some jitter
 * with the room's clock as it was; CLOCK_SNAP is past that.
 */
const CLOCK_SLEW = 0.02;
const CLOCK_SNAP = 1.5;
/**
 * How fast interpolation's clock speeds up or slows down to follow how late updates arrive: a
 * tenth, which is hard to see, and a quarter while it has drawn past the newest update.
 */
const RENDER_SLEW = 0.1;
const STARVED_SLEW = 0.25;
/** Margin, beyond a tick, that interpolation draws behind the newest state update it expects to have. */
const RENDER_MARGIN_MS = 50;
/** A timer that fires this much after its time shows the page's main thread was blocked. */
const BLOCKED_MS = 50;
/** How fast the lateness interpolation allows for eases off once updates come sooner. */
const ARRIVAL_EASE_MS_PER_S = 20;
/** In a room without ticks, the least time between two sends of owner writes: one 60 Hz frame. */
const WRITE_GAP = 16;
const MAX_HELD = 100;
/**
 * The most reliable messages `send` queues while the client reconnects; past it, they're dropped.
 * 64 is what the router holds for a sleeping room, and more than a few seconds of a game's
 * reliable messages.
 */
const MAX_QUEUED = 64;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Connects to the room at `input`, a room URL or one relative to the project URL, and resolves
 * once the client holds the room's full state, so `state` and `private` are set. Rejects with
 * IrtError when the router can't be reached, when it closes with a code the client doesn't
 * reconnect after, after `timeout`, or when `signal` aborts. After that first state, the client
 * reconnects by itself. Throws a TypeError for a relative URL with no project URL.
 */
export async function connect<S extends Kind<any> = Kind<{}>, P extends Kind<any> = Kind<{}>, C extends Calls<any> = Calls>(
  input: string | URL,
  init: ConnectInit<S, P, C> = {},
): Promise<ReadyRoomClient<S, P, C>> {
  return new RoomClient(input, init).ready;
}

/** A client that has been ready, as `connect` resolves to: `state` and `private` are set. */
export type ReadyRoomClient<S extends Kind<any> = Kind, P extends Kind<any> = Kind, C extends Calls<any> = Calls> = RoomClient<S, P, C> & {
  readonly state: ClientEntity<S>;
  readonly private: OwnedEntity<P>;
};

export class RoomClient<S extends Kind<any> = Kind, P extends Kind<any> = Kind, C extends Calls<any> = Calls> extends EventTarget {
  readonly schema: Schema<S, P, C>;
  /** The room's URL. */
  readonly url: string;
  /** The room's ID, the last segment of its URL. */
  readonly id: string;
  /** The project URL the room's URL resolves against. */
  readonly project: string;
  /**
   * The schema's calls as functions: `await room.calls.buy({ item })` sends `buy` and resolves to
   * the room's reply. Args of a call declared with call() are checked before they're sent, as the
   * room checks them, and sent as the room would hold them. A call rejects with IrtError when the
   * args fail that check, the room rejects them or the handler throws (OperationError), after its
   * timeout (TimeoutError), when its signal aborts (AbortError), or when the connection drops
   * first (NetworkError): then the call may or may not have run, and it isn't retried.
   */
  readonly calls: CallFunctions<C["signatures"]>;
  readonly entities: EntityStore;
  /** Who is in the room, with each player's name and status. */
  readonly presence: PresenceList;
  /**
   * Resolves to this client, typed with `state` and `private` set, once the first full state
   * update is applied, as `connect` does; rejects if the connection fails for good. For listeners
   * that must see `waking`, construct the client, add them, then await this.
   */
  readonly ready: Promise<ReadyRoomClient<S, P, C>>;
  /** Messages and bytes in and out, by message type, and the size of the last state update. */
  readonly stats: WireStats = new WireStats();

  #readyState: ReadyState = "connecting";
  #connection = 0;
  #player = "";
  #generation = 0;
  #tickRate = 0;
  #tick = 0;
  #update = 0;
  /** Read as `rtt`; not a #private field, so a test can raise it. */
  private rttEstimate = 0;
  /** The sequence of the last write message sent on this connection, from client protocol 9. */
  private writeSeq = 0;
  #jitter = 0;
  #transportKind: TransportKind | undefined;
  #joinTime: { ms: number; started: boolean } | undefined;
  #protocol = 0;
  #voice: { url: string; token: string } | undefined;
  #peers: VoicePeers = { speakers: [], listeners: [] };
  #lobby: LobbyState | undefined;
  #asleep = false;

  private readonly opts: DevConnectInit<S, P, C>;
  private readonly clock: Clock;
  private readonly dial: Dial;
  private transport: Transport | undefined;
  private readonly address: RoomAddress;
  private attempts = 0;
  private everOpen = false;
  private timer: unknown;
  private readyTimer: unknown;
  private pingTimer: unknown;
  private synced = false;
  private pending: Op[] = [];
  private pendingKinds = new Map<number, number | undefined>();
  private pendingReset = false;
  private pendingResume = false;
  private incoming = { parts: 0, bytes: 0 };
  /** Recent pongs: each's round trip, tick offset and the room's wall clock less ours. */
  private pings: { rtt: number; offset: number; wall: number | undefined }[] = [];
  /** The room's tick less ours, eased toward `offsetTarget` as of `offsetAt`. */
  private offset = 0;
  #clockJumps = 0;
  private offsetTarget = 0;
  private offsetAt = 0;
  /** How far behind the room's clock state updates arrive, in ticks: the latest lately, easing off. */
  private arrival: { ticks: number; at: number } | undefined;
  /** The last time a late timer showed the page's main thread blocked, from when to when. */
  private blocked: { from: number; to: number } | undefined;
  /** The updates handled at the latest instant, by how late each was, and the arrival estimate before them. */
  private instant: { at: number; before: { ticks: number; at: number } | undefined; lates: number[] } | undefined;
  /** Interpolation's clock: the tick it drew at, at a time of ours. */
  private drawClock: { tick: number; at: number } | undefined;
  private wallOffset: number | undefined;
  private ponged = false;
  /** Whether any pong has measured the round trip since the client was made, unlike `ponged`, which a restart clears. */
  private measured = false;
  /** Whether the last ping was sent at once to re-measure a slow pong, so a slow one doesn't repeat it. */
  private repinged = false;
  /** The generation of the room state the store holds whole, or 0, so a reconnect can resume it. */
  private storeGeneration = 0;
  /** A welcome after `sleeping` came, so the next full update is the room waking. */
  private waking = false;
  /** When the connection being joined began, for `joinTime`; undefined once it's open. */
  private joinStart: number | undefined;
  private joinStarted = false;
  // Typed loosely so RoomClient stays assignable across its type parameters.
  private resolveReady!: (client: RoomClient<any, any, any>) => void;
  private rejectReady!: (e: IrtError) => void;
  private readonly predicting = new Set<Prediction<any, any>>();
  private inputSeq = 0;
  private writeTimer: unknown;
  /** Owner writes are due at the end of the current task, in a room without ticks. */
  private writeQueued = false;
  private nextCall = 1;
  private readonly inflight = new Map<number, { name: string; resolve: (v: unknown) => void; reject: (e: IrtError) => void; timer: unknown }>();
  private readonly callWaiters = new Set<() => void>();
  private lastWriteAt = -Infinity;
  private readonly interpolators = new Set<Interpolator>();
  /** @internal The time, in ticks, the last `Interpolator.get` drew remote entities at. */
  drawnAt: number | undefined;
  /**
   * Reliable messages that arrived before the first message listener was added, such as those a
   * room sends in onJoin, which reach a client before `connect` resolves. Undefined once given to it.
   */
  private held: { message: unknown; from?: string }[] | undefined = [];
  private dataClient: DataClient | undefined;
  private readonly guests: GuestTokens;
  /** Ends this client's turn to mint the guest, from hello until its welcome or until the connection fails. */
  private minted: (() => void) | undefined;
  /** Encoded reliable messages sent while reconnecting, which go once the client is open again. */
  private queued: Uint8Array[] = [];
  /** Where the client dials: the room URL, until a router says the room is in another region. */
  private dialUrl: string;

  /** Starts connecting to the room at `input`, as `connect` does, without waiting; `ready` resolves when it would. */
  constructor(input: string | URL, init: ConnectInit<S, P, C> = {}) {
    super();
    const opts = (this.opts = init as DevConnectInit<S, P, C>);
    this.address = resolveRoom(input, opts.project);
    this.url = this.address.url;
    this.dialUrl = this.url;
    this.id = this.address.room;
    this.project = this.address.project;
    this.schema = opts.schema ?? (defineSchema({}) as Schema<S, P, C>);
    this.guests = storedGuestToken(this.address.slug, opts.guest);
    this.calls = new Proxy({} as CallFunctions<C["signatures"]>, {
      // Not "then", so a promise resolving to the proxy doesn't take it for a thenable.
      get: (_, name) => (typeof name === "string" && name !== "then" ? (args?: unknown, o?: CallOptions) => this.invoke(name, args, o) : undefined),
    });
    this.entities = new EntityStore(this.schema, () => this.scheduleWrites(), (name, args) => this.invoke(name, args));
    this.presence = new PresenceList(this.entities);
    this.clock = watchBlocks(opts.clock ?? systemClock, (from, to) => {
      // The longest block seen at this instant, as several timers can show one.
      if (this.blocked?.to !== to || this.blocked.from > from) this.blocked = { from, to };
      if (this.instant?.at === to && this.#tickRate > 0) this.foldArrivals();
    });
    this.joinStart = this.clock.now();
    if (!opts.dial && typeof WebSocket === "undefined") {
      // Browsers all have WebSocket, so this is an old Node; the client is typed without Node's types.
      const node = (globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node;
      throw new IrtError(0, `@irtio/client needs a global WebSocket: use Node 24 or later${node ? ` (this is Node ${node})` : ""}, or a browser`, "", "NotSupportedError");
    }
    this.dial = opts.dial ?? defaultDial;
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve as (client: RoomClient<any, any, any>) => void;
      this.rejectReady = reject;
    });
    this.ready.catch(() => {});
    const timeout = opts.timeout ?? DEFAULT_TIMEOUT;
    this.readyTimer = this.clock.setTimeout(() => {
      if (this.everOpen || this.#readyState === "closed") return;
      this.transport?.close(CONNECT_TIMED_OUT, "timed out");
      this.finish(new IrtError(0, `connecting to room ${this.id} took longer than ${timeout} ms; the client was ${this.#readyState}`, "", "TimeoutError"));
    }, timeout);
    const signal = opts.signal;
    if (signal) {
      const abort = () => {
        if (this.everOpen || this.#readyState === "closed") return;
        this.transport?.close(CONNECT_TIMED_OUT, "aborted");
        this.finish(abortError(`connecting to room ${this.id}`, signal));
      };
      if (signal.aborted) queueMicrotask(abort);
      else signal.addEventListener("abort", abort, { once: true });
    }
    registerRoom(this);
    void this.open();
  }

  /** The room type from ConnectInit, `default` when left out. */
  get type(): string {
    return this.opts.type ?? DEFAULT_ROOM_TYPE;
  }

  get readyState(): ReadyState {
    return this.#readyState;
  }

  /** The current connection's number in the room, from `welcome`. */
  get connection(): number {
    return this.#connection;
  }

  /** This player's ID, from `welcome`; "" before the first. */
  get player(): string {
    return this.#player;
  }

  /** The room's generation, which goes up each time it starts. */
  get generation(): number {
    return this.#generation;
  }

  /** The room's ticks per second, from `welcome`; 0 for a room without ticks, and before the first welcome. */
  get tickRate(): number {
    return this.#tickRate;
  }

  /**
   * The tick of the last state update applied, 0 in a room without ticks. It stays put while
   * nothing this client sees changes, since the room sends no update then; `serverTick()` is the
   * room's clock.
   */
  get tick(): number {
    return this.#tick;
  }

  /** The update number of the last state update applied, which a resume sends the room. */
  get update(): number {
    return this.#update;
  }

  /** The smallest recent round-trip time to the room, in milliseconds. */
  get rtt(): number {
    return this.rttEstimate;
  }

  /** @internal Whether a pong has measured the round trip since the room's generation began. */
  get rttKnown(): boolean {
    return this.ponged;
  }

  /**
   * @internal The longest round trip of the last four pongs, 8 seconds of them: what inputs must
   * allow for. `rtt` is the smallest of 16 seconds of pongs, which a rise in latency takes that
   * long to move; this rises with the first slow pong, and jitter moves it less than the latest.
   */
  recentRtt(): number {
    const last = this.pings.slice(-4);
    return last.length === 0 ? this.rttEstimate : Math.max(...last.map((p) => p.rtt));
  }

  /** The mean deviation of the recent round trips from their mean, in milliseconds. */
  get jitter(): number {
    return this.#jitter;
  }

  /** What carries the current connection, when its dial says. */
  get transportKind(): TransportKind | undefined {
    return this.#transportKind;
  }

  /**
   * How long the client took from construction, or from the last reconnect, to the first full
   * update, and whether the router started or woke the room on the way. Undefined until `ready`.
   */
  get joinTime(): { readonly ms: number; readonly started: boolean } | undefined {
    return this.#joinTime;
  }

  /** The client protocol the connection speaks, from `welcome`. */
  get protocol(): number {
    return this.#protocol;
  }

  /** The current connection's voice access, when the project uses voice. */
  get voice(): { readonly url: string; readonly token: string } | undefined {
    return this.#voice;
  }

  get peers(): VoicePeers {
    return this.#peers;
  }

  /** In a lobby, its phase, who is ready and when the countdown ends; undefined in any other room. */
  get lobby(): LobbyState | undefined {
    return this.#lobby;
  }

  /**
   * The room is asleep: the router holds the connection, and what the client sends, calls
   * included, reaches the room once something it sends wakes it. Unreliable messages and inputs
   * are dropped meanwhile.
   */
  get asleep(): boolean {
    return this.#asleep;
  }

  /**
   * This player's data over the router's HTTP API, as `dataClient` gives it, with this
   * connection's token or guest. Needs no open connection.
   */
  get playerData(): PlayerData {
    return this.data().playerData;
  }

  /** A collection declared in irt.config.ts, over the router's HTTP API. */
  collection(name: string): Collection {
    return this.data().collection(name);
  }

  /** A leaderboard declared in irt.config.ts, over the router's HTTP API. */
  leaderboard(name: string): ClientLeaderboard {
    return this.data().leaderboard(name);
  }

  private data(): DataClient {
    const init: TestDataOptions = { project: this.address.project, token: this.opts.token, fetch: this.opts.fetch };
    this.dataClient ??= new DataClient(init, this.guests);
    return this.dataClient;
  }

  /** The shared state; undefined until `ready` resolves. */
  get state(): ClientEntity<S> | undefined {
    return this.entities.get(0) as ClientEntity<S> | undefined;
  }

  /** This player's private state, which it owns, so its writable fields can be set; undefined until `ready` resolves. */
  get private(): OwnedEntity<P> | undefined {
    return this.entities.get(1) as unknown as OwnedEntity<P> | undefined;
  }

  /**
   * The room's current tick as estimated from ping round trips, with a fraction; 0 before the
   * first welcome. Throws in a room without ticks, which has no tick to estimate.
   */
  serverTick(): number {
    if (this.tickRate === 0) {
      if (this.protocol > 0) throw new IrtError(0, `room ${this.id} has no ticks, so it has no serverTick(); use serverTime() for its clock`, "", "InvalidStateError");
      return 0;
    }
    const now = this.clock.now();
    const interval = 1000 / this.tickRate;
    // A new pong moves the estimate a little at a time, or a remote entity drawn by it would jump.
    if (this.offset !== this.offsetTarget) {
      const by = ((now - this.offsetAt) / interval) * CLOCK_SLEW;
      this.offset += Math.max(-by, Math.min(by, this.offsetTarget - this.offset));
    }
    this.offsetAt = now;
    return now / interval + this.offset;
  }

  /**
   * Moves the estimate of the room's clock to `offset`, easing unless `ease` is false or it's
   * past CLOCK_SNAP. A snap counts in `clockJumps` when `carry`, as it should for any estimate a
   * prediction may be running from: not one from before the first pong of the session.
   */
  private setOffset(offset: number, ease: boolean, carry = ease): void {
    // Easing moves the estimate only as it's read, so bring it to now first: a jump is from what
    // was last drawn by, and counted from a stale estimate it would carry more than moved.
    if (this.#tickRate > 0) this.serverTick();
    this.offsetTarget = offset;
    if (!ease || Math.abs(offset - this.offset) > CLOCK_SNAP) {
      if (carry) this.#clockJumps += offset - this.offset;
      this.offset = offset;
    }
  }

  /**
   * @internal The ticks the estimate of the room's clock has jumped by since connecting, in
   * total, so predictions can carry a jump in their lead rather than draw it.
   */
  get clockJumps(): number {
    return this.#clockJumps;
  }

  /**
   * @internal The tick interpolation draws remote entities at: behind the room's clock by how late
   * state updates have lately arrived, a tick and RENDER_MARGIN_MS, so the update after it is
   * already here. It eases toward that rather than jumping when the lateness or the clock
   * estimate changes, and never runs backward.
   */
  drawTick(): number {
    const now = this.clock.now();
    const interval = 1000 / this.tickRate;
    const target = this.serverTick() - (this.arrival?.ticks ?? 0) - 1 - RENDER_MARGIN_MS / interval;
    const c = this.drawClock;
    if (!c) {
      this.drawClock = { tick: target, at: now };
      return target;
    }
    // Nothing arrives while reconnecting; held there, it draws what a resume brings rather than
    // having run past it.
    if (this.#readyState !== "open") {
      this.drawClock = { tick: c.tick, at: now };
      return c.tick;
    }
    const elapsed = (now - c.at) / interval;
    const free = c.tick + elapsed;
    // A second behind or ahead is a clock the room restarted, not lateness to ease into.
    if (Math.abs(free - target) > this.tickRate) {
      this.drawClock = { tick: target, at: now };
      return target;
    }
    const by = elapsed * (free > this.#tick ? STARVED_SLEW : RENDER_SLEW);
    let tick = free - Math.max(-by, Math.min(by, free - target));
    // Updates lately came later than it allows for, so it waits at the newest rather than drawing
    // past it, holding there. A room where nothing changes sends no updates, and isn't held.
    if (tick > this.#tick && target < tick) tick = Math.max(c.tick, this.#tick);
    this.drawClock = { tick, at: now };
    return tick;
  }

  /** Notes how late the state update of `tick` arrived, for `drawTick`. */
  private arrived(tick: number): void {
    const now = this.clock.now();
    if (this.instant?.at !== now) this.instant = { at: now, before: this.arrival, lates: [] };
    this.instant.lates.push(this.serverTick() - tick);
    this.foldArrivals();
  }

  /**
   * The arrival estimate from before this instant's updates, with each of them folded in. An
   * update handled as a blocked main thread frees up waited for the page, not the network, for all
   * of the block at most; taking it all off keeps a hitch from drawing remote entities further
   * behind for seconds, and the network's own lateness is in the updates either side. A late timer
   * may be what shows the block, after updates handled at the same instant.
   */
  private foldArrivals(): void {
    const i = this.instant!;
    const interval = 1000 / this.#tickRate;
    const b = this.blocked;
    const blocked = b && b.to === i.at ? (b.to - b.from) / interval : 0;
    let a = i.before;
    for (const late of i.lates) {
      const eased = a ? a.ticks - (Math.min(i.at - a.at, interval) / 1000) * (ARRIVAL_EASE_MS_PER_S / interval) : late - blocked;
      a = { ticks: Math.max(late - blocked, eased), at: i.at };
    }
    this.arrival = a;
  }

  /**
   * @internal The view tick an input or message sent now carries: when remote entities were last
   * drawn, or the interpolation time when none were drawn within the last interpolation delay.
   */
  viewTick(): number {
    const now = this.drawTick();
    const delay = this.serverTick() - now;
    const behind = this.drawnAt === undefined ? -1 : now - this.drawnAt;
    return Math.max(0, Math.min(this.tick, behind >= 0 && behind <= delay ? this.drawnAt! : now));
  }

  // Before the first state update there's nothing on screen to have aimed at. Only native rooms
  // take a message with `to`, and they run no code that could rewind to a view tick.
  private messageView(): number | undefined {
    return this.tickRate > 0 && this.tick > 0 ? this.viewTick() : undefined;
  }

  /**
   * The room's wall clock, `room.now()`, in milliseconds since the epoch, as estimated on the
   * client: from the pong with the lowest round trip among the recent ones, its server time plus
   * half the round trip, carried on by the client's own clock. Undefined before the first pong.
   */
  serverTime(): number | undefined {
    return this.wallOffset === undefined ? undefined : this.clock.now() + this.wallOffset;
  }

  addEventListener<K extends keyof RoomClientEventMap>(type: K, listener: Listener<this, RoomClientEventMap[K]> | null, options?: boolean | AddEventListenerOptions): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions): void {
    super.addEventListener(type, listener, options);
    // After the caller's own code, so listeners it adds alongside get the held messages too.
    if (type === "message" && listener && this.held) queueMicrotask(() => this.release());
  }

  removeEventListener<K extends keyof RoomClientEventMap>(type: K, listener: Listener<this, RoomClientEventMap[K]> | null, options?: boolean | EventListenerOptions): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions): void {
    super.removeEventListener(type, listener, options);
  }

  private release(): void {
    const held = this.held;
    this.held = undefined;
    for (const { message, from } of held ?? []) this.dispatchEvent(new RoomMessageEvent(message, false, from));
  }

  private fire<T>(type: keyof RoomClientEventMap, detail?: T): void {
    this.dispatchEvent(detail === undefined ? new Event(type) : new CustomEvent(type, { detail }));
  }

  /**
   * Sends a message to the room: an ArrayBuffer or any typed array or DataView as a binary
   * message, anything else as JSON. Throws an InvalidStateError before the client is first
   * ready, and a TypeError for a value JSON can't carry, such as a Map, a function or NaN. While
   * the client reconnects, reliable messages wait, up to 64, and go in order once it's open
   * again, or are dropped if it closes instead; unreliable ones are dropped. `to`, 1 to 16 player
   * IDs, sends it to only those players in a native room; any other room closes the connection
   * with 4006 for it.
   */
  send(message: unknown, opts?: { unreliable?: boolean; to?: readonly string[] }): void {
    if (!this.everOpen) throw new IrtError(0, "send() was called before the client was ready; await connect(...) or client.ready first", "", "InvalidStateError");
    const to = opts?.to;
    if (to && !(to.length > 0 && to.length <= MAX_RECIPIENTS)) throw new RangeError(`send() to ${to.length} players; a message goes to 1 to ${MAX_RECIPIENTS}`);
    const { flags, payload } = encodePayload(message, "send()'s message");
    const unreliable = !!opts?.unreliable;
    const type = unreliable ? "unreliable" : "message";
    if (this.#readyState === "closed") return;
    if (this.#readyState !== "open" || !this.transport) {
      if (!unreliable && this.queued.length < MAX_QUEUED) this.queued.push(encodeClient({ type, flags, to: to && [...to], payload }));
      return;
    }
    this.flush();
    this.transport.send(encodeClient({ type, flags, view: to ? undefined : this.messageView(), to: to && [...to], payload }), unreliable);
  }

  /**
   * Passes the leader role of a native room to `player`, with the native room's call `lead`.
   * Rejects with IrtError when this player isn't the leader or `player` isn't connected.
   */
  async lead(player: string): Promise<void> {
    await this.invoke("lead", player);
  }

  /** Marks this player ready in a lobby, or not; rejects with IrtError while it hands off. */
  async setLobbyReady(ready: boolean): Promise<void> {
    await this.invoke("ready", ready);
  }

  /** Starts a lobby's countdown, as its leader, under any start rule. Rejects with IrtError otherwise. */
  async startCountdown(): Promise<void> {
    await this.invoke("start", undefined);
  }

  /** Cancels a lobby's countdown, as its leader. */
  async cancelCountdown(): Promise<void> {
    await this.invoke("cancel", undefined);
  }

  private invoke(name: string, args: unknown, opts?: CallOptions): Promise<any> {
    if (!this.everOpen) throw new IrtError(0, `calls.${name}() was called before the client was ready; await connect(...) or client.ready first`, "", "InvalidStateError");
    if (opts?.signal?.aborted) return Promise.reject(abortError(`call ${name}`, opts.signal));
    if (this.#readyState !== "open" || !this.transport) {
      return Promise.reject(new IrtError(0, `call ${name} failed: the client is ${this.#readyState}`, "", this.#readyState === "closed" ? "InvalidStateError" : "NetworkError"));
    }
    const parse = this.schema.calls.declared ? (this.schema.calls.parse as Record<string, ((raw: unknown) => unknown) | undefined>)[name] : undefined;
    let sent: unknown = args;
    if (parse) {
      // The room checks the same way; this fails early, and sends what the room would hold, such as a quat as { x, y, z, w }.
      try {
        sent = parse(args);
      } catch (e) {
        const why = `the args of ${name} are invalid: ${(e as Error).message}`;
        return Promise.reject(new IrtError(CALL_FAILED_IN_ROOM, `call ${name} failed: ${why}`, why, undefined, { cause: e }));
      }
    }
    const { flags, payload } = encodePayload(sent, `the args of ${name}`);
    this.flush();
    const id = this.nextCall++;
    return new Promise((resolve, reject) => {
      const timeout = opts?.timeout ?? CALL_TIMEOUT;
      const signal = opts?.signal;
      const abort = () => this.endCall(id, abortError(`call ${name}`, signal!, "; it may or may not have run"));
      const timer = this.clock.setTimeout(() => this.endCall(id, new IrtError(0, `call ${name} got no reply within ${timeout} ms`, "", "TimeoutError")), timeout);
      signal?.addEventListener("abort", abort, { once: true });
      this.inflight.set(id, {
        name,
        resolve: (v) => {
          signal?.removeEventListener("abort", abort);
          resolve(v);
        },
        reject: (e) => {
          signal?.removeEventListener("abort", abort);
          reject(e);
        },
        timer,
      });
      this.transport!.send(encodeClient({ type: "call", id, name, flags, view: this.messageView(), payload }), false);
    });
  }

  /** Rejects call `id` with `error`, if it's still in flight. */
  private endCall(id: number, error: IrtError): void {
    const c = this.inflight.get(id);
    if (!c) return;
    this.inflight.delete(id);
    this.clock.clearTimeout(c.timer);
    c.reject(error);
    this.callEnded();
  }

  private failCalls(why: string): void {
    for (const [id, c] of this.inflight) {
      this.clock.clearTimeout(c.timer);
      c.reject(new IrtError(0, `call ${c.name} failed: ${why}; it may or may not have run`));
      this.inflight.delete(id);
    }
    this.callEnded();
  }

  private callEnded(): void {
    for (const w of [...this.callWaiters]) w();
  }

  /** Resolves once every call in flight now has settled, or after `ms`. */
  private callsSettled(ms: number): Promise<void> {
    const ids = [...this.inflight.keys()];
    if (ids.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const check = () => {
        if (ids.some((id) => this.inflight.has(id))) return;
        done();
      };
      const done = () => {
        this.clock.clearTimeout(timer);
        this.callWaiters.delete(check);
        resolve();
      };
      const timer = this.clock.setTimeout(done, ms);
      this.callWaiters.add(check);
    });
  }

  private settleCall(id: number, ok: boolean, value: unknown): void {
    const c = this.inflight.get(id);
    if (!c) return;
    this.inflight.delete(id);
    this.clock.clearTimeout(c.timer);
    if (ok) c.resolve(value);
    else c.reject(new IrtError(CALL_FAILED_IN_ROOM, `call ${c.name} failed in the room: ${value as string}`, value as string));
    this.callEnded();
  }

  /**
   * Closes the connection for good, sending this player's unsent owner writes first. The room
   * takes it as the player leaving on purpose, so their presence ends at once. Before the client
   * is ready, `ready` rejects with an AbortError.
   */
  close(): void {
    if (this.#readyState === "closed") return;
    this.flush();
    this.finish(new IrtError(1000, "the client closed", "", "AbortError"), true);
    this.transport?.close(1000, "left");
  }

  /**
   * Predicts an entity this client controls, such as its player, with the stepper the room
   * runs. `find` picks it from the client's view. With `sample`, the prediction samples an input
   * once per room tick and sends it; without, call `push` once per tick yourself.
   */
  predict<I, K extends Kind<any> = Kind>(stepper: Stepper<I>, opts: PredictOptions<I, RoomClient<S, P, C>, K>): Prediction<I, K> {
    if (!this.everOpen) throw new IrtError(0, "predict() was called before the client was ready; await connect(...) or client.ready first", "", "InvalidStateError");
    this.needTicks("predict");
    // Inputs are numbered per client, and two predictions would each send one for the same ticks.
    if ([...this.predicting].some((p) => p.running)) {
      throw new IrtError(0, "predict: this client already has a running prediction; stop() it before predicting again", "", "InvalidStateError");
    }
    const p = new Prediction<I, K>(this, this.clock, stepper, () => opts.find(this), opts.sample, opts.idle, opts.warnOnDivergence);
    this.predicting.add(p);
    return p;
  }

  /** Every prediction `predict` made on this client, stopped ones included, since they still reconcile. */
  get predictions(): ReadonlySet<Prediction<any, any>> {
    return this.predicting;
  }

  /**
   * Interpolates numeric, angle and quat fields of remote entities of a kind between state
   * updates, for rendering: an angle the short way round, a quat by normalised lerp on the same side.
   */
  interpolate<K extends Kind<any>, F extends SmoothField<K>>(kind: K, fields: readonly F[]): Interpolator<K, F> {
    this.needTicks("interpolate");
    const i = new Interpolator<K, F>(this, kind, fields, () => this.clock.now());
    this.interpolators.add(i as unknown as Interpolator);
    return i;
  }

  /** Throws for a room the client knows has no ticks; before the first welcome it can't tell. */
  private needTicks(what: string): void {
    if (this.protocol > 0 && this.tickRate === 0) throw new IrtError(0, `room ${this.id} has no ticks, so there's nothing to ${what} by; give its room type a tickRate`, "", "InvalidStateError");
  }

  /**
   * Sends this player's unsent owner writes now, rather than when the client would. A call, `send`
   * and `close` do it first, so the room has a player's writes before what follows them; only an
   * unreliable message can overtake them.
   */
  flush(): void {
    this.clock.clearTimeout(this.writeTimer);
    this.writeTimer = undefined;
    this.sendWrites();
  }

  /**
   * What the client waits on: the names of its calls in flight, and whether owner writes wait
   * for their timer to be sent. @irtio/testing's settle() ticks until neither is left.
   * @internal
   */
  get unsettled(): { calls: string[]; writes: boolean } {
    // finish() clears the write timer without forgetting it.
    return { calls: [...this.inflight.values()].map((c) => c.name), writes: (this.writeTimer !== undefined || this.writeQueued) && this.#readyState !== "closed" };
  }

  /**
   * Sends owner writes at most once per room tick, since the room applies them at the tick. A
   * room without ticks applies them as they arrive, so they go at the end of the task that made
   * them, and a burst, such as a drag, at most once per WRITE_GAP.
   */
  private scheduleWrites(): void {
    if (this.writeTimer !== undefined || this.writeQueued) return;
    const gap = this.#tickRate > 0 ? 1000 / this.#tickRate : WRITE_GAP;
    const wait = this.lastWriteAt + gap - this.clock.now();
    if (this.#tickRate > 0 || wait > 0) {
      this.writeTimer = this.clock.setTimeout(() => {
        this.writeTimer = undefined;
        this.sendWrites();
      }, Math.max(0, wait));
      return;
    }
    this.writeQueued = true;
    queueMicrotask(() => {
      if (this.writeQueued) this.sendWrites();
    });
  }

  private sendWrites(): void {
    this.writeQueued = false;
    // While reconnecting, writes wait in the store; the resync drops them.
    if (this.#readyState !== "open" || !this.transport) return;
    const writes = this.entities.takeWrites();
    if (writes.length === 0) return;
    this.lastWriteAt = this.clock.now();
    for (let i = 0; i < writes.length; i += MAX_WRITES) {
      const part = writes.slice(i, i + MAX_WRITES);
      const seq = this.#protocol >= WRITE_SEQ_PROTOCOL ? ++this.writeSeq : undefined;
      if (seq !== undefined) this.entities.sentWrites(seq, part);
      this.transport.send(encodeClient({ type: "write", writes: part.map(({ id, changes }) => ({ id, changes })), seq }), false);
    }
  }

  /**
   * @internal The sequence number of the next input sent on this client. It's the client's, not
   * a prediction's, since the room drops an input whose number isn't above the last it queued.
   */
  nextInputSeq(): number {
    return ++this.inputSeq;
  }

  /** @internal */
  sendRaw(data: Uint8Array, unreliable: boolean): void {
    if (this.#readyState === "open") this.transport?.send(data, unreliable);
  }

  private async open(): Promise<void> {
    let token = this.opts.token;
    if (token === undefined) {
      const turn = await this.guests.turn();
      this.minted = turn.done;
      if (this.#readyState === "closed") {
        this.mintEnded();
        return;
      }
      token = turn.token ?? "";
    }
    // A room URL on rooms.irt.io says which region's routers to dial. A custom dial, as in
    // tests and simulateNetwork, dials the room URL as it is.
    if (this.dialUrl === this.url && !this.opts.dial) {
      this.dialUrl = await resolveConnect(this.url);
      if (this.#readyState === "closed") {
        this.mintEnded();
        return;
      }
    }
    let t: Transport;
    try {
      t = metered(await this.dial(this.dialUrl), this.stats);
      this.#transportKind = t.kind;
    } catch (e) {
      this.mintEnded();
      // The region resolved or moved to may be gone; the next attempt asks again.
      this.dialUrl = this.url;
      if (this.#readyState === "closed") return;
      if (!this.everOpen) {
        // A dial that refuses, such as simulateNetwork against a remote router, says why itself.
        this.finish(e instanceof IrtError ? e : new IrtError(0, `can't reach room ${this.url}: ${(e as Error).message}`, "", undefined, { cause: e }));
        return;
      }
      this.retry("backoff");
      return;
    }
    if (this.#readyState === "closed") {
      t.close(1000, "left");
      return;
    }
    this.transport = t;
    t.onmessage = (data) => {
      if (this.transport === t) this.receive(data);
    };
    t.onclose = (code, reason) => {
      if (this.transport === t) this.dropped(code, reason);
    };
    t.send(
      encodeClient({
        type: "hello",
        version: PROTOCOL_VERSION,
        project: this.address.slug,
        room: this.id,
        token,
        schemaHash: this.schema.hash,
        resume: this.storeGeneration,
        roomType: this.opts.type,
      }),
      false,
    );
  }

  /** Ends this client's turn to mint a guest, if it has one, so another client can take it. */
  private mintEnded(): void {
    this.minted?.();
    this.minted = undefined;
  }

  private dropped(code: number, reason: string): void {
    this.mintEnded();
    this.transport = undefined;
    this.#asleep = false;
    this.waking = false;
    this.failCalls("the connection dropped");
    this.clock.clearTimeout(this.pingTimer);
    if (this.#readyState === "closed") return;
    const after = reconnectAfter(code);
    if (after === "never") {
      this.finish(new IrtError(code, closeMessage(code, reason), reason));
      return;
    }
    this.joinStart = this.clock.now();
    this.joinStarted = false;
    this.retry(after);
    this.dispatchEvent(new RoomCloseEvent("reconnecting", code, reason, false));
  }

  private retry(after: "now" | "backoff"): void {
    this.#readyState = this.everOpen ? "reconnecting" : "connecting";
    // The room tells a new connection the leader after its first update.
    this.presence.lead("");
    const n = this.attempts++;
    const delay = after === "now" && n === 0 ? 0 : Math.min(MAX_BACKOFF, 250 * 2 ** n) * (0.5 + (this.opts.random ?? Math.random)() / 2);
    this.timer = this.clock.setTimeout(() => void this.open(), delay);
  }

  private finish(error: IrtError, clean = false): void {
    this.mintEnded();
    this.#readyState = "closed";
    this.queued = [];
    this.clock.clearTimeout(this.readyTimer);
    this.clock.clearTimeout(this.timer);
    this.clock.clearTimeout(this.pingTimer);
    this.clock.clearTimeout(this.writeTimer);
    this.failCalls("the client left the room");
    this.presence.lead("");
    this.rejectReady(error);
    this.dispatchEvent(new RoomCloseEvent("close", error.code, error.reason, clean, clean ? undefined : error));
  }

  private receive(data: Uint8Array): void {
    let m: ServerMessage;
    try {
      m = decodeServer(data);
    } catch {
      this.transport?.close(CloseCode.VersionUnsupported, "malformed message from the router");
      return;
    }
    switch (m.type) {
      case "status":
        if (m.status === "waking") {
          this.joinStarted = true;
          this.#readyState = "waking";
          this.fire("waking");
        }
        break;
      case "welcome":
        this.welcome(m);
        break;
      case "moved":
        this.dialUrl = movedUrl(this.url, m.connect) ?? this.dialUrl;
        break;
      case "sleeping":
        this.#asleep = true;
        this.clock.clearTimeout(this.pingTimer);
        this.pingTimer = this.clock.setTimeout(() => this.ping(0), SLEEP_PING_INTERVAL);
        this.fire("sleep");
        break;
      case "state":
        this.part(m.part, data.length);
        break;
      case "message":
      case "unreliable": {
        let message: unknown = m.payload;
        if (m.flags & FLAG_JSON) {
          try {
            message = JSON.parse(decoder.decode(m.payload));
          } catch {
            return;
          }
        }
        if (!this.held) this.dispatchEvent(new RoomMessageEvent(message, m.type === "unreliable", m.from));
        else if (m.type === "message" && this.held.length < MAX_HELD) this.held.push({ message, from: m.from });
        break;
      }
      case "leader":
        this.presence.lead(m.player);
        break;
      case "lobby":
        this.#lobby = m.lobby;
        this.fire("lobby", m.lobby);
        break;
      case "handoff":
        this.follow(m.room, m.roomType || DEFAULT_ROOM_TYPE, m.stay);
        break;
      case "pong":
        // The router answers while the room sleeps, without the room's tick.
        if (!this.#asleep) this.pong(m.clientTime, m.tick, m.serverTime);
        break;
      case "wrote":
        this.entities.wroteUpTo(m.seq);
        break;
      case "ack":
        for (const p of this.predicting) p.ack(m.tick, m.seq);
        break;
      case "voice":
        this.#voice = { url: m.url, token: m.token };
        this.fire("voice", this.#voice);
        break;
      case "peers":
        this.#peers = { speakers: m.speakers, listeners: m.listeners };
        this.fire("peers", this.#peers);
        break;
      case "reply": {
        let value: unknown = m.payload;
        if (m.flags & FLAG_JSON) {
          try {
            value = JSON.parse(decoder.decode(m.payload));
          } catch {
            return;
          }
        }
        this.settleCall(m.id, true, value);
        break;
      }
      case "error":
        this.settleCall(m.id, false, m.message);
        break;
    }
  }

  private follow(room: string, type: string, stay: boolean): void {
    const url = roomUrl(this.address.project, room);
    const next = new RoomClient(url, {
      ...this.opts,
      type: type === DEFAULT_ROOM_TYPE ? undefined : type,
      token: this.opts.token ?? this.guests.get(),
      schema: this.opts.targets?.[type] ?? defineSchema({}),
      signal: undefined,
    });
    next.ready.then(
      async () => {
        if (!stay) {
          await this.callsSettled(HANDOFF_CALL_WAIT);
          this.close();
        }
        this.fire<Handoff>("handoff", {
          room,
          url,
          type,
          client: next,
          as: <S extends Kind<any>, P extends Kind<any>, C extends Calls<any>>(schema: Schema<S, P, C>) => {
            // The room checked the hash of the schema the client connected with at hello.
            if (schema.hash !== next.schema.hash) {
              throw new Error(`room ${room} of type ${type} has schema hash ${hex(next.schema.hash)}, not ${hex(schema.hash)}, the hash of the schema passed to as(); pass the schema targets gives ${type}`);
            }
            return next as unknown as ReadyRoomClient<S, P, C>;
          },
        });
      },
      (error: IrtError) =>
        this.fire<Handoff>("handoff", {
          room,
          url,
          type,
          error,
          as: () => {
            throw error;
          },
        }),
    );
  }

  private welcome(m: Extract<ServerMessage, { type: "welcome" }>): void {
    // A welcome on an open connection means the room restarted, so calls to the old one won't be
    // answered, unless the room was asleep: the router holds those calls and sends them on now.
    if (this.#asleep) this.waking = true;
    else this.failCalls("the room restarted");
    this.#asleep = false;
    this.#readyState = "open";
    this.attempts = 0;
    this.#connection = m.connection;
    this.#player = m.player;
    this.entities.player = m.player;
    // The router doesn't know the room's tick, so a welcome's tick is 0. Within one generation the
    // room's ticks carry on across a reconnect, so the estimate from earlier pongs still holds.
    if (m.generation !== this.#generation || m.tickRate !== this.#tickRate) {
      this.setOffset(m.tickRate > 0 ? m.tick - this.clock.now() / (1000 / m.tickRate) : 0, false);
      this.ponged = false;
    }
    const resume = this.storeGeneration > 0 && m.generation === this.storeGeneration;
    // Resuming, the room's ticks and the client's entities carry on, so interpolation does too,
    // from what it has; otherwise everything it held was of another room's tick count.
    if (!resume) {
      this.arrival = undefined;
      this.instant = undefined;
      this.drawClock = undefined;
      for (const i of this.interpolators) i.reset();
    }
    this.#protocol = m.version;
    // A new connection numbers its write messages from 1, and the room counts them afresh.
    this.writeSeq = 0;
    this.entities.trackWrites(m.version >= WRITE_SEQ_PROTOCOL);
    this.#generation = m.generation;
    this.#tickRate = m.tickRate;
    this.pings = [];
    this.#jitter = 0;
    this.#voice = undefined;
    if (this.#peers.speakers.length + this.#peers.listeners.length > 0) {
      this.#peers = { speakers: [], listeners: [] };
      this.fire("peers", this.#peers);
    }
    this.synced = false;
    this.pending = [];
    this.pendingKinds.clear();
    if (m.guestToken) this.guests.keep(m.guestToken);
    this.mintEnded();
    for (const p of this.predicting) p.reset();
    // Another connection's draws may be on another room's tick count.
    this.drawnAt = undefined;
    // The room waits for this as the connection's first message; any other gets a full reset.
    if (resume) {
      const ids: number[] = [];
      for (const id of this.entities.ids()) if (id !== SHARED_ID && id !== PRIVATE_ID) ids.push(id);
      this.transport?.send(encodeClient({ type: "resume", update: this.#update, ids: ids.sort((a, b) => a - b) }), false);
    } else {
      this.storeGeneration = 0;
    }
    this.ping(3);
  }

  private ping(burst: number): void {
    this.transport?.send(encodeClient({ type: "ping", clientTime: this.clock.now(), rtt: this.rttEstimate }), true);
    // A welcome on an open connection, such as the wake's, starts a new burst over the old timer.
    this.clock.clearTimeout(this.pingTimer);
    // Until a pong measures the round trip, inputs go by a guess at the room's clock and all land
    // late, and no ack can say so. A burst whose pings were all lost, as on a lossy link, goes on
    // backing off from 100 ms rather than waiting PING_INTERVAL for the next.
    const unanswered = !this.ponged && !this.#asleep && burst <= 1;
    const next = burst > 1 ? 100 : this.#asleep ? SLEEP_PING_INTERVAL : unanswered ? Math.min(PING_INTERVAL, 100 * 2 ** (2 - burst)) : PING_INTERVAL;
    this.pingTimer = this.clock.setTimeout(() => this.ping(unanswered ? burst - 1 : Math.max(0, burst - 1)), next);
  }

  private pong(clientTime: number, tick: number, serverTime: number | undefined): void {
    const now = this.clock.now();
    const rtt = now - clientTime;
    const interval = 1000 / this.#tickRate;
    // A pong far slower than the fastest lately may have waited out a stalled room host, whose
    // skipped ticks its midpoint can't tell from a slow link. One more ping at once does, rather
    // than sending inputs and drawing by the old clock until the next.
    const slow = this.ponged && !this.repinged && !this.#asleep && rtt > 2 * this.rttEstimate + 50;
    this.repinged = slow;
    if (slow) {
      this.clock.clearTimeout(this.pingTimer);
      this.pingTimer = this.clock.setTimeout(() => this.ping(0), 100);
    }
    // The room answers between ticks, on average half a tick after `tick` ran.
    const offset = this.#tickRate > 0 ? tick + 0.5 + rtt / 2 / interval - now / interval : 0;
    // A sample bounds the offset to within half a tick and half its round trip. One whose bounds
    // miss the new one's is from before the room's tick jumped, as when a stalled room host skips
    // ticks; kept, a low round trip would hold the estimate there for PING_SAMPLES pings.
    if (this.#tickRate > 0) {
      const bound = (r: number) => 0.5 + r / 2 / interval;
      this.pings = this.pings.filter((p) => Math.abs(p.offset - offset) <= bound(p.rtt) + bound(rtt));
    }
    this.pings.push({ rtt, offset, wall: serverTime === undefined ? undefined : serverTime + rtt / 2 - now });
    if (this.pings.length > PING_SAMPLES) this.pings.shift();
    const best = this.pings.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    this.rttEstimate = best.rtt;
    const mean = this.pings.reduce((sum, p) => sum + p.rtt, 0) / this.pings.length;
    this.#jitter = this.pings.reduce((sum, p) => sum + Math.abs(p.rtt - mean), 0) / this.pings.length;
    this.setOffset(best.offset, this.ponged, this.measured);
    this.measured = true;
    this.wallOffset = best.wall;
    this.ponged = true;
  }

  private part(bytes: Uint8Array, size: number): void {
    const flags = bytes[0] ?? 0;
    const fresh = PART_RESET | PART_RESUME;
    if (!this.synced) {
      if (!(flags & fresh)) return;
      this.synced = true;
    }
    if (flags & fresh) {
      this.pending = [];
      this.pendingKinds.clear();
      this.pendingReset = (flags & PART_RESET) !== 0;
      this.pendingResume = (flags & PART_RESUME) !== 0;
      this.incoming = { parts: 0, bytes: 0 };
    }
    this.incoming.parts++;
    this.incoming.bytes += size;
    if (flags & PART_DEFLATE) {
      try {
        bytes = inflatePart(bytes);
      } catch {
        this.transport?.close(CloseCode.VersionUnsupported, "malformed state update part");
        return;
      }
    }
    const reset = this.pendingReset;
    const decoded = decodePart(
      bytes,
      this.schema,
      (id) => (this.pendingKinds.has(id) ? this.pendingKinds.get(id) : reset ? undefined : this.entities.kindOf(id)),
    );
    if (decoded.generation !== this.#generation) return;
    for (const op of decoded.ops) {
      if (op.op === "enter") this.pendingKinds.set(op.id, op.kind);
      else if (op.op === "leave") this.pendingKinds.set(op.id, undefined);
      this.pending.push(op);
    }
    if (!(decoded.flags & PART_END)) return;
    const ops = this.pending;
    this.pending = [];
    this.pendingKinds.clear();
    this.pendingReset = false;
    const resumed = this.pendingResume;
    this.pendingResume = false;
    this.#tick = decoded.tick;
    this.#update = decoded.update;
    this.storeGeneration = decoded.generation;
    // Until the first pong, the tick just applied is a better estimate than the welcome's.
    // After a restart, half the round trip measured before it makes the first pong of the new
    // generation move the estimate little, so a prediction carrying the move hardly draws it.
    if (!this.ponged && this.#tickRate > 0) {
      const interval = 1000 / this.#tickRate;
      this.setOffset(decoded.tick + (this.measured ? this.rttEstimate / 2 / interval : 0) - this.clock.now() / interval, false, this.measured);
    }
    if (this.#tickRate > 0) this.arrived(decoded.tick);
    this.stats.lastUpdate = { update: decoded.update, tick: decoded.tick, ...this.incoming, full: reset };
    this.incoming = { parts: 0, bytes: 0 };
    if (reset || resumed) {
      for (const p of this.predicting) p.reset();
      if (reset) for (const i of this.interpolators) i.reset();
      this.drawnAt = undefined;
    }
    const events = this.entities.apply(ops, reset);
    // Nothing was heard while disconnected, so an entity that changed since isn't one that rested.
    for (const i of this.interpolators) i.record(decoded.tick, events, resumed);
    this.entities.emit(events);
    this.presence.update(events);
    const emitted = ops.filter((op) => op.op === "event");
    if (emitted.length > 0) for (const p of this.predicting) p.received(decoded.tick, emitted);
    for (const p of this.predicting) p.updated(decoded.tick);
    if (reset || resumed) {
      if (this.joinStart !== undefined) {
        this.#joinTime = { ms: this.clock.now() - this.joinStart, started: this.joinStarted };
        this.joinStart = undefined;
      }
      const waking = this.waking;
      const reconnected = this.everOpen;
      this.waking = false;
      this.everOpen = true;
      this.clock.clearTimeout(this.readyTimer);
      for (const m of this.queued) this.transport?.send(m, false);
      this.queued = [];
      if (waking) this.fire("wake");
      else this.dispatchEvent(new RoomOpenEvent(reconnected));
      this.resolveReady(this);
      forgetReload();
    }
    this.fire<StateUpdate>("update", this.#tickRate > 0 ? { update: decoded.update, tick: decoded.tick } : { update: decoded.update });
  }
}

/** A message or call's args as sent: bytes as they are, anything else as JSON. */
function encodePayload(value: unknown, what: string): { flags: number; payload: Uint8Array } {
  if (value instanceof Uint8Array) return { flags: 0, payload: value };
  if (value instanceof ArrayBuffer) return { flags: 0, payload: new Uint8Array(value) };
  if (ArrayBuffer.isView(value)) return { flags: 0, payload: new Uint8Array(value.buffer, value.byteOffset, value.byteLength) };
  checkJson(value, what, new Set());
  return { flags: FLAG_JSON, payload: encoder.encode(JSON.stringify(value ?? null)) };
}

/**
 * Throws a TypeError for what JSON.stringify would drop or mangle without an error, such as a
 * Map or Set, which would arrive as `{}`. Plain objects, arrays, class instances with fields and
 * objects with `toJSON` pass; undefined fields are left out, as JSON does.
 */
function checkJson(v: unknown, at: string, seen: Set<object>): void {
  if (v === null || v === undefined || typeof v === "string" || typeof v === "boolean") return;
  if (typeof v === "number") {
    if (Number.isFinite(v)) return;
    throw new TypeError(`${at} is ${v}, which JSON can't carry`);
  }
  if (typeof v !== "object") throw new TypeError(`${at} is a ${typeof v}, which JSON can't carry`);
  if (typeof (v as { toJSON?: unknown }).toJSON === "function") return;
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) throw new TypeError(`${at} is bytes inside JSON; send bytes as the whole message, or encode them`);
  if (seen.has(v)) throw new TypeError(`${at} refers to itself, which JSON can't carry`);
  const proto = Object.getPrototypeOf(v);
  if (!Array.isArray(v) && proto !== Object.prototype && proto !== null && Object.keys(v).length === 0) {
    throw new TypeError(`${at} is a ${(v as object).constructor?.name ?? "object"} with no fields, which would arrive as {}; send plain objects and arrays`);
  }
  seen.add(v);
  if (Array.isArray(v)) v.forEach((x, i) => checkJson(x, `${at}[${i}]`, seen));
  else for (const [k, x] of Object.entries(v)) checkJson(x, `${at}.${k}`, seen);
  seen.delete(v);
}

/** Inflates a `PART_DEFLATE` part into a plain one, refusing ops past MAX_PART. */
function inflatePart(part: Uint8Array): Uint8Array {
  const at = opsOffset(part);
  // A fixed buffer one byte longer than the limit, so inflating can't take more memory than that.
  const ops = inflateSync(part.subarray(at), { out: new Uint8Array(MAX_PART + 1) });
  if (ops.length > MAX_PART) throw new ProtocolError(`a state update part inflates past ${MAX_PART} bytes`);
  const out = new Uint8Array(at + ops.length);
  out.set(part.subarray(0, at));
  out[0] = part[0]! & ~PART_DEFLATE;
  out.set(ops, at);
  return out;
}

const RELOADED = "irt.reloaded";

/**
 * Reloads the page to load the live build's site after a 4004, at most once until a connection
 * succeeds, and returns whether it did. A room still on an older build refuses the new site's
 * clients until it hibernates, so reloading on every 4004 would loop.
 */
export function reloadForNewBuild(): boolean {
  if (typeof location === "undefined") return false;
  try {
    if (sessionStorage.getItem(RELOADED)) return false;
    sessionStorage.setItem(RELOADED, "1");
  } catch {
    // Without storage there's no way to tell a second reload from the first, so don't risk a loop.
    return false;
  }
  location.reload();
  return true;
}

function forgetReload(): void {
  try {
    if (typeof sessionStorage !== "undefined") sessionStorage.removeItem(RELOADED);
  } catch {
    // Blocked storage; reloadForNewBuild doesn't reload then either.
  }
}

function closeMessage(code: number, reason: string): string {
  const what: Record<number, string> = {
    [CloseCode.VersionUnsupported]: "the router doesn't support this client SDK's protocol version; update @irtio/client",
    [CloseCode.TokenInvalid]: "the player token is invalid or expired",
    [CloseCode.RoomNotFound]: "the room doesn't exist",
    [CloseCode.RoomFull]: "the room is full",
    [CloseCode.RoomHibernated]: "the room hibernated by its own request; connect again to rejoin it",
    [CloseCode.Kicked]: "the room kicked this connection",
    [CloseCode.RoomStopped]: "the room stopped",
    [CloseCode.SpendingLimit]: "the project is over its spending limit",
    [CloseCode.Banned]: "the player is banned from this project",
    [CloseCode.RoomBanned]: "the player is banned from this room",
    [CloseCode.RoomTypeMismatch]: "the room is of another room type than the client's type, or the build has no such type",
  };
  if (code === CloseCode.SchemaMismatch) {
    return `the client's schema differs from the room build's${reason ? ` (${reason})` : ""}: rebuild and redeploy the client and room together`;
  }
  return `${what[code] ?? `connection closed with ${code}`}${reason ? ` (${reason})` : ""}`;
}

function hex(hash: bigint): string {
  return hashHex(hash);
}

/** `clock` with each timer that fires more than BLOCKED_MS after its time reported to `blocked`. */
function watchBlocks(clock: Clock, blocked: (from: number, to: number) => void): Clock {
  return {
    now: () => clock.now(),
    setTimeout: (fn, ms) => {
      const due = clock.now() + Math.max(0, ms);
      return clock.setTimeout(() => {
        const now = clock.now();
        if (now - due > BLOCKED_MS) blocked(due, now);
        fn();
      }, ms);
    },
    clearTimeout: (timer) => clock.clearTimeout(timer),
  };
}
