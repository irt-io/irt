import {
  type CallFunctions,
  type CallOptions,
  type CallReply,
  type Calls,
  CLIENT_MESSAGE_TYPES,
  CloseCode,
  type Collection,
  decodePart,
  decodeServer,
  defaultValue,
  DEFAULT_ROOM_TYPE,
  encodeClient,
  FLAG_JSON,
  type Kind,
  type LobbyState,
  MAX_PART,
  MAX_WRITES,
  type Op,
  opsOffset,
  type PlayerData,
  MIN_PROTOCOL_VERSION,
  PART_DEFLATE,
  PART_END,
  PART_RESET,
  PART_RESUME,
  PROTOCOL_VERSION,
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
import { checkToken, type ClientLeaderboard, DataClient, type GuestTokens, storedGuestToken, type TestDataOptions, tokenProblem } from "./data.js";
import { abortError, IrtError, report } from "./error.js";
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
   * The room type the client expects, the one whose schema `schema` is; the build's `default`
   * type when left out. A room of another type closes the connection with 4015.
   */
  type?: string;
  /**
   * A player token from the game's backend, or a function that returns one, called on every
   * connect and reconnect, so a page can outlive one token. Without one, the client joins as a guest.
   */
  token?: string | (() => string | Promise<string>);
  /**
   * Where a guest's token is kept: `"tab"`, the default, keeps it in sessionStorage, so each tab
   * is its own player and keeps it across reloads; `"browser"` keeps it in localStorage, so every
   * tab of a browser is one player, the newest tab's connection closing an older one's with 4012.
   * Unused with a `token`.
   */
  guest?: "browser" | "tab";
  /** The schema from defineSchema, the same module the room's defineRoom uses. */
  schema?: Schema<S, P, C>;
  /**
   * In place of `schema`, the schemas of several room types by type name, for a room whose type
   * the page doesn't know, such as one a join code names. The room's first reply says its type,
   * and the client takes that type's schema before any state; `type` then reads it. A room of a
   * type left out closes the connection with 4015. `type`, if given, is the type a room created
   * by connecting gets, else `default`, else the first type listed.
   */
  schemas?: Readonly<Record<string, Schema<any, any, any>>>;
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
  /** Defaults for this connection's calls: `wait: false` fails calls made while reconnecting, unless a call's own `wait` says otherwise. */
  calls?: Pick<CallOptions, "wait">;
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
  /**
   * Makes the client a handoff connects to the next room, given that room's URL and the options
   * the client would connect with, so a test can follow its player there with a client of its own.
   */
  follow?: (url: string, init: DevConnectInit<any, any, any>) => RoomClient<any, any, any>;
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
 * The close code of a connection the client gave up on, a connect that took too long or a
 * stalled one: not 1000, which tells the room the player left on purpose. Browsers let a page
 * close a WebSocket only with 1000 or 3000 to 4999.
 */
const TIMED_OUT = 3000;
const PING_INTERVAL = 2000;
/**
 * How long the client waits to hear anything after a ping before it takes the link for stalled
 * and reconnects: five pings' worth while the room is awake. A link that stalls
 * without closing, as when a phone leaves wifi or a NAT forgets the connection, gives no other
 * sign.
 */
const PING_DEADLINE = 10_000;
/**
 * How often the client checks on a ping it has heard nothing since, pinging again while the room
 * sleeps, so a lost ping or pong at the 15-second sleep pace isn't taken for a stall: the
 * deadline spans four tries.
 */
const STALL_CHECK = 2500;
/**
 * A deadline timer this late shows the page itself was frozen or throttled, as a background tab
 * is, so what arrived meanwhile may not have been read yet; the client waits again.
 */
const FROZEN_MS = 1000;
/**
 * Past this wait after a ping, `rtt` grows by the time beyond it: two pings, so one lost on a
 * lossy link doesn't show.
 */
const STALE_RTT = 2 * PING_INTERVAL;
/**
 * How long a reconnect waits from its dial to `welcome`: the router gives a wake 10 seconds
 * before closing with 4010, and a dial or `hello` that stalls gives no other sign.
 */
const WELCOME_DEADLINE = 15_000;
/** While the room sleeps only the router answers, so pings just keep the connection open. */
const SLEEP_PING_INTERVAL = 15_000;
const PING_SAMPLES = 8;
/**
 * Slow pongs in a row that are re-measured rather than counted; the next counts, slow or not, as
 * the link's. A room host stalled at a fresh room's start answered late for over a second, so
 * the one follow-up was slow too, and counted, it held inputs and reckoning half a second ahead
 * for the 8 seconds `recentRtt` keeps it.
 */
const SLOW_PONGS = 5;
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
 * The most reliable messages and calls that wait while the client reconnects; past it, messages
 * are dropped and calls fail. 64 is what the router holds for a sleeping room, and more than a
 * few seconds of a game's reliable messages.
 */
const MAX_QUEUED = 64;
/** The largest message the router takes, in bytes; a larger one closes the connection with 4005. */
const MAX_MESSAGE = 64 * 1024;
/**
 * Messages a second the router takes from a connection, of every kind, with a burst of as many;
 * past it, it closes the connection with 4005.
 */
const MESSAGE_RATE = 240;
/** The rate the client warns past, short of MESSAGE_RATE so the warning comes before the close. */
const WARN_RATE = 200;
/** What each client message type is to a game, for the rate warning. */
const MESSAGE_USES: Record<number, string> = {
  [CLIENT_MESSAGE_TYPES.input]: "inputs",
  [CLIENT_MESSAGE_TYPES.typedInput]: "inputs",
  [CLIENT_MESSAGE_TYPES.write]: "owner writes",
  [CLIENT_MESSAGE_TYPES.message]: "send()",
  [CLIENT_MESSAGE_TYPES.unreliable]: "send()",
  [CLIENT_MESSAGE_TYPES.call]: "calls",
  [CLIENT_MESSAGE_TYPES.ping]: "pings",
};
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Connects to the room at `input`, a room URL such as `https://rooms.irt.io/my-game/main`, and resolves
 * once the client holds the room's full state, so `state` and `private` are set. Rejects with
 * IrtError when the router can't be reached, when it closes with a code the client doesn't
 * reconnect after, after `timeout`, or when `signal` aborts. After that first state, the client
 * reconnects by itself. Throws a TypeError for a URL that isn't absolute.
 */
export async function connect<M extends Readonly<Record<string, Schema<any, any, any>>>>(
  input: string | URL,
  init: Omit<ConnectInit, "schema" | "schemas" | "type"> & { schemas: M; type?: keyof M & string },
): Promise<RoomClientOfSchemas<M>>;
export async function connect<S extends Kind<any> = Kind<{}>, P extends Kind<any> = Kind<{}>, C extends Calls<any> = Calls>(
  input: string | URL,
  init?: ConnectInit<S, P, C>,
): Promise<ReadyRoomClient<S, P, C>>;
export async function connect(input: string | URL, init: ConnectInit<any, any, any> = {}): Promise<unknown> {
  return new RoomClient(input, init).ready;
}

/**
 * The client `connect()` resolves to given `schemas`: one typed for each type's schema, told
 * apart by `type`, as `if (room.type === "match")` narrows it.
 */
export type RoomClientOfSchemas<M extends Readonly<Record<string, Schema<any, any, any>>>> = {
  [T in keyof M & string]: RoomClientOf<M[T]> & { readonly type: T };
}[keyof M & string];

/** A client that has been ready, as `connect` resolves to: `state` and `private` are set. */
export type ReadyRoomClient<S extends Kind<any> = Kind, P extends Kind<any> = Kind, C extends Calls<any> = Calls> = RoomClient<S, P, C> & {
  readonly state: ClientEntity<S>;
  readonly private: OwnedEntity<P>;
};

/**
 * The client `connect()` resolves to for a room declared with `schema`, so a variable or a JSDoc
 * `@type` can name it from the schema: `RoomClientOf<typeof schema>`.
 */
export type RoomClientOf<Sc extends Schema<any, any, any>> = Sc extends Schema<infer S, infer P, infer C> ? ReadyRoomClient<S, P, C> : never;

export class RoomClient<S extends Kind<any> = Kind, P extends Kind<any> = Kind, C extends Calls<any> = Calls> extends EventTarget {
  /** The room's URL. */
  readonly url: string;
  /** The room's ID, the last segment of its URL. */
  readonly id: string;
  /** The room's project URL, its URL without the room ID. */
  readonly project: string;
  /**
   * The schema's calls as functions: `await room.calls.buy({ item })` sends `buy` and resolves to
   * the room's reply. Args of a call declared with call() are checked before they're sent, as the
   * room checks them, and sent as the room would hold them. A call rejects with IrtError when the
   * args fail that check, the room rejects them or the handler throws (OperationError), after its
   * timeout (TimeoutError), when its signal aborts (AbortError), or when the connection drops
   * first (NetworkError): then the call may or may not have run, and it isn't retried. A call made
   * while the client reconnects waits to be sent once it's open again, up to 64 with the waiting
   * messages, unless its `wait` or the connection's `calls.wait` is false.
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

  #schema: Schema<S, P, C>;
  #type: string;
  /** Given `schemas`, until a welcome says the room's type. */
  #choosing = false;
  #readyState: ReadyState = "connecting";
  #connection = 0;
  #player = "";
  #generation = 0;
  #tickRate = 0;
  #tick = 0;
  #update = 0;
  /** Read as `rtt`; not a #private field, so a test can raise it. */
  private rttEstimate = 0;
  /** The sequence of the last write message sent on this connection. */
  private writeSeq = 0;
  #jitter = 0;
  #transportKind: TransportKind | undefined;
  #joinTime: { ms: number; started: boolean } | undefined;
  #protocol = 0;
  #voice: { url: string; token: string } | undefined;
  #peers: VoicePeers = { speakers: [], listeners: [] };
  #lobby: LobbyState | undefined;
  #asleep = false;
  /** send()'s share of the router's message rate, as its token bucket counts it, and when it last warned. */
  #sendBudget = { tokens: WARN_RATE, at: 0, warnedAt: -Infinity, since: 0, uses: new Map<string, number>(), lastUses: new Map<string, number>() };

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
  /** When the oldest ping went that nothing has been heard since, and the timer that checks on it. */
  private waitingSince: number | undefined;
  private stallTimer: unknown;
  private stallDue = 0;
  /** What `rtt` read when the connection dropped, which it reads until a pong on the next. */
  private droppedRtt: number | undefined;
  /** Counts reconnect attempts, so a dial the welcome deadline gave up on is closed when it lands. */
  private dialAttempt = 0;
  private welcomeTimer: unknown;
  private synced = false;
  private pending: Op[] = [];
  private pendingKinds = new Map<number, number | undefined>();
  private pendingReset = false;
  private pendingResume = false;
  /**
   * @internal Each other player's held input as the room last sent it, in a room whose schema
   * declares `held`: the held fields, and the input kind's others at their zero values.
   */
  readonly heldInputs = new Map<string, unknown>();
  /** @internal The players `heldInputs` holds an input for. */
  readonly heldPlayers = new Set<string>();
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
  /** The round trip of the sample `wallOffset` came from. */
  private wallRtt = 0;
  /** When this connection sent its hello, until its first reply, which `helloRtt` times. */
  private helloAt: number | undefined;
  /** The round trip from this connection's hello to its first reply, which a welcome's server time is behind by about half. */
  private helloRtt = 0;
  /**
   * The estimate of the room's tick when it went to sleep, which `serverTick()` holds until the
   * client next holds the room's full state: ticks don't run while it sleeps.
   */
  private sleptAt: number | undefined;
  /**
   * What `sleptAt` was, after the wake, until the estimate passes it: `serverTick()` holds there.
   * The room wakes at the tick it slept at, which is behind `sleptAt` by however long the room
   * took from its last tick to sleep. Interpolation and prediction ease through that themselves.
   */
  private tickFloor: number | undefined;
  private ponged = false;
  /** Whether any pong has measured the round trip since the client was made, unlike `ponged`, which a restart clears. */
  private measured = false;
  /** Slow pongs in a row, each re-measured at once; see SLOW_PONGS. */
  private slowPongs = 0;
  /** The generation of the room state the store holds whole, or 0, so a reconnect can resume it. */
  private storeGeneration = 0;
  /**
   * A welcome after `sleeping` came, so the next full update is the room waking. `asleep` holds
   * until then, so a page reading it doesn't draw the state from before the sleep as live.
   */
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
  /** Calls not yet answered; `waiting` ones are in `queued`, not yet sent. */
  private readonly inflight = new Map<number, { name: string; resolve: (v: unknown) => void; reject: (e: IrtError) => void; timer: unknown; waiting: boolean }>();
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
  /** Encoded reliable messages and calls made while reconnecting, which go once the client is open again. */
  private queued: { data: Uint8Array; call?: number }[] = [];
  /** Where the client dials: the room URL, until a router says the room is in another region. */
  private dialUrl: string;

  /** Starts connecting to the room at `input`, as `connect` does, without waiting; `ready` resolves when it would. */
  constructor(input: string | URL, init: ConnectInit<S, P, C> = {}) {
    super();
    const opts = (this.opts = init as DevConnectInit<S, P, C>);
    checkToken("connect", opts.token);
    this.address = resolveRoom(input);
    this.url = this.address.url;
    this.dialUrl = this.url;
    this.id = this.address.room;
    this.project = this.address.project;
    if (opts.schemas) {
      if (opts.schema) throw new TypeError("connect() takes schema or schemas, not both");
      const types = Object.keys(opts.schemas);
      if (types.length === 0) throw new TypeError("schemas names no room types; give at least one, by type name");
      if (opts.type !== undefined && !Object.hasOwn(opts.schemas, opts.type)) {
        throw new TypeError(`type is ${JSON.stringify(opts.type)}, which schemas doesn't name; its types are ${types.join(", ")}`);
      }
      this.#type = opts.type ?? (Object.hasOwn(opts.schemas, DEFAULT_ROOM_TYPE) ? DEFAULT_ROOM_TYPE : types[0]!);
      this.#schema = opts.schemas[this.#type] as Schema<S, P, C>;
      this.#choosing = types.length > 1;
    } else {
      this.#type = opts.type ?? DEFAULT_ROOM_TYPE;
      this.#schema = opts.schema ?? (defineSchema({}) as Schema<S, P, C>);
    }
    this.guests = storedGuestToken(this.address.slug, opts.guest);
    this.calls = new Proxy({} as CallFunctions<C["signatures"]>, {
      // Not "then", so a promise resolving to the proxy doesn't take it for a thenable.
      get: (_, name) => (typeof name === "string" && name !== "then" ? (args?: unknown, o?: CallOptions) => this.invoke(name, args, o) : undefined),
    });
    this.entities = new EntityStore(
      this.schema,
      () => this.scheduleWrites(),
      (name, args) => this.invoke(name, args),
    );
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
      this.transport?.close(TIMED_OUT, "timed out");
      this.finish(new IrtError(0, `connecting to room ${this.id} took longer than ${timeout} ms; the client was ${this.#readyState}`, "", "TimeoutError"));
    }, timeout);
    const signal = opts.signal;
    if (signal) {
      const abort = () => {
        if (this.everOpen || this.#readyState === "closed") return;
        this.transport?.close(TIMED_OUT, "aborted");
        this.finish(abortError(`connecting to room ${this.id}`, signal));
      };
      if (signal.aborted) queueMicrotask(abort);
      else signal.addEventListener("abort", abort, { once: true });
    }
    registerRoom(this);
    void this.open();
  }

  /**
   * The room type from ConnectInit, `default` when left out. Given `schemas`, the room's type
   * once its first reply says it.
   */
  get type(): string {
    return this.#type;
  }

  /**
   * The schema the client decodes the room with: ConnectInit's `schema`, or the one of
   * `schemas` for the room's type.
   */
  get schema(): Schema<S, P, C> {
    return this.#schema;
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

  /**
   * The smallest recent round-trip time to the room, in milliseconds, plus however long past
   * STALE_RTT the client has heard nothing since a ping; while reconnecting, what it read at the
   * drop.
   */
  get rtt(): number {
    if (this.droppedRtt !== undefined) return this.droppedRtt;
    const waited = this.waitingSince === undefined ? 0 : Math.min(this.clock.now() - this.waitingSince, PING_DEADLINE);
    return this.rttEstimate + Math.max(0, waited - STALE_RTT);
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
    return this.#asleep || this.waking;
  }

  /**
   * This player's data over the router's HTTP API, as `dataClient` gives it, with this
   * connection's token or guest. Needs no open connection.
   */
  get playerData(): PlayerData {
    return this.data().playerData;
  }

  /** A collection declared in irt.config.ts, over the router's HTTP API; a player-scoped one's are this player's, or another's through `.of(player)`. */
  collection(name: string): Collection {
    return this.data().collection(name);
  }

  /** A leaderboard declared in irt.config.ts, over the router's HTTP API. */
  leaderboard(name: string): ClientLeaderboard {
    return this.data().leaderboard(name);
  }

  private data(): DataClient {
    const init: TestDataOptions = { token: this.opts.token, fetch: this.opts.fetch };
    this.dataClient ??= new DataClient(this.address.project, init, this.guests);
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
    const tick = this.clockTick();
    if (this.tickFloor === undefined) return tick;
    if (tick < this.tickFloor) return this.tickFloor;
    this.tickFloor = undefined;
    return tick;
  }

  /**
   * @internal The room's tick that interpolation and prediction run by: `serverTick()` without its
   * hold after a wake. Throws in a room without ticks.
   */
  clockTick(): number {
    if (this.tickRate === 0) {
      if (this.protocol > 0) throw new IrtError(0, `room ${this.id} has no ticks, so it has no serverTick(); use serverTime() for its clock`, "", "InvalidStateError");
      return 0;
    }
    return this.sleptAt ?? this.estimate();
  }

  /** The estimate of the room's tick, which `clockTick()` holds while the room sleeps. */
  private estimate(): number {
    const now = this.clock.now();
    const interval = 1000 / this.#tickRate;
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
    if (this.#tickRate > 0) this.estimate();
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

  /** @internal The tick the room's timeline was last drawn at, without moving its clock; before any drawing, where it would be. */
  lastDrawTick(): number {
    return this.drawClock?.tick ?? this.clockTick() - (this.arrival?.ticks ?? 0) - 1 - RENDER_MARGIN_MS / (1000 / this.tickRate);
  }

  /**
   * The tick interpolation draws remote entities at, with a fraction: behind the room's clock by
   * how late state updates have lately arrived, a tick and RENDER_MARGIN_MS, so the update after
   * it is already here. It eases toward that rather than jumping when the lateness or the clock
   * estimate changes, and never runs backward. Throws in a room without ticks, as `serverTick()`
   * does.
   */
  drawTick(): number {
    const now = this.clock.now();
    const interval = 1000 / this.tickRate;
    const target = this.clockTick() - (this.arrival?.ticks ?? 0) - 1 - RENDER_MARGIN_MS / interval;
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
    this.instant.lates.push(this.estimate() - tick);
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
    const delay = this.clockTick() - now;
    const behind = this.drawnAt === undefined ? -1 : now - this.drawnAt;
    return Math.max(0, Math.min(this.tick, behind >= 0 && behind <= delay ? this.drawnAt! : now));
  }

  // Before the first state update there's nothing on screen to have aimed at.
  private messageView(): number | undefined {
    return this.tickRate > 0 && this.tick > 0 ? this.viewTick() : undefined;
  }

  /**
   * The room's wall clock, `room.now()`, in milliseconds since the epoch, as estimated on the
   * client: from the pong with the lowest round trip among the recent ones, its server time plus
   * half the round trip, carried on by the client's own clock. Until the first pong, it's the
   * welcome's server time plus half the round trip from hello to the first reply, so it's defined
   * once `connect()` resolves; from a server older than client protocol 11, only from the first pong.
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
   * again, or are dropped if it closes instead; unreliable ones are dropped. A lobby or party
   * closes the connection with 4006 for any message.
   */
  send(message: unknown, opts?: { unreliable?: boolean }): void {
    if (!this.everOpen) throw new IrtError(0, "send() was called before the client was ready; await connect(...) or client.ready first", "", "InvalidStateError");
    const { flags, payload } = encodePayload(message, "send()'s message");
    if (payload.length > MAX_MESSAGE) {
      throw new RangeError(`send()'s message is ${payload.length} bytes; the limit is ${MAX_MESSAGE}, past which the room closes the connection`);
    }
    const unreliable = !!opts?.unreliable;
    const type = unreliable ? "unreliable" : "message";
    if (this.#readyState === "closed") return;
    // Until the queue goes, at the reconnect's full state, later messages join it to keep their order.
    if (this.#readyState !== "open" || !this.transport || this.queued.length > 0) {
      if (!unreliable && this.queued.length < MAX_QUEUED) this.queued.push({ data: encodeClient({ type, flags, payload }) });
      return;
    }
    this.flush();
    this.transport.send(encodeClient({ type, flags, view: this.messageView(), payload }), unreliable);
  }

  /**
   * Counts a message sent to the room, and warns at most once a minute when the connection nears
   * the router's message rate, which counts every message and closes the connection with 4005
   * past it, naming what the messages of the last second or two were.
   */
  #countSend(data: Uint8Array): void {
    const b = this.#sendBudget;
    const now = this.clock.now();
    b.tokens = Math.min(WARN_RATE, b.tokens + ((now - b.at) / 1000) * WARN_RATE);
    b.at = now;
    b.tokens -= 1;
    if (now - b.since >= 1000) {
      b.lastUses = now - b.since < 2000 ? b.uses : new Map();
      b.uses = new Map();
      b.since = now;
    }
    const use = MESSAGE_USES[data[0] ?? 0] ?? "connection messages";
    b.uses.set(use, (b.uses.get(use) ?? 0) + 1);
    if (b.tokens >= 0 || now - b.warnedAt < 60_000) return;
    b.warnedAt = now;
    const uses = new Map(b.lastUses);
    for (const [k, n] of b.uses) uses.set(k, (uses.get(k) ?? 0) + n);
    const seconds = ((now - b.since) / 1000 + (b.lastUses.size > 0 ? 1 : 0)).toFixed(1);
    const counts = [...uses].sort((x, y) => y[1] - x[1]).map(([k, n]) => `${n} ${k}`).join(", ");
    console.warn(
      `irt: this connection is sending over ${WARN_RATE} messages a second, near the router's limit of ${MESSAGE_RATE} for all messages together, past which the room closes it with 4005. ` +
        `In the last ${seconds} s: ${counts}. For a value that changes every frame, such as an aim, use an owner write, which goes once a tick, or an input with predict().`,
    );
  }

  /**
   * Passes the leader role of a lobby or party to `player`, with its call `lead`.
   * Rejects with IrtError when this player isn't the leader or `player` isn't connected.
   * Like the lobby calls below, it waits while the client reconnects unless `wait` is false.
   */
  async lead(player: string, opts?: Pick<CallOptions, "wait">): Promise<void> {
    await this.invoke("lead", player, opts);
  }

  /** Marks this player ready in a lobby, or not; rejects with IrtError while it hands off. */
  async setLobbyReady(ready: boolean, opts?: Pick<CallOptions, "wait">): Promise<void> {
    await this.invoke("ready", ready, opts);
  }

  /** Starts a lobby's countdown, as its leader, under any start rule. Rejects with IrtError otherwise. */
  async startCountdown(opts?: Pick<CallOptions, "wait">): Promise<void> {
    await this.invoke("start", undefined, opts);
  }

  /** Cancels a lobby's countdown, as its leader. */
  async cancelCountdown(opts?: Pick<CallOptions, "wait">): Promise<void> {
    await this.invoke("cancel", undefined, opts);
  }

  private invoke(name: string, args: unknown, opts?: CallOptions): Promise<any> {
    if (!this.everOpen) throw new IrtError(0, `calls.${name}() was called before the client was ready; await connect(...) or client.ready first`, "", "InvalidStateError");
    if (opts?.signal?.aborted) return Promise.reject(abortError(`call ${name}`, opts.signal));
    const open = this.#readyState === "open" && this.transport !== undefined;
    const wait = this.#readyState !== "closed" && (opts?.wait ?? this.opts.calls?.wait ?? true);
    if (!open && !wait) {
      return Promise.reject(new IrtError(0, `call ${name} failed: the client is ${this.#readyState}`, "", this.#readyState === "closed" ? "InvalidStateError" : "NetworkError"));
    }
    // Between a reconnect's welcome and its full state the client is open, but the queue hasn't
    // gone yet; a call then joins it, `wait` or not, so it doesn't overtake what waits.
    const waiting = !open || this.queued.length > 0;
    if (waiting && this.queued.length >= MAX_QUEUED) {
      return Promise.reject(new IrtError(0, `call ${name} failed: the client is reconnecting, and ${MAX_QUEUED} messages and calls already wait`, "", "NetworkError"));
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
      const unsent = () => this.inflight.get(id)?.waiting;
      const abort = () => this.endCall(id, abortError(`call ${name}`, signal!, unsent() ? "; it wasn't sent" : "; it may or may not have run"));
      const timer = this.clock.setTimeout(() => {
        const why = unsent() ? "; it wasn't sent, as the client was still reconnecting" : "";
        this.endCall(id, new IrtError(0, `call ${name} got no reply within ${timeout} ms${why}`, "", "TimeoutError"));
      }, timeout);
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
        waiting,
      });
      if (waiting) this.queued.push({ data: encodeClient({ type: "call", id, name, flags, payload }), call: id });
      else this.transport!.send(encodeClient({ type: "call", id, name, flags, view: this.messageView(), payload }), false);
    });
  }

  /** Rejects call `id` with `error`, if it's still in flight. */
  private endCall(id: number, error: IrtError): void {
    const c = this.inflight.get(id);
    if (!c) return;
    this.inflight.delete(id);
    this.clock.clearTimeout(c.timer);
    if (c.waiting) this.queued = this.queued.filter((q) => q.call !== id);
    c.reject(error);
    this.callEnded();
  }

  /** Rejects the calls sent and not yet answered, and with `waiting` those not yet sent too. */
  private failCalls(why: string, waiting = false): void {
    for (const [id, c] of this.inflight) {
      if (c.waiting && !waiting) continue;
      this.clock.clearTimeout(c.timer);
      c.reject(new IrtError(0, `call ${c.name} failed: ${why}; ${c.waiting ? "it wasn't sent" : "it may or may not have run"}`));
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
    else c.reject(new IrtError(CALL_FAILED_IN_ROOM, `call ${c.name} failed in the room: ${value as string}${unknownCall(c.name, value as string)}`, value as string));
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
    const p = new Prediction<I, K>(this, this.clock, stepper, () => opts.find(this), opts.sample, opts.idle, opts.warnOnDivergence, {
      members: opts.members,
      memberLimit: opts.memberLimit,
      memberTime: opts.memberTime,
      bubbleTolerance: opts.bubbleTolerance,
    });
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
        this.sendWrites(true);
      }, Math.max(0, wait));
      return;
    }
    this.writeQueued = true;
    queueMicrotask(() => {
      if (this.writeQueued) this.sendWrites(true);
    });
  }

  /** Sends the pending owner writes; `timed` ones, not flushed before a call or message, wait out a backed-up connection. */
  private sendWrites(timed = false): void {
    this.writeQueued = false;
    // While reconnecting, writes wait in the store; the resync drops them.
    if (this.#readyState !== "open" || !this.transport) return;
    if (timed && this.transport.backedUp?.()) {
      // The store keeps each field's latest value, so the next batch carries what this one would have.
      this.lastWriteAt = this.clock.now();
      this.scheduleWrites();
      return;
    }
    const writes = this.entities.takeWrites();
    if (writes.length === 0) return;
    this.lastWriteAt = this.clock.now();
    for (let i = 0; i < writes.length; i += MAX_WRITES) {
      const part = writes.slice(i, i + MAX_WRITES);
      const seq = ++this.writeSeq;
      this.entities.sentWrites(seq, part);
      // The room drops a write sent before the update that carried its entity's latest change of owner.
      this.transport.send(encodeClient({ type: "write", writes: part.map(({ id, changes }) => ({ id, changes })), seq, update: this.#update }), false);
    }
  }

  /**
   * @internal The sequence number of the next input sent on this client. It's the client's, not
   * a prediction's, since the room drops an input whose number isn't above the last it queued.
   */
  nextInputSeq(): number {
    return ++this.inputSeq;
  }

  /** @internal Whether the connection is sending slower than the client is giving it messages. */
  backedUp(): boolean {
    return this.transport?.backedUp?.() ?? false;
  }

  /** @internal */
  sendRaw(data: Uint8Array, unreliable: boolean): void {
    if (this.#readyState === "open") this.transport?.send(data, unreliable);
  }

  private async open(): Promise<void> {
    const given = this.opts.token;
    let token = typeof given === "string" ? given : "";
    if (given === undefined) {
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
    const attempt = ++this.dialAttempt;
    this.clock.clearTimeout(this.welcomeTimer);
    if (this.everOpen) {
      const due = this.clock.now() + WELCOME_DEADLINE;
      this.welcomeTimer = this.clock.setTimeout(() => this.noWelcome(attempt, due), WELCOME_DEADLINE);
    }
    if (typeof given === "function") {
      try {
        const fresh: unknown = await given();
        const why = tokenProblem(fresh);
        if (why) throw new TypeError(`it ${why}`);
        token = fresh as string;
      } catch (e) {
        if (attempt !== this.dialAttempt || this.#readyState === "closed") return;
        this.clock.clearTimeout(this.welcomeTimer);
        if (!this.everOpen) {
          this.finish(new IrtError(0, `the token function failed: ${e instanceof Error ? e.message : String(e)}`, "", undefined, { cause: e }));
          return;
        }
        this.retry("backoff");
        return;
      }
      // The welcome deadline gave up on a token function that took too long, and tried again.
      if (attempt !== this.dialAttempt || this.#readyState === "closed") return;
    }
    let t: Transport;
    try {
      t = metered(await this.dial(this.dialUrl), this.stats);
      if (attempt !== this.dialAttempt) {
        t.close(TIMED_OUT, "stalled");
        return;
      }
      const send = t.send;
      t.send = (data, unreliable) => {
        this.#countSend(data);
        send(data, unreliable);
      };
      this.#transportKind = t.kind;
    } catch (e) {
      if (attempt !== this.dialAttempt) return;
      this.clock.clearTimeout(this.welcomeTimer);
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
      if (this.transport !== t) return;
      // A custom dial's transport may not guard its own reads, as the default dial's do.
      try {
        this.receive(data);
      } catch (e) {
        report(e);
      }
    };
    t.onclose = (code, reason) => {
      if (this.transport === t) this.dropped(code, reason);
    };
    this.helloAt = this.clock.now();
    t.send(
      encodeClient({
        type: "hello",
        version: PROTOCOL_VERSION,
        project: this.address.slug,
        room: this.id,
        token,
        schemaHash: this.schema.hash,
        resume: this.storeGeneration,
        roomType: this.#type === DEFAULT_ROOM_TYPE ? undefined : this.#type,
        ...(this.#choosing && {
          also: Object.entries(this.opts.schemas!)
            .filter(([t]) => t !== this.#type)
            .map(([roomType, s]) => ({ roomType, schemaHash: s.hash })),
        }),
      }),
      false,
    );
  }

  /** Takes `schema` for a room of `type`, before any state arrives. */
  private useSchema(type: string, schema: Schema<S, P, C>): void {
    this.#type = type;
    this.#schema = schema;
    this.entities.schema = schema;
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
    this.failCalls(code === CloseCode.LimitExceeded ? `the connection closed with 4005 for going over a limit, most often the rate limit of 240 messages a second${reason ? ` (${reason})` : ""}` : "the connection dropped");
    this.clock.clearTimeout(this.pingTimer);
    this.droppedRtt ??= this.rtt;
    this.waitingSince = undefined;
    this.clock.clearTimeout(this.stallTimer);
    this.clock.clearTimeout(this.welcomeTimer);
    if (this.#readyState === "closed") return;
    // A room host on a room SDK from before several schemas can't read the hello that offers them.
    if (this.#choosing && code === CloseCode.VersionUnsupported) {
      this.#choosing = false;
      const fallback = this.opts.schemas![DEFAULT_ROOM_TYPE];
      if (!fallback) {
        const why = "the room host can't take several schemas, since its @irtio/room predates them; update it, or connect with schema and type";
        this.finish(new IrtError(code, why, reason));
        return;
      }
      this.useSchema(DEFAULT_ROOM_TYPE, fallback as Schema<S, P, C>);
      this.retry("now");
      return;
    }
    const after = reconnectAfter(code);
    if (after === "never") {
      this.finish(new IrtError(code, closeMessage(code, reason, this.schema.sdk), reason));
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
    this.clock.clearTimeout(this.stallTimer);
    this.clock.clearTimeout(this.welcomeTimer);
    this.waitingSince = undefined;
    this.clock.clearTimeout(this.writeTimer);
    this.failCalls("the client left the room", true);
    this.presence.lead("");
    this.rejectReady(error);
    this.dispatchEvent(new RoomCloseEvent("close", error.code, error.reason, clean, clean ? undefined : error));
  }

  private receive(data: Uint8Array): void {
    if (this.helloAt !== undefined) {
      this.helloRtt = this.clock.now() - this.helloAt;
      this.helloAt = undefined;
    }
    if (this.waitingSince !== undefined) {
      this.waitingSince = undefined;
      this.clock.clearTimeout(this.stallTimer);
    }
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
        if (this.#tickRate > 0) this.sleptAt ??= this.serverTick();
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
        // Entity messages have no client API, so one isn't game code's room message.
        if (m.entity !== undefined) break;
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
        this.droppedRtt = undefined;
        // The router answers while the room sleeps, without the room's tick but with its wall clock.
        if (!this.#asleep) this.pong(m.clientTime, m.tick, m.serverTime);
        else this.sleepingPong(m.clientTime, m.serverTime);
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
    const init: DevConnectInit<any, any, any> = {
      ...this.opts,
      type: type === DEFAULT_ROOM_TYPE ? undefined : type,
      token: this.opts.token ?? this.guests.get(),
      schema: this.opts.targets?.[type] ?? this.opts.schemas?.[type] ?? defineSchema({}),
      schemas: undefined,
      signal: undefined,
    };
    const next = this.opts.follow ? this.opts.follow(url, init) : new RoomClient(url, init);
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
    // A room built with an older room SDK, which this client no longer speaks to.
    if (m.version < MIN_PROTOCOL_VERSION) {
      this.transport?.close(CloseCode.VersionUnsupported, `the room speaks client protocol ${m.version}; this client needs ${MIN_PROTOCOL_VERSION}, so rebuild the project with a newer @irtio/room`);
      return;
    }
    this.clock.clearTimeout(this.welcomeTimer);
    if (this.#choosing) {
      // Without a type, the room took the hello's own type, whose schema the client holds.
      const type = m.roomType === undefined ? this.#type : m.roomType || DEFAULT_ROOM_TYPE;
      const schema = this.opts.schemas![type];
      if (!schema) {
        this.transport?.close(CloseCode.RoomTypeMismatch, `the room is of type ${JSON.stringify(type)}, which schemas doesn't name`);
        return;
      }
      this.#choosing = false;
      this.useSchema(type, schema as Schema<S, P, C>);
    }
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
      // A restart may resume from earlier than an earlier wake's floor.
      this.tickFloor = undefined;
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
    // Only a first estimate, which the pongs of the burst below replace within a round trip. One
    // from earlier pongs is better, and on a wake `helloRtt` is as old as the connection.
    if (m.serverTime !== undefined && this.wallOffset === undefined) {
      this.wallOffset = m.serverTime + this.helloRtt / 2 - this.clock.now();
      this.wallRtt = this.helloRtt;
    }
    // A new connection numbers its write messages from 1, and the room counts them afresh.
    this.writeSeq = 0;
    this.entities.resetWrites();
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
    if (this.waitingSince === undefined) {
      this.waitingSince = this.clock.now();
      this.checkStall(STALL_CHECK);
    }
    // A welcome on an open connection, such as the wake's, starts a new burst over the old timer.
    this.clock.clearTimeout(this.pingTimer);
    // Until a pong measures the round trip, inputs go by a guess at the room's clock and all land
    // late, and no ack can say so. A burst whose pings were all lost, as on a lossy link, goes on
    // backing off from 100 ms rather than waiting PING_INTERVAL for the next.
    const unanswered = !this.ponged && !this.#asleep && burst <= 1;
    const next = burst > 1 ? 100 : this.#asleep ? SLEEP_PING_INTERVAL : unanswered ? Math.min(PING_INTERVAL, 100 * 2 ** (2 - burst)) : PING_INTERVAL;
    this.pingTimer = this.clock.setTimeout(() => this.ping(unanswered ? burst - 1 : Math.max(0, burst - 1)), next);
  }

  private checkStall(ms: number): void {
    this.stallDue = this.clock.now() + ms;
    this.stallTimer = this.clock.setTimeout(() => this.stalled(), ms);
  }

  /**
   * Reconnects as from a dropped network when nothing has been heard for PING_DEADLINE since a
   * ping. The close likely never reaches the router, which drops the connection by its own
   * deadline.
   */
  private stalled(): void {
    const now = this.clock.now();
    if (now > this.stallDue + FROZEN_MS) {
      this.waitingSince = now;
      this.checkStall(STALL_CHECK);
      return;
    }
    const waited = now - this.waitingSince!;
    if (waited < PING_DEADLINE) {
      if (this.#asleep) this.transport?.send(encodeClient({ type: "ping", clientTime: now, rtt: this.rttEstimate }), true);
      this.checkStall(Math.min(STALL_CHECK, PING_DEADLINE - waited));
      return;
    }
    const t = this.transport;
    this.dropped(1006, `nothing heard for ${PING_DEADLINE / 1000} seconds after a ping`);
    t?.close(TIMED_OUT, "stalled");
  }

  /** Gives up on a reconnect that hasn't had its `welcome` within WELCOME_DEADLINE of its dial. */
  private noWelcome(attempt: number, due: number): void {
    if (attempt !== this.dialAttempt) return;
    const now = this.clock.now();
    if (now > due + FROZEN_MS) {
      this.welcomeTimer = this.clock.setTimeout(() => this.noWelcome(attempt, now + WELCOME_DEADLINE), WELCOME_DEADLINE);
      return;
    }
    this.dialAttempt++;
    const t = this.transport;
    if (t) {
      this.dropped(1006, `no welcome within ${WELCOME_DEADLINE / 1000} seconds`);
      t.close(TIMED_OUT, "stalled");
      return;
    }
    this.mintEnded();
    this.dialUrl = this.url;
    this.retry("backoff");
  }

  private pong(clientTime: number, tick: number, serverTime: number | undefined): void {
    const now = this.clock.now();
    const rtt = now - clientTime;
    const interval = 1000 / this.#tickRate;
    // A pong far slower than the fastest lately may have waited out a stalled room host, whose
    // skipped ticks its midpoint can't tell from a slow link, or a long task on the page, which
    // read it late. One more ping at once measures again, rather than sending inputs and drawing
    // by the old clock until the next, and this one doesn't count, until SLOW_PONGS in a row say
    // the link is slower. Counted, a pong read late would send inputs that much further ahead for
    // the 8 seconds `recentRtt` keeps it, and put the room's clock behind.
    const slow = this.ponged && this.slowPongs < SLOW_PONGS && !this.#asleep && rtt > 2 * this.rttEstimate + 50;
    this.slowPongs = slow ? this.slowPongs + 1 : 0;
    if (slow) {
      this.clock.clearTimeout(this.pingTimer);
      this.pingTimer = this.clock.setTimeout(() => this.ping(0), 100);
      return;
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
    this.wallRtt = best.rtt;
    this.ponged = true;
  }

  /**
   * Takes the router's wall clock from a pong while the room sleeps, as the welcome's, when its
   * round trip is no slower than that of the sample the estimate came from.
   */
  private sleepingPong(clientTime: number, serverTime: number): void {
    const now = this.clock.now();
    const rtt = now - clientTime;
    if (this.wallOffset !== undefined && rtt > this.wallRtt) return;
    this.wallOffset = serverTime + rtt / 2 - now;
    this.wallRtt = rtt;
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
    const slept = reset || resumed ? this.sleptAt : undefined;
    if (slept !== undefined) this.sleptAt = undefined;
    // Until the first pong, the tick just applied is a better estimate than the welcome's.
    // After a restart, half the round trip measured before it makes the first pong of the new
    // generation move the estimate little, so a prediction carrying the move hardly draws it.
    if (!this.ponged && this.#tickRate > 0) {
      const interval = 1000 / this.#tickRate;
      this.setOffset(decoded.tick + (this.measured ? this.rttEstimate / 2 / interval : 0) - this.clock.now() / interval, false, this.measured);
    }
    // Over a second's difference is a room that restarted from earlier, not the time it took to sleep.
    if (slept !== undefined && slept - this.estimate() <= this.#tickRate) this.tickFloor = slept;
    if (this.#tickRate > 0) this.arrived(decoded.tick);
    this.stats.lastUpdate = { update: decoded.update, tick: decoded.tick, ...this.incoming, full: reset };
    this.incoming = { parts: 0, bytes: 0 };
    if (reset || resumed) {
      for (const p of this.predicting) p.reset();
      if (reset) for (const i of this.interpolators) i.reset();
      this.drawnAt = undefined;
    }
    if (reset) {
      this.heldInputs.clear();
      this.heldPlayers.clear();
    }
    for (const op of ops) if (op.op === "held" && op.player !== this.player) this.hold(op.player, op.values);
    const events = this.entities.apply(ops, reset);
    // Nothing was heard while disconnected, so an entity that changed since isn't one that rested.
    for (const i of this.interpolators) i.record(decoded.tick, events, resumed);
    this.entities.emit(events);
    this.presence.update(events);
    const emitted = ops.filter((op) => op.op === "event");
    if (emitted.length > 0) for (const p of this.predicting) p.received(decoded.tick, emitted);
    const spawned = ops.filter((op) => op.op === "spawn");
    if (spawned.length > 0) for (const p of this.predicting) p.spawned(spawned);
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
      for (const q of this.queued) {
        if (q.call !== undefined) this.inflight.get(q.call)!.waiting = false;
        this.transport?.send(q.data, false);
      }
      this.queued = [];
      if (waking) this.fire("wake");
      else this.dispatchEvent(new RoomOpenEvent(reconnected));
      this.resolveReady(this);
      forgetReload();
    }
    this.fire<StateUpdate>("update", this.#tickRate > 0 ? { update: decoded.update, tick: decoded.tick } : { update: decoded.update });
  }

  private hold(player: string, values: readonly unknown[] | undefined): void {
    const kind = this.schema.input;
    if (!values || !kind) {
      this.heldInputs.delete(player);
      this.heldPlayers.delete(player);
      return;
    }
    const input = Object.fromEntries(kind.fields.map((f) => [f.name, defaultValue(f)]));
    this.schema.held.forEach((f, i) => (input[kind.fields[f]!.name] = values[i]));
    this.heldInputs.set(player, input);
    this.heldPlayers.add(player);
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

/** `sdk` is the SDK version that made the client's schema, which a schema mismatch names beside the room build's in `reason`. */
function closeMessage(code: number, reason: string, sdk: string | undefined): string {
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
    [CloseCode.FreeUsage]: "the project's free usage is at its limit",
    [CloseCode.Superseded]: "this player connected again, in another tab or on another device",
  };
  if (code === CloseCode.SchemaMismatch) {
    // The router names the room's build when it isn't the live one.
    const old = /^the room still runs build ([^;]+); (.*)$/s.exec(reason);
    // The router's own 4004 has no reason, and a schema from 5.5.1 or earlier no SDK version.
    const detail = [old ? old[2] : reason, sdk && `the client's SDK is ${sdk}`].filter(Boolean).join("; ");
    if (old) {
      return `the room still runs build ${old[1]}, not the live build, and its schema differs from the client's (${detail}): the room moves to the live build when it next hibernates, within a minute of its last player leaving, or \`irt restart\` moves it now`;
    }
    return `the client's schema differs from the room build's${detail ? ` (${detail})` : ""}: rebuild and redeploy the client and room together`;
  }
  return `${what[code] ?? `connection closed with ${code}`}${reason ? ` (${reason})` : ""}`;
}

/**
 * What to add to the message of a call the room has no handler for: a room still running a
 * build from before a deploy has that build's calls, and calls aren't in the schema hash, so
 * a page from the new site joins it.
 */
function unknownCall(name: string, message: string): string {
  if (message !== `the room has no call ${JSON.stringify(name)}`) return "";
  return "; a room still running an older build than the live one has that build's calls until it next hibernates, or `irt restart` moves it to the live build now";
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
