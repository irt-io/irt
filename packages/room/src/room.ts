import {
  brand,
  type CallArgs,
  type CallReply,
  type Calls,
  type CallSignature,
  type ClientMessage,
  CloseCode,
  coerce,
  Collection,
  DataCache,
  type DataQuery,
  Leaderboard,
  PlayerData,
  decodeChanges,
  decodeClient,
  encodeChange,
  encodeCorrect,
  encodeEnter,
  encodeEvent,
  encodeLeave,
  encodeOwner,
  encodeServer,
  type FieldChange,
  type FieldType,
  FIRST_ENTITY_ID,
  type Input,
  type TypedInput,
  FLAG_JSON,
  type Handoff,
  type HandoffPlayer,
  type HandoffRefusal,
  type HandoffReply,
  isBot,
  isRoomTypeName,
  type Kind,
  type ValuesOf,
  type WritableOf,
  packParts,
  INPUT_WINDOW,
  MAX_PART,
  opsOffset,
  PART_DEFLATE,
  PART_END,
  PART_RESET,
  PART_RESUME,
  MIN_PROTOCOL_VERSION,
  RECKON_BEHIND_PROTOCOL,
  WRITE_SEQ_PROTOCOL,
  presenceStatus,
  PRIVATE_ID,
  PROBLEM_TYPE,
  problem,
  defineSchema,
  defaultValue,
  encodeReplayHeader,
  type Schema,
  type ServerMessage,
  SHARED_ID,
  type Stepper,
  type Write,
} from "@irtio/protocol";
import { type BotBehaviour, type Bots, RoomBots } from "./bots.js";
import { checkOwner, Entities, initialValues, MAX_PLAYER_ID, Rec, type RoomEntity } from "./entities.js";
import { type ClientHello, FLAG_UNRELIABLE, type HostFrame, type RoomAddress, type WakeReason } from "./frames.js";
import { type History, historyTicks, MAX_HISTORY, type PastEntity, RoomHistory } from "./history.js";
import { type Interest, type InterestKey, MAX_KEYS, MAX_VISIBLE } from "./interest.js";
import { BOTS, CALL, FLUSH, INTEREST, ON_ALARM, ON_JOIN, ON_LEAVE, ON_MESSAGE, ON_PLAYER_LEAVE, ON_TICK, STEPPER, TICK, TickProfile, TIMERS, WRITES } from "./profile.js";
import { MAX_PRESENCE, Presence, PRESENCE_GRACE, type PresenceEntry } from "./presence.js";
import { listenersOf, PEERS_INTERVAL, speakersOf, type Voice } from "./voice.js";
import {
  checkReplayId,
  CLIP_INTERVAL,
  type ClipOptions,
  MAX_CLIP_SECONDS,
  MAX_CLIPS_PER_REPLAY,
  MAX_REPLAY_BYTES,
  MAX_REPLAY_CHUNK,
  MAX_REPLAY_MS,
  randomReplayId,
  RECORD_INTERVAL,
  type RecordOptions,
  Recorder,
} from "./replay.js";
import {
  type BaseHeader,
  decodeRoomState,
  encodeBase,
  encodeBatch,
  type LogOp,
  MAX_ROOM_STATE,
  type Migration,
  migrate,
  type RoomBan,
  type RoomState,
  type RoomMute,
  type Slept,
} from "./store.js";
import type { ProfileSummary } from "./profile.js";

export interface Connection {
  readonly id: number;
  readonly player: string;
  /** The `meta` claim of the connection's token, or null. */
  readonly meta: unknown;
  /**
   * For the room's own use, such as the connection's player entity. Not saved in room state,
   * except through a sleep, as JSON of at most MAX_SLEPT_DATA bytes; anything else wakes as {}.
   */
  data: Record<string, any>;
  /**
   * The time, in ticks to 1/256 of a tick, of the room state the player was looking at when it
   * sent the input applied this tick, or last applied; at most MAX_REWIND_MS behind the room. A
   * fraction, so don't use it as a map key or compare it with ===. For lag compensation.
   */
  readonly viewTick: number;
  /**
   * The time, in ticks, at which the player's client drew the entities it reckons, when it sent
   * the input applied this tick, or last applied: from the tick before that input's to it. For
   * lag compensation against a kind the client draws with `prediction.reckon`: rewind it to this
   * in onTick, where the stepper has finished moving the entities.
   */
  readonly reckonTick: number;
  /**
   * The input applied this tick, after the stepper's parseInput, or undefined when the player
   * sent none for it. Set from the stepper to the end of onTick; undefined between ticks.
   */
  readonly input: unknown;
  /**
   * The client's lowest recent round trip to the room, in milliseconds, as it reported it in its
   * last ping; undefined before its first, or from a client before protocol 3. The client
   * reports it, so cap what it can gain, as for any value a client claims.
   */
  readonly rtt: number | undefined;
  /** The client protocol the connection speaks. */
  readonly protocol: number;
}

/** Where `room.handoff` sends people. */
export interface HandoffOptions {
  /** The people to move, by player ID or presence entry, each connected to this room. */
  players: Iterable<string | { player: string }>;
  /**
   * A room type of the live build: a new private room of it with `meta`, or with `quickJoin` a
   * public room of it whose `meta` matches, with space for everyone.
   */
  to: { type: string; quickJoin?: boolean; meta?: Record<string, unknown> };
  /** Keep the people connected to this room too. Default false: their clients leave it once in the new room. */
  stay?: boolean;
}

/**
 * Why a handoff failed: `players`, `limit`, `spending`, `unavailable` or `invalid`, as `reason`.
 * A `limit` for people moved too often names them in `players`, so a retry can leave them out;
 * it's empty for any other failure.
 */
export class HandoffFailed extends Error {
  name = "HandoffFailed";
  constructor(
    readonly reason: HandoffRefusal,
    readonly players: readonly string[] = [],
  ) {
    super(`the handoff failed: ${HANDOFF_REASONS[reason] ?? reason}${players.length > 0 ? ` (${players.join(", ")})` : ""}`);
  }
}
brand(HandoffFailed, "irt.handoff-failed");

/** The close code of `client.leave()`, the only client close the router passes on as the client's. */
const LEFT = 1000;

const HANDOFF_REASONS: Record<HandoffRefusal, string> = {
  players: "too few of the people were still connected",
  limit: "the project is at its room limit, or a player was handed off 6 times in the last minute, or people from one address 30 times",
  spending: "the project is over its spending limit",
  unavailable: "the new room couldn't be created or the handoff got no answer",
  invalid: "the parent refused the request; check the players and to.type",
};

/** A message from a client or to one: parsed JSON, or bytes for a binary message. */
export type Message = unknown;

export interface SendOptions {
  unreliable?: boolean;
}

/** The Room that hooks of a room declared with `schema` get, for typing helpers: `RoomOf<typeof schema>`. */
export type RoomOf<Sc extends Schema<any, any, any>, D extends object = Record<string, any>> = Sc extends Schema<infer S, infer P, any> ? Room<S, P, D> : never;

export interface Room<S extends Kind<any> = Kind, P extends Kind<any> = Kind, D extends object = Record<string, any>> {
  readonly project: string;
  readonly id: string;
  /** The room's join code, as createRoom returned it, or null when it has none. */
  readonly joinCode: string | null;
  /** The `meta` the room was created with, or null. It doesn't change. */
  readonly meta: unknown;
  /**
   * The player who created the room: through the client API with a token, a quick join, or a
   * connection to a room that didn't exist. Null for a room created through the server API.
   */
  readonly creator: string | null;
  /**
   * The handoff that created this room, from a lobby or another room's `room.handoff`: where its
   * people came from, and the lobby's bots, which are in `room.bots` before onCreate. Null for a
   * room no handoff created.
   */
  readonly from: Handoff | null;
  readonly tick: number;
  readonly tickRate: number;
  /**
   * Wall-clock milliseconds since the epoch, from the room host's clock. Unlike Date.now(), it
   * follows the test clock in @irtio/testing, so use it for anything timed in real time.
   */
  now(): number;
  readonly entities: Entities;
  /**
   * Who is in the room, synced to every connection whatever interest says. Not saved in room
   * state: after a wake it holds the players who reconnect.
   */
  readonly presence: Presence;
  /**
   * The players the room drives itself, which take seats and are in presence but have no
   * connection. They're room state, so they're back after a wake.
   */
  readonly bots: Bots;
  /**
   * The seats in the room: its `maxPlayers`, or its room size's connection limit. People and
   * bots together fill at most this many; a person joining a full room takes a bot's seat.
   */
  readonly maxPlayers: number;
  /** The shared state every connection sees. */
  readonly state: RoomEntity<S>;
  /** The private state only this connection's player sees. It's kept by player ID, so it survives reconnects. */
  private(connection: Connection): RoomEntity<P>;
  /**
   * A player's private state by player ID, connected or not; undefined when the player has none.
   * With `create`, a player with none gets it with defaults, as at a first join.
   */
  private(player: string): RoomEntity<P> | undefined;
  private(player: string, opts: { create: true }): RoomEntity<P>;
  /** The IDs of the players that have private state in this room. */
  privatePlayers(): string[];
  readonly connections: ReadonlyMap<number, Connection>;
  /**
   * This room's own derived data, such as lookup tables built from its entities. Not synced and
   * not saved in room state: each time the room starts or wakes it is the definition's `data()`,
   * or `{}`, so rebuild it in onCreate and onWake.
   */
  readonly data: D;
  send(connection: Connection, message: Message, opts?: SendOptions): void;
  broadcast(message: Message, opts?: SendOptions & { except?: Connection }): void;
  /**
   * Closes the connection with 4006, and `reason`, at most MAX_CLOSE_REASON bytes, as the
   * client's IrtError.reason. The client doesn't reconnect by itself, but the player can join
   * again. onLeave runs for it. A connection kicked before its first state update, as in
   * onJoin before any `await`, never shows in presence.
   */
  kick(connection: Connection, reason?: string): void;
  /**
   * Bans a player from this room, until `expiresAt` in wall-clock milliseconds or for good. The
   * player's open connections close with 4014 and `reason`, and later ones are closed the same
   * way before onJoin runs or presence shows them. Bans are kept in room state. Banning a
   * banned player replaces the reason and expiry. Throws past MAX_ROOM_BANS bans.
   */
  ban(player: string, opts?: { reason?: string; expiresAt?: number }): void;
  /** Lifts a player's ban from this room. Returns false when the player had none. */
  unban(player: string): boolean;
  /** The room's bans that haven't expired. */
  bans(): RoomBan[];
  /**
   * Mutes a player's voice in this room, until `expiresAt` in wall-clock milliseconds or for
   * good: no listener's speakers include it, so no client the room's voice rule drives hears it.
   * Mutes are kept in room state. Muting a muted player replaces the expiry. Throws past
   * MAX_ROOM_BANS mutes.
   */
  muteVoice(player: string, opts?: { expiresAt?: number }): void;
  /** Lifts a player's voice mute. Returns false when the player had none. */
  unmuteVoice(player: string): boolean;
  /** The room's voice mutes that haven't expired. */
  voiceMutes(): RoomMute[];
  /**
   * Lists the room for quick join and the public room list, or takes it off them, whether it's
   * active or hibernated, until room code sets it again; `public` in createRoom sets it at
   * first. Taking it off stops new picks only: a quick join that already returned the room's ID
   * may still connect for 10 seconds, so a room that's full or started refuses late joiners in
   * onJoin. Joins by ID or join code are unaffected. Throws for anything but a boolean.
   */
  setPublic(isPublic: boolean): void;
  /**
   * Asks to hibernate the room now. Its open connections close with 4011 after onLeave, and
   * server API requests in flight are answered first. With `keepConnections` the room goes to
   * sleep instead: it hibernates while the router holds its connections, and the next thing a
   * player does wakes it, with no one leaving. A sleep waits until no call is in flight, and its
   * host refuses one while the alarm is due within 2 minutes. Every wake bills at least 10
   * seconds, so a room that sleeps after every message pays that per message; `sleep.after` on
   * the definition sleeps it only once it has gone quiet.
   */
  hibernate(opts?: { keepConnections?: boolean }): void;
  /**
   * Sets the room's alarm, replacing any it had: onAlarm runs at `at`, in wall-clock
   * milliseconds as room.now() gives them, whether the room is active or hibernated, waking it
   * if it must. A time in the past runs at once. The alarm is room state. Throws for a time that
   * isn't a finite number or is more than MAX_ALARM_AHEAD from now.
   */
  setAlarm(at: number): void;
  clearAlarm(): void;
  /** The time the room's alarm is set to, or undefined when it has none. */
  readonly alarm: number | undefined;
  /**
   * Asks the router to move people connected to this room into another room it creates or
   * quick joins for them, holding a seat there for each. Resolves to the room's ID and type once
   * the router has told their clients, which connect to it by themselves. Rejects with
   * HandoffFailed, and nobody moves. A handoff may move a player at most 6 times a minute, and
   * people from one client address 30 times; past either it fails with `limit` naming them.
   */
  handoff(opts: HandoffOptions): Promise<{ room: string; type: string }>;
  /**
   * The entities of a history listed in the room's `history` as the state update of `tick` sent
   * them, keyed by ID; entities that didn't exist then are absent. Between two ticks it
   * interpolates number and angle fields, as the client's interpolation does, and takes bool
   * fields from the earlier tick. A tick older than the oldest kept is clamped to it, and one the
   * room hasn't recorded yet, such as `room.tick` in onTick, gives the entities as they are now.
   * For lag compensation: rewind to `connection.viewTick`, or to a message's or call's
   * `viewTick`, in onTick or the handler rather than in the stepper, where the entities are
   * mid-step.
   */
  rewind<K extends Kind<any>, F extends string>(history: History<K, F>, tick: number): ReadonlyMap<number, PastEntity<K, F>>;
  /**
   * Starts recording a replay of the room from its next tick and returns the replay's ID. It
   * records what a connection that sees everything would: the shared state, every entity and
   * presence, and private state only with `private`. Recording stops with stopRecording, when
   * the room hibernates or stops, and at MAX_REPLAY_BYTES or MAX_REPLAY_MS. It isn't saved in
   * room state, so a room that always records calls this in onCreate and onWake. Throws when
   * the room is recording already or started a recording less than RECORD_INTERVAL ago.
   */
  record(opts?: RecordOptions): string;
  stopRecording(): void;
  /** The ID of the replay being recorded, or undefined. */
  readonly recording: string | undefined;
  /**
   * Keeps the last `seconds` of the recording as a clip, which outlives the replay's retention,
   * and returns the clip's ID. Throws when the room isn't recording, made a clip less than
   * CLIP_INTERVAL ago, or has made MAX_CLIPS_PER_REPLAY of this replay, and for `share` when
   * the recording has private state.
   */
  clip(opts: ClipOptions): string;
  /**
   * A player's data, kept per project across rooms. A get within 5 seconds of this room's last
   * read or write of the key is answered from memory, so other writers' changes show within
   * 5 seconds and the room's own at once; `refresh()` drops what the room holds. Calls reject
   * with DataError, E_UNAVAILABLE when the data service can't be reached.
   */
  playerData(player: string): PlayerData;
  /**
   * A collection declared in irt.config.ts's `data.collections`. Gets are cached as for
   * playerData and lists aren't, except that after the room's own `put` the next get of the
   * entry reads it again, since the data service sets its times.
   */
  collection(name: string): Collection;
  /** A collection declared with leaderboard settings. Nothing of it is cached. */
  leaderboard(name: string): Leaderboard;
}

/**
 * What IRT passes last to every hook, call handler, write handler and bot hook, and to the
 * functions of interest, voice and seesPresence: the room and the room code's environment.
 * Hooks with more to say get a context that extends it, so a context can gain fields without
 * breaking a hook.
 */
export interface HookContext<R = Room> {
  room: R;
  /**
   * The project's secrets by name, as `irt secrets set` stores them. Under `irt dev`, the
   * shell's environment, without the names IRT reserves.
   */
  env: Readonly<Record<string, string | undefined>>;
  /**
   * Aborts once the room has hibernated or stopped, after onHibernate has run, so outbound work
   * room code started, such as a `fetch`, can be cancelled with it. A new one each time the
   * room starts or wakes.
   */
  signal: AbortSignal;
}

/** What onMessage gets after the message. */
export interface MessageContext<R = Room> extends HookContext<R> {
  connection: Connection;
  unreliable: boolean;
  /**
   * The view tick the client sent the message at, clamped as an input's is, or `room.tick` when
   * it sent none; `connection.viewTick` stays the last input's.
   */
  viewTick: number;
}

/** What onLeave gets after the connection. */
export interface LeaveContext<R = Room> extends HookContext<R> {
  /** True when the player's client closed on purpose; see onLeave. */
  left: boolean;
}

/** What onTick and a bot's `tick` get: `dt` is the fixed timestep in seconds. */
export interface TickContext<R = Room> extends HookContext<R> {
  dt: number;
}

/** What a write handler gets after the write: who wrote, and the entity written. */
export interface WriteContext<R = Room, K extends Kind<any> = Kind> extends HookContext<R> {
  connection: Connection;
  entity: RoomEntity<K>;
}

/** What onAlarm is told of the alarm that ran it. */
export interface AlarmInfo {
  /** The time the alarm was set to, in the past for a room that couldn't wake in time. */
  scheduledAt: number;
  /** 0, or how many times onAlarm has thrown for this alarm. */
  retry: number;
}

type Hook<E extends unknown[], C> = (...args: [...E, C]) => void | Promise<void>;

/** What onWake is told of a wake. `slept` is true for a room that went to sleep, whose connections are back. */
export interface WakeInfo {
  elapsed: number;
  savedAt: number;
  reason: WakeReason;
  slept: boolean;
}

/** The most bytes of JSON a connection's `data` keeps through a sleep. */
export const MAX_SLEPT_DATA = 4096;
/** How long a room waking from sleep waits for the router's `woken` before it carries on without it. */
export const WOKEN_WAIT = 2000;

/** The furthest ahead an alarm may be set: 365 days. */
export const MAX_ALARM_AHEAD = 365 * 24 * 3600 * 1000;
/** Seconds between the runs of an onAlarm that keeps throwing; after the last, the alarm is dropped. */
export const ALARM_RETRIES = [2, 4, 8, 16, 32, 64] as const;

/**
 * A room's code. Every hook takes what happened first and a context, carrying `room`, last.
 * Errors thrown by onMessage and onLeave are logged and the message dropped; one thrown by
 * fetch is logged and answered with a 500; an error in onJoin closes that connection with 4006;
 * an error anywhere else stops the room.
 */
export type RoomDefinition<S extends Kind<any> = Kind, P extends Kind<any> = Kind, D extends object = Record<string, any>, C extends Calls<any> = Calls, E extends Kind<any> = any> = RoomHooks<S, P, D, C, E> &
  (Ticks<S, P, D> | NoTicks);

/**
 * A room that simulates: it ticks `tickRate` times a second, from 1 to 120, and sends what
 * changed once per tick.
 */
export interface Ticks<S extends Kind<any>, P extends Kind<any>, D extends object> {
  tickRate: number;
  stepper?: Stepper<any>;
  /**
   * Fields the room records each tick, kept for MAX_REWIND_MS and a little more, in memory and
   * never in room state, for `room.rewind`.
   */
  history?: readonly History[];
  /** Runs each tick after the stepper, with the fixed timestep in seconds as `dt`. */
  onTick?: Hook<[], TickContext<Room<S, P, D>>>;
}

/** A room without ticks: it sends what its code changed as soon as that code yields. */
export interface NoTicks {
  tickRate?: undefined;
  stepper?: undefined;
  history?: undefined;
  onTick?: undefined;
}

/** What every room definition may have, with or without ticks. */
export interface RoomHooks<S extends Kind<any> = Kind, P extends Kind<any> = Kind, D extends object = Record<string, any>, C extends Calls<any> = Calls, E extends Kind<any> = any> {
  /** The room state version; a build that changes the format of room state increments it. */
  version?: number;
  /** Up migrations, keyed by the version each one produces. */
  migrations?: Record<number, Migration>;
  /** The schema from defineSchema, shared with the room's clients. Without one, the room has no entities or calls. */
  schema?: Schema<S, P, C, E>;
  interest?: Interest<Room<S, P, D>>;
  /** Turns on proximity voice: the room tells each connection who it hears and who hears it. */
  voice?: Voice<Room<S, P, D>>;
  /** Makes `room.data` each time the room starts or wakes, before onCreate or onWake. */
  data?: () => D;
  onCreate?: Hook<[], HookContext<Room<S, P, D>>>;
  /**
   * Runs when the room starts from room state, after hibernating or after its room host
   * restarted. `savedAt` is the wall-clock time room state was last written, by room.now(), and
   * `elapsed` is the milliseconds from then to now, never negative. `reason` is what woke it.
   */
  onWake?: Hook<[wake: WakeInfo], HookContext<Room<S, P, D>>>;
  /**
   * Runs when the room's alarm is due, then clears the alarm unless it set a new one. It runs at
   * least once per alarm, and again after a room host crash, so it must tolerate a repeat. When it
   * throws it runs again after 2, 4, 8, 16, 32 and 64 seconds, with `retry` counting, and then
   * the alarm is dropped; one that set a new alarm before throwing keeps it and isn't retried,
   * unless the new alarm is already due, which runs on the same schedule. Setting the alarm to the
   * time it holds once that time has come changes nothing, so onAlarm still clears it.
   */
  onAlarm?: Hook<[alarm: AlarmInfo], HookContext<Room<S, P, D>>>;
  onJoin?: Hook<[connection: Connection], HookContext<Room<S, P, D>>>;
  /**
   * Whether `viewer` sees `entry` in presence, such as to hide players it blocked. Without it,
   * every connection sees every player's presence. Runs each tick for each connection and each
   * other player's entry, so keep it cheap; a player always sees its own entry. An error stops
   * the room, as one in interest does.
   */
  seesPresence?: (viewer: Connection, entry: PresenceEntry, context: HookContext<Room<S, P, D>>) => boolean;
  onMessage?: Hook<[message: Message], MessageContext<Room<S, P, D>>>;
  /**
   * Runs when a connection closes, and for each open connection before the room hibernates.
   * `left` is true when the player's client closed on purpose; it's false for a dropped
   * network, a closed tab over WebTransport, a kick or any close by the router, and before a
   * hibernation. A client chooses to leave, so a player can leave just before losing; ignore
   * or penalise `left` where that matters.
   */
  onLeave?: Hook<[connection: Connection], LeaveContext<Room<S, P, D>>>;
  /**
   * Runs once when a player's presence ends, at the start of the tick that removes it: the next
   * tick after its last connection closed with `left`, else PRESENCE_GRACE after it dropped with
   * no new one. Until the hook first awaits, the
   * player's entry is still in presence, not connected and holding no seat. Before the room hibernates it runs,
   * after onLeave for each connection, for every player still in presence, all of them marked
   * not connected. Not after a room host crash. The place to delete a player's avatar, which then
   * survives a dropped network. Errors are logged, as for onLeave. When the presence ends, each
   * kind's `onOwnerLeave` then applies to what the player still owns; not at a hibernation.
   */
  onPlayerLeave?: Hook<[player: string], HookContext<Room<S, P, D>>>;
  onHibernate?: Hook<[], HookContext<Room<S, P, D>>>;
  /**
   * How long a player's private state is kept after the player was last connected, in
   * milliseconds of wall-clock time, or "forever" to keep it as long as the room. Defaults to
   * PRIVATE_RETENTION.
   */
  privateRetention?: number | "forever";
  /**
   * A handler for each kind with writable fields, by kind name, that decides what an owner write
   * applies. It takes the fields written; return the fields to apply, which may be those
   * or clamped values, or undefined to reject the write. Runs at the start of the tick, before
   * the stepper, or before the writer's own call, message or onLeave when one comes first; in a
   * room without ticks, as each write arrives. Must
   * be synchronous. A kind without a handler applies writes as sent; an error thrown rejects the
   * write.
   */
  writes?: WriteHandlers<P, E, Room<S, P, D>>;
  /**
   * Answers an HTTP request to the server API's `/projects/{p}/rooms/{id}/fetch/*`, waking the
   * room first. The request's URL is `https://room.invalid` and the path below `/fetch`, with
   * its query. Its body and the response's are at most MAX_FETCH_BODY bytes. An error thrown is
   * logged and answered with a 500, but a CallRejected isn't logged and is answered with a 422.
   */
  fetch?: (request: Request, context: HookContext<Room<S, P, D>>) => Response | Promise<Response>;
  /**
   * A handler for each call the schema declares, given args its parse function returned, or the
   * client's decoded JSON unchecked when it has none, and then the call's context. What a handler returns or resolves to,
   * JSON or bytes, is the reply; what it throws is the error, its message sent to the client.
   * Throw CallRejected for an expected rejection, which isn't logged as an error.
   */
  calls?: CallHandlers<C["signatures"], Room<S, P, D>>;
  /** The behaviours the room's bots run, by the name `room.bots.add` takes. */
  bots?: Record<string, BotBehaviour<Room<S, P, D>>>;
  /**
   * Puts the room to sleep once it has gone `after` milliseconds with no frame from any client
   * but a ping, no send, broadcast or state update, no store write and no call or server API
   * request in flight: it hibernates while the router holds its connections, and the next thing a
   * player does wakes it, with no one leaving. Opting in promises that the room keeps every
   * deadline in its alarm, not in timers or by counting ticks, and keeps in room state, or
   * rebuilds in onWake, anything else it needs. Without it a room sleeps only by
   * `room.hibernate({ keepConnections: true })`.
   */
  sleep?: { after: number };
}

/** What a call handler gets after its args: the connection that called, with the room. */
export interface CallContext<R = Room> extends HookContext<R> {
  connection: Connection;
  /** The view tick the client called at, clamped as an input's is, or `room.tick` when it sent none. */
  viewTick: number;
}

/**
 * A handler for each declared call, taking the args the client called with first, as the
 * function the client called would, and the call's context after them.
 */
export type CallHandlers<T, R> = {
  [K in keyof T]: T[K] extends CallSignature ? (args: CallArgs<T[K]>, context: CallContext<R>) => CallReply<T[K]> | Promise<CallReply<T[K]>> : never;
};

type SignaturesOf<Sc> = Sc extends Schema<any, any, Calls<infer T>> ? T : never;

/**
 * Types call handlers against a schema's calls, for handlers kept in their own files, and
 * returns them as given, to spread into `defineRoom`'s `calls` with the rest:
 * `calls: { ...shop, ...combat }`. `defineRoom` still reports a declared call with no handler.
 */
export function implement<Sc extends Schema<any, any, any>, K extends keyof SignaturesOf<Sc>, D extends object = Record<string, any>>(
  _schema: Sc,
  handlers: Pick<CallHandlers<SignaturesOf<Sc>, RoomOf<Sc, D>>, K>,
): Pick<CallHandlers<SignaturesOf<Sc>, RoomOf<Sc, D>>, K> {
  return handlers;
}

export type WriteHandler<K extends Kind<any>, R> = (
  write: { [N in WritableOf<K>]?: ValuesOf<K>[N] },
  context: WriteContext<R, K>,
) => Partial<ValuesOf<K>> | undefined;

/**
 * A write handler for each kind of P and E with writable fields, by kind name. Entity kinds the
 * type system doesn't know, as in `RoomDefinition<S, P, D, C>`, take handlers by any name.
 */
export type WriteHandlers<P extends Kind<any>, E extends Kind<any>, R> = [Kind] extends [E]
  ? { [name: string]: WriteHandler<any, R> | undefined }
  : { [T in P | E as [WritableOf<T>] extends [never] ? never : NonNullable<T["_name"]>]?: WriteHandler<T, R> };

/**
 * Checks a room definition. It returns the definition without its entity kinds' types, which
 * only type its write handlers, so it can be passed where any entity kinds are taken.
 */
export function defineRoom<S extends Kind<any> = Kind<{}>, P extends Kind<any> = Kind<{}>, D extends object = Record<string, any>, C extends Calls<any> = Calls, E extends Kind<any> = never>(
  def: RoomDefinition<S, P, D, C, E>,
): RoomDefinition<S, P, D, C> {
  const ruled = def.schema?.entities.find((k) => k.rules);
  if (ruled) throw new Error(`${ruled.name} has rules (spawn, ownership, position or limits), which only native rooms read; use the schema in a native room type, or drop the rules`);
  const led = def.schema?.entities.find((k) => k.onOwnerLeave === "leader");
  if (led) throw new Error(`${led.name} has onOwnerLeave "leader", but only native rooms have a leader; use "room" or "delete", or give the entities away in onPlayerLeave`);
  const rate = def.tickRate;
  if (rate !== undefined && (!Number.isInteger(rate) || rate < 1 || rate > 120)) throw new RangeError(`tickRate is ${rate}; it must be an integer from 1 to 120, though a native room type ticks at most 60`);
  if (rate === undefined) {
    const simulates = def.onTick ? "onTick" : def.stepper ? "a stepper" : def.history ? "a history" : undefined;
    if (simulates) throw new Error(`the room has ${simulates} but no tickRate; a room ticks only at the tickRate it declares`);
    const ticked = Object.entries(def.bots ?? {}).find(([, b]) => b.tick);
    if (ticked) throw new Error(`bot behaviour ${ticked[0]} has a tick hook but the room has no tickRate; a room ticks only at the tickRate it declares`);
  }
  const after = def.sleep?.after;
  if (def.sleep !== undefined && !(typeof after === "number" && Number.isFinite(after) && after > 0)) {
    throw new RangeError(`sleep.after is ${JSON.stringify(after)}; it must be a positive number of milliseconds`);
  }
  const keep = def.privateRetention;
  if (keep !== undefined && keep !== "forever" && !(typeof keep === "number" && Number.isFinite(keep) && keep > 0)) {
    throw new RangeError(`privateRetention is ${JSON.stringify(keep)}; it must be a positive number of milliseconds or "forever"`);
  }
  for (const h of def.history ?? []) {
    const schema = def.schema ?? defineSchema({});
    const i = schema.kinds.indexOf(h.kind);
    if (i < 2 || h.kind === schema.presence) throw new Error(`history lists ${h.kind.name}, which isn't an entity kind of the room's schema`);
  }
  for (const name of Object.keys(def.writes ?? {})) {
    const kind = def.schema && [def.schema.private, ...def.schema.entities].find((k) => k.name === name);
    if (!kind) throw new Error(`writes has a handler for ${name}, which isn't the private kind or an entity kind of the room's schema`);
    if (!kind.fields.some((f) => f.writable)) throw new Error(`writes has a handler for ${name}, which has no writable fields, so its owner never writes it`);
  }
  return def;
}

const MAX_MESSAGE = 64 * 1024;
/** How far behind the room a connection's view tick may be, in milliseconds. */
export const MAX_REWIND_MS = 1000;
const BASE_INTERVAL = 30_000;
/** The tick rate a replay of a room without ticks counts in. */
export const UNTICKED_REPLAY_RATE = 20;
/** The default privateRetention: private state of a player who has been gone this long is dropped. */
export const PRIVATE_RETENTION = 24 * 3600 * 1000;
/** The longest reason `kick` and `ban` take, in UTF-8 bytes: what a WebSocket close frame holds. */
export const MAX_CLOSE_REASON = 123;
/** The most bans a room holds at once. */
export const MAX_ROOM_BANS = 10_000;
/** The largest body of a request to a room's fetch, and of its response: 1 MiB. */
export const MAX_FETCH_BODY = 1024 * 1024;
const MB = 1024 * 1024;

export interface RoomContext {
  out(f: HostFrame): void;
  now(): number;
  wall(): number;
  /** Called once when the room stops from an error in its own code. */
  failed(room: RoomRuntime, reason: string): void;
  /** Sends a data service operation for the room. */
  query: DataQuery;
  /** Keeps a trace of recent messages and calls, for the inspector in `irt dev`. */
  trace?: boolean;
  /** Sends a `handoff` for the room, its JSON body, and resolves to the parent's reply. */
  handoff(json: string): Promise<HandoffReply>;
  /** The build the room host runs, "" when it wasn't told. */
  build?: string;
  /** A room without ticks has changes to send: the room host calls flushNow at the end of the current task. */
  flushSoon(): void;
  /** The room has housekeeping due by `at`, by `now()`'s clock, sooner than it last said: the room host calls housekeep then. */
  wake(at: number): void;
  /** The room code's `env`. */
  env: Readonly<Record<string, string | undefined>>;
}

/** A client message or call the room took, as the inspector shows it. */
export interface TraceEntry {
  kind: "message" | "unreliable" | "call";
  /** The call's name, or a JSON message's `type` when it's a string. */
  name: string;
  connection: number;
  player: string;
  tick: number;
  /** Bytes of the message or the call's args. */
  size: number;
  /** "ok", or the size of a call's reply, once it has one. */
  result?: string;
  error?: string;
}

/** Messages and calls the trace keeps, newest last. */
export const TRACE_LENGTH = 200;

/** What a room sends that keeps it from sleeping: what goes to clients, and stores. A pong doesn't, as a ping doesn't. */
const BUSY = new Set<HostFrame["type"]>(["send", "broadcast", "kick", "store-append"]);

export interface RoomInspection {
  tick: number;
  tickRate: number;
  connections: { id: number; player: string; meta: unknown }[];
  state: Record<string, unknown>;
  /** Private state by player, including players who aren't connected. */
  private: Record<string, Record<string, unknown>>;
  /** `hidden` marks entities of a hidden kind, which no connection is sent. */
  entities: { id: number; kind: string; owner: string | null; hidden: boolean; values: Record<string, unknown> }[];
  trace: TraceEntry[];
}

class Conn implements Connection {
  data: Record<string, any> = {};
  visible = new Set<Rec>();
  reset = true;
  rtt: number | undefined = undefined;
  /** Until when the room waits for this connection's `resume`, or undefined when it doesn't. */
  resumeBy: number | undefined = undefined;
  /** What the client said it holds, from `resume`, for the connection's first update. */
  resumeFrom: { update: number; held: Set<number> } | undefined = undefined;
  inputs = new Map<number, { seq: number; view: number; reckon: number; input: unknown }>();
  viewTick = 0;
  reckonTick = 0;
  input: unknown = undefined;
  lastQueued = 0;
  acked = 0;
  /** A dropped input's seq, acknowledged once no input before it is still queued. */
  ackAfter = 0;
  ackDirty = false;
  /** The sequence of the last write message the connection sent, from protocol 9. */
  writeSeq = 0;
  /** The sequence of the last write message the room applied, or dropped, every write before it with it. */
  wroteSeq = 0;
  /** `wroteSeq` as the client was last told it, with `wrote`. */
  wroteSent = 0;
  overCap = false;
  speakers: string[] = [];
  listeners: string[] = [];
  peersAt = -Infinity;
  /** The connection's peers changed within PEERS_INTERVAL of the last it was sent, so they wait. */
  peersWanted = false;
  /** Takes back the presence this connection's join gave its player. */
  undoPresence: () => void = () => {};
  presenceUndone = false;
  /**
   * Reopened from what the room saved as it went to sleep, until when another router's newer
   * reopen of its player can still take its place: through the wake's grace, by the
   * monotonic clock.
   */
  restoredUntil = -Infinity;
  constructor(
    readonly id: number,
    readonly player: string,
    readonly meta: unknown,
    /** The client protocol the connection speaks. */
    readonly protocol: number,
  ) {}
}

/** What a room host is told of a room as it starts it. */
export interface RoomStart {
  joinCode: string | null;
  /** The project's `voice.maxSpeakers`, a ceiling on the room's own, or null when unknown. */
  maxSpeakers: number | null;
  meta: unknown;
  creator: string | null;
  /** The room's seats, from its record and room size, or null from a parent before room host socket version 6. */
  maxPlayers: number | null;
  /** The handoff that created the room, from its record; null for none or a parent before version 7. */
  from?: Handoff | null;
  /** What woke the room; a parent before version 8 says nothing, which is a connect. */
  reason?: WakeReason;
}

/** How long the room waits for a reconnecting client's `resume` before sending it everything. */
export const RESUME_WAIT = 2000;
/** State update parts with fewer bytes of ops than this go plain. */
export const DEFLATE_FROM = 1024;

/** An error whose message is the whole reason a room stopped. */
export class RoomStopError extends Error {}

/**
 * Thrown by a call handler or fetch to reject as an expected outcome, such as a game rule. The
 * call fails with its message, or the request with a 422, as for any error, but the room
 * doesn't log it.
 */
export class CallRejected extends Error {
  name = "CallRejected";
}
// Bundles built with earlier SDKs set this key on each rejection, so it mustn't change.
brand(CallRejected, "irt.call-rejected");

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** One running room in a room host. */
export class RoomRuntime implements Room {
  readonly schema: Schema;
  readonly entities: Entities;
  readonly presence: Presence;
  readonly bots: RoomBots;
  /** The people a handoff brought who haven't joined yet, whose seats bots don't take until reservedUntil. */
  private readonly reserved = new Set<string>();
  private reservedUntil = 0;
  readonly maxPlayers: number;
  readonly tickRate: number;
  readonly data: Record<string, any>;
  tick = 0;
  /** One per flush, from 1 in each run of the room, so a resume can say which update its client applied. */
  update = 0;
  /** A room without ticks has asked for a flush the room host hasn't run yet. */
  flushPending = false;
  /** When the room next has housekeeping due, by the monotonic clock. */
  wakeAt = Infinity;
  stopped = false;
  /** The room state version this room migrated from when it started, or 0. */
  migratedFrom = 0;
  readonly profile = new TickProfile();
  readonly trace: TraceEntry[] | undefined;
  readonly history: RoomHistory | undefined;
  private shared: Rec;
  private readonly privates = new Map<string, Rec>();
  private readonly seen = new Map<string, number>();
  private readonly conns = new Map<number, Conn>();
  private readonly created = new Set<Rec>();
  private readonly dirtyRecs = new Set<Rec>();
  private deletedRecs: Rec[] = [];
  private readonly keys = new Map<Rec, InterestKey[]>();
  private readonly index = new Map<InterestKey, Set<Rec>>();
  private staleKeys = new Set<Rec>();
  private lastBaseAt = 0;
  /** When the room started, by the monotonic clock. */
  private readonly startedAt: number;
  /** The room has appended to the store since its last base, so it owes one BASE_INTERVAL after it. */
  private storedSinceBase = false;
  /** The wall-clock time room state was last written to the store. */
  private savedAt = 0;
  /** Set once the room has started, so a join can be sent its state before the next tick. */
  private running = false;
  private writes: { conn: Conn; rec: Rec; next: Map<number, unknown> }[] = [];
  /** Owned entities their owners wrote this tick, so the flush checks them for corrections. */
  private readonly written = new Set<Rec>();
  /** The events the stepper emitted this tick, by the player they're for. */
  private readonly events = new Map<string, Uint8Array[]>();
  private readonly emitted = (event: Kind, values: unknown[], by: string) => {
    const op = encodeEvent(this.schema, event, values);
    const list = this.events.get(by);
    if (list) list.push(op);
    else this.events.set(by, [op]);
  };
  private readonly ownerMoved = new Set<Rec>();
  private readonly banned = new Map<string, RoomBan>();
  private readonly muted = new Map<string, RoomMute>();
  /** The mutes the parent was last told of, so it hears of each change once. */
  private toldMutes = "";
  /** Bans, mutes and bots made, changed and lifted since the last flush, for the store. */
  private roomOps: LogOp[] = [];
  /** Players a connection of which was sent an update since the room started, whose clients may hold its state. */
  private readonly runPlayers = new Set<string>();
  /** The stats window the room host last sent for the room, for the server API's profile call. */
  lastProfile: { window: number; profile: ProfileSummary } | undefined;
  readonly joinCode: string | null;
  readonly meta: unknown;
  readonly creator: string | null;
  readonly from: Handoff | null;
  private readonly maxSpeakers: number | null;
  /** Replies to calls that changed room state, sent once the store-append carrying it is out. */
  private heldReplies: (() => void)[] = [];
  private recorder: Recorder | undefined;
  private alarmAt: number | undefined;
  /** Counts setAlarm and clearAlarm calls, so a finished onAlarm can tell whether it set a new alarm. */
  private alarmChanges = 0;
  private alarmRunning = false;
  /** The next run of an onAlarm that threw, by the room's clock. */
  private alarmRetry: { retry: number; at: number } | undefined;
  /** Runs onAlarm at the first tick whatever the clock says, on a wake for the alarm. */
  private alarmWake = false;
  /** Asks to hibernate as idle once the alarm wake's onAlarm is done, when no one has connected. */
  private idleAfterAlarm = false;
  private readonly reason: WakeReason;
  /**
   * When the room was last busy, by its monotonic clock: a client sent something but a ping, or
   * the room sent, stored or answered something. Its sleep.after counts from here.
   */
  private lastActive: number;
  /** room.hibernate({ keepConnections: true }) was called; the room asks to sleep once nothing is in flight. */
  private sleepWanted = false;
  /** Calls and server API requests the room hasn't answered, which keep it from sleeping. */
  private inFlight = 0;
  private settleWaiters: (() => void)[] = [];
  /** After a wake, the players who owned entities, whose onOwnerLeave applies if they aren't back in presence by `at`. */
  private ownersBack: { at: number; owners: Set<string> } | undefined;
  /**
   * A room waking from sleep: the connections it saved, by player, until `woken` and then for
   * PRESENCE_GRACE, while another router's held connections can still reopen theirs.
   */
  private saved: Map<string, Slept["connections"][number]> | undefined;
  /** When the saved connections not back since `woken` get onLeave, by the monotonic clock. */
  private savedUntil = Infinity;
  /** What onWake is told once `woken` comes, for a room waking from sleep. */
  private sleptWake: WakeInfo | undefined;
  private readonly rawOut: (f: HostFrame) => void;
  /** Milliseconds the flush in progress spent in interest, for the profile's `interest`. */
  private interestMs = 0;
  private recordedAt = -Infinity;
  private readonly dataCache: DataCache;
  private readonly aborter = new AbortController();
  /** The context of hooks with nothing more to say, and the base of every other. */
  readonly context: HookContext;
  private readonly tracker:{ dirty(rec: Rec): void; created(rec: Rec): void; deleted(rec: Rec): void; ownerChanged(rec: Rec): void; claimed(id: number): void };

  constructor(
    readonly def: RoomDefinition<any, any, any, any>,
    readonly address: RoomAddress,
    opts: RoomStart,
    private readonly ctx: RoomContext,
  ) {
    const out = ctx.out;
    this.rawOut = out;
    this.ctx = {
      ...ctx,
      out: (f) => {
        if (BUSY.has(f.type)) this.lastActive = ctx.now();
        out(f);
      },
    };
    this.lastActive = ctx.now();
    this.startedAt = ctx.now();
    this.joinCode = opts.joinCode;
    this.maxSpeakers = opts.maxSpeakers;
    this.meta = opts.meta;
    this.creator = opts.creator;
    this.from = opts.from ?? null;
    this.reason = opts.reason ?? "connect";
    this.schema = def.schema ?? defineSchema({});
    this.tickRate = def.tickRate ?? 0;
    this.context = Object.freeze({ room: this, env: ctx.env, signal: this.aborter.signal });
    this.data = def.data?.() ?? {};
    this.dataCache = new DataCache(() => ctx.wall());
    if (ctx.trace) this.trace = [];
    const tracker = {
      dirty: (rec: Rec) => {
        this.dirtyRecs.add(rec);
        this.changed();
      },
      created: (rec: Rec) => {
        this.created.add(rec);
        this.changed();
        // Every connection sees presence and none sees a hidden entity, so neither has interest keys.
        if (def.interest && rec.kind !== this.schema.presence && !rec.kind.hidden) this.staleKeys.add(rec);
      },
      deleted: (rec: Rec) => {
        this.changed();
        this.dirtyRecs.delete(rec);
        this.written.delete(rec);
        this.ownerMoved.delete(rec);
        if (this.created.delete(rec)) this.unindex(rec);
        else this.deletedRecs.push(rec);
      },
      ownerChanged: (rec: Rec) => {
        rec.ownerCopy = undefined;
        if (!this.created.has(rec)) this.ownerMoved.add(rec);
        this.changed();
      },
      claimed: (id: number) => this.presence.move(id),
    };
    this.tracker = tracker;
    this.entities = new Entities((k) => this.schema.indexOf(k), tracker, FIRST_ENTITY_ID);
    this.presence = new Presence(this.schema, tracker, (id) => this.entities.rec(id) !== undefined, (player) =>
      console.error(JSON.stringify({ level: "error", project: this.project, room: this.id, player, msg: `the room holds ${MAX_PRESENCE} players' presence; this player has none` })),
    );
    this.maxPlayers = Math.min(opts.maxPlayers ?? MAX_PRESENCE, MAX_PRESENCE);
    this.bots = new RoomBots({
      room: this,
      context: this.context,
      behaviours: def.bots ?? {},
      checkSeat: () => {
        if (this.presence.seats >= this.maxPlayers) throw new RangeError(`room.bots.add: people and bots already fill the room's ${this.maxPlayers} seats`);
      },
      seats: () => this.botSeats(),
      now: () => this.ctx.now(),
      filled: (level) => {
        this.roomOp({ fill: level });
        // Bots are added up to the level by the next housekeeping, as they are after a leave.
        this.deadline(this.ctx.now());
      },
      joined: (player, name, status) => {
        this.presence.addBot(player, name);
        if (status !== null) this.presence.set(player, { status });
        this.privateRec(player);
      },
      left: (player) => {
        this.seen.set(player, this.ctx.wall());
        this.presence.release(player);
        this.playerLeft(player);
        this.ownerLeft(player);
        this.presence.end(player);
        this.deadline(this.ctx.now());
      },
      presenceOf: (player) => {
        const e = this.presence.get(player)!;
        return { name: e.name, status: e.status };
      },
      changed: (change) => this.roomOp(typeof change === "string" ? { unbot: change } : { bot: change }),
      error: (player, msg, e) => console.error(JSON.stringify({ level: "error", project: this.project, room: this.id, player, tick: this.tick, msg, error: describe(e) })),
    });
    if (def.history?.length) {
      let logged = false;
      this.history = new RoomHistory(def.history, historyTicks(this.tickRate, MAX_REWIND_MS), this.entities, () => {
        if (logged) return;
        logged = true;
        console.error(JSON.stringify({ level: "error", project: this.project, room: this.id, msg: `the room's history holds ${MAX_HISTORY / MB} MB; new entities aren't recorded until older ones leave it` }));
      });
    }
    const sharedKind = this.schema.kinds[0]!;
    this.shared = new Rec(SHARED_ID, 0, sharedKind, initialValues(sharedKind, undefined), tracker);
    this.entities.shared = () => this.shared;
  }

  get project(): string {
    return this.address.project;
  }
  get id(): string {
    return this.address.id;
  }
  get state(): RoomEntity {
    return this.shared.object;
  }
  get connections(): ReadonlyMap<number, Connection> {
    return this.conns;
  }
  now(): number {
    return this.ctx.wall();
  }

  private(connection: Connection): RoomEntity;
  private(player: string): RoomEntity | undefined;
  private(player: string, opts: { create: true }): RoomEntity;
  private(player: Connection | string, opts?: { create?: boolean }): RoomEntity | undefined {
    if (typeof player !== "string") {
      const rec = this.privates.get(player.player);
      if (!rec) throw new Error(`connection ${player.id} isn't open in room ${this.id}`);
      return rec.object;
    }
    checkPlayer(player, "room.private");
    if (opts?.create) return this.privateRec(player).object;
    return this.privates.get(player)?.object;
  }

  privatePlayers(): string[] {
    return [...this.privates.keys()];
  }

  private privateRec(player: string): Rec {
    let rec = this.privates.get(player);
    if (!rec) {
      const k = this.schema.kinds[1]!;
      rec = new Rec(PRIVATE_ID, 1, k, initialValues(k, undefined), this.tracker, player);
      this.privates.set(player, rec);
      this.seen.set(player, this.ctx.wall());
      // Room state logs private state as changes, and decoding fills the rest from types alone, so
      // fields with initial values go in the log as if set.
      k.fields.forEach((f, i) => f.initial !== undefined && rec!.changes.set(i, true));
      if (rec.changes.size > 0) this.tracker.dirty(rec);
    }
    return rec;
  }

  send(connection: Connection, message: Message, opts?: SendOptions): void {
    if (!this.conns.has(connection.id)) return;
    const { flags, payload } = this.encodeMessage(message, opts);
    this.ctx.out({ type: "send", room: this.address, connection: connection.id, flags, payload });
  }

  broadcast(message: Message, opts?: SendOptions & { except?: Connection }): void {
    const { flags, payload } = this.encodeMessage(message, opts);
    this.recorder?.message(payload);
    this.ctx.out({ type: "broadcast", room: this.address, except: opts?.except?.id ?? 0, flags, payload });
  }

  private encodeMessage(message: Message, opts: SendOptions | undefined): { flags: number; payload: Uint8Array } {
    const binary = message instanceof Uint8Array;
    const body = binary ? message : encoder.encode(JSON.stringify(message ?? null));
    if (body.length > MAX_MESSAGE) throw new RangeError(`message is ${body.length} bytes; the limit is ${MAX_MESSAGE}`);
    const type = opts?.unreliable ? "unreliable" : "message";
    return {
      flags: opts?.unreliable ? FLAG_UNRELIABLE : 0,
      payload: encodeServer({ type, flags: binary ? 0 : FLAG_JSON, payload: body }),
    };
  }

  kick(connection: Connection, reason = ""): void {
    checkReason(reason);
    const conn = this.conns.get(connection.id);
    if (conn) this.closeConn(conn, CloseCode.Kicked, reason);
  }

  private closeConn(conn: Conn, code: number, reason: string): void {
    // Until the connection's first state update no flush has sent its presence to anyone.
    if (conn.reset && !conn.presenceUndone) {
      conn.undoPresence();
      conn.presenceUndone = true;
      // A player back in its grace is marked not connected again by the next housekeeping.
      this.deadline(this.ctx.now());
    }
    this.ctx.out({ type: "kick", room: this.address, connection: conn.id, code, reason });
  }

  ban(player: string, opts: { reason?: string; expiresAt?: number } = {}): void {
    checkPlayer(player, "room.ban");
    const reason = opts.reason ?? "";
    checkReason(reason);
    const at = opts.expiresAt;
    if (at !== undefined && !(typeof at === "number" && Number.isFinite(at) && at > 0)) {
      throw new RangeError(`room.ban expiresAt is ${JSON.stringify(at)}; it must be wall-clock milliseconds, as Date.now() gives`);
    }
    this.pruneBans();
    if (!this.banned.has(player) && this.banned.size >= MAX_ROOM_BANS) throw new RangeError(`the room has ${MAX_ROOM_BANS} bans, the most it holds`);
    const ban: RoomBan = { player, reason, expiresAt: at ?? null };
    this.banned.set(player, ban);
    this.roomOp({ ban });
    for (const conn of this.conns.values()) if (conn.player === player) this.closeConn(conn, CloseCode.RoomBanned, reason);
  }

  unban(player: string): boolean {
    this.pruneBans();
    if (!this.banned.delete(player)) return false;
    this.roomOp({ unban: player });
    return true;
  }

  bans(): RoomBan[] {
    this.pruneBans();
    return [...this.banned.values()];
  }

  private pruneBans(): void {
    const now = this.ctx.wall();
    for (const [player, b] of this.banned) if (b.expiresAt !== null && b.expiresAt <= now) this.banned.delete(player);
  }

  muteVoice(player: string, opts: { expiresAt?: number } = {}): void {
    checkPlayer(player, "room.muteVoice");
    const at = opts.expiresAt;
    if (at !== undefined && !(typeof at === "number" && Number.isFinite(at) && at > 0)) {
      throw new RangeError(`room.muteVoice expiresAt is ${JSON.stringify(at)}; it must be wall-clock milliseconds, as Date.now() gives`);
    }
    this.pruneMutes();
    if (!this.muted.has(player) && this.muted.size >= MAX_ROOM_BANS) throw new RangeError(`the room has ${MAX_ROOM_BANS} voice mutes, the most it holds`);
    const mute: RoomMute = { player, expiresAt: at ?? null };
    this.muted.set(player, mute);
    this.roomOp({ mute });
    this.tellMutes();
    if (at !== undefined) this.deadline(this.monotonic(at));
  }

  unmuteVoice(player: string): boolean {
    this.pruneMutes();
    if (!this.muted.delete(player)) return false;
    this.roomOp({ unmute: player });
    this.tellMutes();
    return true;
  }

  /** Tells the parent the room's mutes when they changed, for the voice server's permissions. */
  private tellMutes(): void {
    const players = [...this.muted.keys()].sort();
    const told = players.join("\n");
    if (told === this.toldMutes) return;
    this.toldMutes = told;
    if (this.running) this.ctx.out({ type: "voice-mutes", room: this.address, players });
  }

  voiceMutes(): RoomMute[] {
    this.pruneMutes();
    return [...this.muted.values()];
  }

  private pruneMutes(): void {
    const now = this.ctx.wall();
    for (const [player, m] of this.muted) if (m.expiresAt !== null && m.expiresAt <= now) this.muted.delete(player);
  }

  hibernate(opts?: { keepConnections?: boolean }): void {
    if (opts?.keepConnections) {
      this.sleepWanted = true;
      this.deadline(this.ctx.now());
    } else this.ctx.out({ type: "hibernate-request", room: this.address });
  }

  /** Aborts the context's signal, once the room has hibernated or stopped. */
  abort(): void {
    this.aborter.abort(new DOMException("the room hibernated or stopped", "AbortError"));
  }

  setPublic(isPublic: boolean): void {
    if (typeof isPublic !== "boolean") throw new TypeError("setPublic takes true or false");
    this.ctx.out({ type: "public", room: this.address, public: isPublic });
  }

  /** Whether the room waits for the router's `woken` before it runs, after waking from sleep. */
  get awaitingWoken(): boolean {
    return this.sleptWake !== undefined;
  }

  /** Resolves once the room has answered every call and server API request in flight. */
  settled(): Promise<void> {
    if (this.inFlight === 0) return Promise.resolve();
    return new Promise((resolve) => this.settleWaiters.push(resolve));
  }

  private began(): void {
    this.inFlight++;
    this.lastActive = this.ctx.now();
  }

  private ended(): void {
    this.inFlight--;
    this.lastActive = this.ctx.now();
    if (this.inFlight > 0) return;
    if (this.sleepWanted) this.deadline(this.ctx.now());
    const waiters = this.settleWaiters;
    this.settleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  /**
   * Asks to sleep when a sleep was asked for or sleep.after has passed since the room was last
   * busy, once nothing is in flight and no player's presence is in its grace, whose end is a
   * state update still to come. The idle clock starts again, so a request the host drops is made
   * again after the next idle period.
   */
  private checkSleep(): void {
    const after = this.def.sleep?.after;
    const due = this.sleepWanted || (after !== undefined && this.ctx.now() - this.lastActive >= after);
    if (!due || this.inFlight > 0 || this.alarmRunning || this.presence.leaving || this.ownersBack || this.saved) return;
    this.sleepWanted = false;
    this.lastActive = this.ctx.now();
    this.ctx.out({ type: "sleep-request", room: this.address });
  }

  get alarm(): number | undefined {
    return this.alarmAt;
  }

  setAlarm(at: number): void {
    if (typeof at !== "number" || !Number.isFinite(at)) {
      throw new RangeError(`room.setAlarm: ${JSON.stringify(at)} isn't a time; give wall-clock milliseconds, as room.now() gives`);
    }
    const latest = this.ctx.wall() + MAX_ALARM_AHEAD;
    if (at > latest) throw new RangeError(`room.setAlarm: ${new Date(at).toISOString()} is more than 365 days ahead`);
    // 0 means no alarm on the wire and in room state, and any time before now runs at once.
    this.putAlarm(Math.max(at, 1));
  }

  clearAlarm(): void {
    this.putAlarm(undefined);
  }

  private putAlarm(at: number | undefined): void {
    if (at === this.alarmAt) {
      // Setting the alarm again to a time still to come keeps it past a running onAlarm, which
      // an alarm wake runs before the room's clock may reach it; a time that has come would only
      // run onAlarm again at once.
      if (at !== undefined && at > this.ctx.wall()) this.alarmChanges++;
      return;
    }
    this.alarmChanges++;
    this.alarmRetry = undefined;
    this.alarmAt = at;
    this.roomOp({ alarm: at ?? 0 });
    if (this.running) this.ctx.out({ type: "alarm", room: this.address, at: at ?? 0 });
    if (at !== undefined) this.deadline(this.monotonic(at));
  }

  /** Runs onAlarm when the alarm is due, or its retry is. */
  private checkAlarm(): void {
    if (this.alarmAt === undefined || this.alarmRunning) return;
    const now = this.ctx.wall();
    if (!this.alarmWake && now < (this.alarmRetry?.at ?? this.alarmAt)) return;
    this.alarmWake = false;
    const info = { scheduledAt: this.alarmAt, retry: this.alarmRetry?.retry ?? 0 };
    const changes = this.alarmChanges;
    this.alarmRunning = true;
    const done = (failed: boolean, e?: unknown) => {
      this.alarmRunning = false;
      this.lastActive = this.ctx.now();
      if (this.stopped) return;
      // A sleep or an idle hibernation may have waited for onAlarm to finish.
      this.deadline(this.ctx.now());
      if (!failed) {
        this.alarmRetry = undefined;
        if (this.alarmChanges === changes) this.clearAlarm();
        return;
      }
      const at = this.alarmAt;
      if (at === undefined) {
        this.logError(undefined, "onAlarm threw after clearing the alarm", e);
        return;
      }
      if (this.alarmChanges !== changes && at > this.ctx.wall()) {
        this.logError(undefined, "onAlarm threw after setting a new alarm, which it keeps", e);
        return;
      }
      const wait = ALARM_RETRIES[info.retry];
      if (wait === undefined) {
        this.logError(undefined, `onAlarm threw on its last retry; the alarm set for ${new Date(at).toISOString()} is dropped`, e);
        this.clearAlarm();
        return;
      }
      this.logError(undefined, `onAlarm threw; it runs again in ${wait} s`, e);
      this.alarmRetry = { retry: info.retry + 1, at: this.ctx.wall() + wait * 1000 };
      this.deadline(this.monotonic(this.alarmRetry.at));
    };
    const start = this.ctx.now();
    try {
      const r = this.def.onAlarm?.(info, this.context);
      if (r && typeof (r as Promise<unknown>).then === "function") {
        (r as Promise<unknown>).then(
          () => done(false),
          (e) => done(true, e),
        );
      } else done(false);
    } catch (e) {
      done(true, e);
    }
    this.profile.add(ON_ALARM, start, this.ctx.now());
  }

  /**
   * After an alarm wake with no one connected, asks to hibernate as idle once onAlarm is done
   * and the flush that cleared its alarm is out, rather than 30 seconds later.
   */
  private hibernateAfterAlarm(): void {
    if (!this.idleAfterAlarm || this.alarmRunning || this.alarmRetry || this.alarmWake) return;
    this.idleAfterAlarm = false;
    if (this.conns.size === 0) this.ctx.out({ type: "hibernate-request", room: this.address, idle: true });
  }

  playerData(player: string): PlayerData {
    checkPlayer(player, "room.playerData");
    if (isBot(player)) throw new Error(`room.playerData: ${player} is a bot, and bots have no player data`);
    return new PlayerData(this.ctx.query, () => player, this.dataCache);
  }

  collection(name: string): Collection {
    return new Collection(this.ctx.query, name, this.dataCache);
  }

  leaderboard(name: string): Leaderboard {
    return new Leaderboard(this.ctx.query, name);
  }

  rewind<K extends Kind<any>, F extends string>(history: History<K, F>, tick: number): ReadonlyMap<number, PastEntity<K, F>> {
    if (!this.history) throw new Error("room.rewind: the room's definition lists no history");
    return this.history.at(history, tick) as Map<number, PastEntity<K, F>>;
  }

  get recording(): string | undefined {
    return this.recorder?.id;
  }

  record(opts: RecordOptions = {}): string {
    if (this.stopped) throw new Error(`room ${this.id} has stopped`);
    if (this.recorder) throw new Error(`room ${this.id} is recording replay ${this.recorder.id} already; call stopRecording first`);
    const now = this.ctx.now();
    if (now - this.recordedAt < RECORD_INTERVAL) {
      throw new Error(`room ${this.id} started a recording less than ${RECORD_INTERVAL / 1000} s ago; a room starts at most one every ${RECORD_INTERVAL / 1000} s`);
    }
    const id = opts.id ?? randomReplayId();
    checkReplayId(id, "replay ID");
    const header = encodeReplayHeader(this.schema, { tickRate: this.ticks ? this.tickRate : UNTICKED_REPLAY_RATE, startedAt: this.ctx.wall(), private: opts.private ?? false, messages: opts.messages ?? false });
    this.recordedAt = now;
    this.recorder = new Recorder(id, opts.private ?? false, opts.messages ?? false, now);
    this.ctx.out({ type: "replay-start", room: this.address, id, header });
    return id;
  }

  stopRecording(): void {
    if (!this.recorder) return;
    this.recorder = undefined;
    this.ctx.out({ type: "replay-end", room: this.address });
  }

  clip(opts: ClipOptions): string {
    const rec = this.recorder;
    if (!rec) throw new Error(`room ${this.id} isn't recording; call record before clip`);
    const { seconds } = opts;
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_CLIP_SECONDS) {
      throw new RangeError(`clip seconds is ${seconds}; it must be a whole number from 1 to ${MAX_CLIP_SECONDS}`);
    }
    const share = opts.share ?? false;
    if (typeof share !== "boolean") throw new TypeError(`clip share is ${JSON.stringify(share)}; it must be true or false`);
    if (share && rec.withPrivate) throw new Error(`replay ${rec.id} records private state, so its clips can't be shared`);
    const now = this.ctx.now();
    if (now - rec.clipAt < CLIP_INTERVAL) throw new Error(`room ${this.id} made a clip less than ${CLIP_INTERVAL / 1000} s ago`);
    if (rec.clips >= MAX_CLIPS_PER_REPLAY) throw new Error(`replay ${rec.id} has ${MAX_CLIPS_PER_REPLAY} clips, the most it can have`);
    const id = opts.id ?? randomReplayId();
    checkReplayId(id, "clip ID");
    rec.clipAt = now;
    rec.clips++;
    this.ctx.out({ type: "clip", room: this.address, id, seconds, share });
    return id;
  }

  /**
   * The tick a replay chunk is numbered by: the room's, or in a room without ticks the time
   * since it started on a clock of UNTICKED_REPLAY_RATE ticks a second, which its replay's
   * header gives as its tick rate.
   */
  private replayTick(): number {
    return this.ticks ? this.tick : Math.floor(((this.ctx.now() - this.startedAt) * UNTICKED_REPLAY_RATE) / 1000);
  }

  /** Records the flush that just ran: its ops, as an all-seeing connection gets them. */
  private recordTick(enterOf: (rec: Rec) => Uint8Array, changes: ReadonlyMap<Rec, Uint8Array>, owners: ReadonlyMap<Rec, Uint8Array>): void {
    const rec = this.recorder!;
    const room: Uint8Array[] = [];
    for (const r of this.deletedRecs) room.push(encodeLeave(r.id));
    for (const r of this.created) room.push(enterOf(r));
    for (const [r, op] of changes) if (r.privateTo === undefined) room.push(op);
    room.push(...owners.values());
    const privates = rec.withPrivate ? [...this.privates].map(([player, r]) => ({ player, enter: () => enterOf(r), change: changes.get(r) })) : [];
    const full = () => [enterOf(this.shared), ...[...this.entities.recs()].map(enterOf), ...[...this.presence.recs()].map(enterOf)];
    const now = this.ctx.now();
    const chunk = rec.chunk(now, { room, privates, full });
    if (!chunk) return;
    const stop = (why: string) => {
      console.error(JSON.stringify({ level: "error", project: this.project, room: this.id, replay: rec.id, msg: `recording stopped: ${why}` }));
      this.stopRecording();
    };
    if (chunk.records.length > MAX_REPLAY_CHUNK) return stop(`tick ${this.replayTick()} recorded ${chunk.records.length} bytes; a tick records at most ${MAX_REPLAY_CHUNK}`);
    rec.bytes += chunk.records.length;
    if (rec.bytes > MAX_REPLAY_BYTES) return stop(`the replay reached ${MAX_REPLAY_BYTES / MB} MB, the most a replay holds`);
    this.ctx.out({ type: "replay-chunk", room: this.address, flags: chunk.flags, tick: this.replayTick(), records: chunk.records });
    if (now - rec.startedAt >= MAX_REPLAY_MS) stop(`the replay reached ${MAX_REPLAY_MS / 3600_000} hours, the longest a replay records`);
  }

  /** Runs a hook, stopping the room if it throws or rejects. Resolves false when it failed. */
  run<A extends unknown[]>(hook: ((...args: A) => unknown) | undefined, ...args: A): Promise<boolean> | boolean {
    if (!hook || this.stopped) return !this.stopped;
    try {
      const r = hook(...args);
      if (r && typeof (r as Promise<unknown>).then === "function") {
        return (r as Promise<unknown>).then(
          () => !this.stopped,
          (e) => {
            this.fail(e);
            return false;
          },
        );
      }
      return true;
    } catch (e) {
      this.fail(e);
      return false;
    }
  }

  fail(e: unknown): void {
    if (this.stopped) return;
    this.stopped = true;
    this.ctx.failed(this, e instanceof RoomStopError ? e.message : describe(e));
  }

  /**
   * Runs a hook whose errors cost only the message or connection at hand; `onError` handles one.
   * Returns a promise that settles with the hook's, when the hook returned one.
   */
  private contain<A extends unknown[]>(
    phase: number,
    hook: ((...args: A) => unknown) | undefined,
    onError: (e: unknown) => void,
    ...args: A
  ): Promise<void> | undefined {
    if (!hook || this.stopped) return undefined;
    const start = this.ctx.now();
    let settled: Promise<void> | undefined;
    try {
      const r = hook(...args);
      if (r && typeof (r as Promise<unknown>).then === "function") {
        settled = (r as Promise<unknown>).then(
          () => undefined,
          (e) => {
            if (!this.stopped) onError(e);
          },
        );
      }
    } catch (e) {
      onError(e);
    }
    this.profile.add(phase, start, this.ctx.now());
    return settled;
  }

  private traced(entry: TraceEntry): TraceEntry | undefined {
    const trace = this.trace;
    if (!trace) return undefined;
    if (trace.push(entry) > TRACE_LENGTH) trace.shift();
    return entry;
  }

  private logError(conn: Connection | undefined, msg: string, e: unknown): void {
    console.error(
      JSON.stringify({ level: "error", project: this.project, room: this.id, player: conn?.player, tick: this.tick, msg, error: describe(e) }),
    );
  }

  /** Starts the room from room state, or empty when `base` is empty. Resolves false if it failed. */
  async start(base: Uint8Array, log: readonly Uint8Array[]): Promise<boolean> {
    if (base.length === 0 && log.length === 0) {
      for (const p of this.from?.players ?? []) this.reserved.add(p.id);
      this.reservedUntil = this.ctx.now() + PRESENCE_GRACE;
      if (!this.addHandoffBots()) return false;
      if (!(await this.run(this.def.onCreate, this.context))) return false;
    } else {
      let data: RoomState;
      try {
        const stored = decodeRoomState(base, log);
        const version = this.def.version ?? 1;
        if (stored.version < version) this.migratedFrom = stored.version;
        data = migrate(stored, version, this.def.migrations ?? {});
        this.load(data);
        this.savedAt = data.savedAt;
        this.def.stepper?.load?.(data.stepper, this.entities);
      } catch (e) {
        this.fail(e);
        return false;
      }
      this.alarmAt = data.alarm;
      const info: WakeInfo = { elapsed: Math.max(0, this.ctx.wall() - data.savedAt), savedAt: data.savedAt, reason: this.reason, slept: !!data.slept };
      if (data.slept) {
        // No one left at the sleep, so presence is as it was until `woken` says who's back.
        for (const p of data.slept.presence) this.presence.restore(p.player, p.name, p.status);
        this.saved = new Map(data.slept.connections.map((c) => [c.player, c]));
        this.sleptWake = info;
      } else {
        // People's presence starts empty, so filling waits for those who were here to come back.
        this.bots.fillFrom = this.ctx.now() + PRESENCE_GRACE;
        // Owners keep what they own through a hibernation, and have the grace to come back for it.
        const owners = new Set([...this.entities.recs()].flatMap((r) => (r.owner === undefined ? [] : [r.owner])));
        if (owners.size > 0) this.ownersBack = { at: this.ctx.now() + PRESENCE_GRACE, owners };
        if (!(await this.wake(info))) return false;
      }
    }
    this.prunePrivate();
    this.clearChanges();
    // A client can't hold a change from before the room started, so a resume resends what it loaded.
    for (const rec of this.entities.recs()) rec.changedAt = this.update;
    // The room's start tells the parent these.
    this.pruneMutes();
    this.toldMutes = [...this.muted.keys()].sort().join("\n");
    this.emitBase();
    this.wakeAt = this.nextWake();
    this.running = !this.stopped;
    return !this.stopped;
  }

  /** Runs onWake, and what follows it, for a room started from room state. Resolves false if it failed. */
  private wake(info: WakeInfo): Promise<boolean> | boolean {
    const after = (ok: boolean) => {
      if (!ok) return false;
      // The control server's clock decided the alarm is due; the VM's may trail it.
      if (this.reason === "alarm") {
        this.alarmWake = this.alarmAt !== undefined;
        this.idleAfterAlarm = true;
      }
      this.bots.startAll();
      return true;
    };
    const ran = this.run(this.def.onWake, info, this.context);
    return typeof ran === "boolean" ? after(ran) : ran.then(after);
  }

  /**
   * Reopens a connection the room saved when it went to sleep, under its new ID and without
   * onJoin. Returns false when the player has no saved connection, for an ordinary join.
   */
  restore(id: number, player: string, meta: unknown, client: ClientHello | undefined): boolean {
    const saved = this.saved?.get(player);
    if (!saved) return false;
    this.saved!.delete(player);
    if (this.saved!.size === 0 && this.savedUntil < Infinity) {
      this.saved = undefined;
      this.savedUntil = Infinity;
    }
    const conn = new Conn(id, player, meta, client?.protocol ?? saved.protocol);
    conn.data = saved.data;
    conn.restoredUntil = this.ctx.now() + WOKEN_WAIT + PRESENCE_GRACE;
    conn.viewTick = conn.reckonTick = this.tick;
    this.conns.set(id, conn);
    this.seen.set(player, this.ctx.wall());
    conn.undoPresence = this.presence.join(player, meta);
    // Its client waits for a full update, which a room without ticks sends only in a flush, and
    // a wake by a call that changes nothing would otherwise ask for none.
    if (!this.ticks) this.flushPending = true;
    return true;
  }

  /**
   * The router's `woken`, or the wait for it over: onWake runs with `slept`. A saved connection
   * that didn't come back has PRESENCE_GRACE to, since the room's connections can be held on
   * two routers and only one router's `woken` waits for its own; then it gets onLeave, and its
   * player leaves presence after the same grace. Resolves false if the room failed.
   */
  async woke(): Promise<boolean> {
    const info = this.sleptWake;
    if (!info) return !this.stopped;
    this.sleptWake = undefined;
    if (!(await this.wake(info))) return false;
    if (this.saved?.size) {
      this.savedUntil = this.ctx.now() + PRESENCE_GRACE;
      this.deadline(this.savedUntil);
    } else this.saved = undefined;
    const connected = new Set([...this.conns.values()].map((c) => c.player));
    for (const player of this.presence.players()) if (!isBot(player) && !connected.has(player)) this.leftPresence(player);
    this.lastActive = this.ctx.now();
    return !this.stopped;
  }

  /** Adds the bots a lobby handed off, keeping their IDs, names and statuses. Returns false if the room failed. */
  private addHandoffBots(): boolean {
    const from = this.from;
    if (!from || from.bots.length === 0) return true;
    if (!from.behaviour) {
      console.error(JSON.stringify({ level: "error", project: this.project, room: this.id, msg: `the handoff from ${from.lobby} brings ${from.bots.length} bots but names no behaviour; the room starts without them` }));
      return true;
    }
    try {
      for (const b of from.bots) this.bots.adopt(from.behaviour, b.id, { name: b.name, status: b.status ?? undefined });
    } catch (e) {
      this.fail(e);
      return false;
    }
    return true;
  }

  handoff(opts: HandoffOptions): Promise<{ room: string; type: string }> {
    const conns = [...this.conns.values()];
    const players: HandoffPlayer[] = [];
    try {
      if (!opts || typeof opts.to !== "object" || opts.to === null || typeof opts.to.type !== "string" || !isRoomTypeName(opts.to.type)) {
        throw new TypeError("room.handoff: to.type must name a room type of the build, such as \"match\"");
      }
      const meta = opts.to.meta;
      if (meta !== undefined && (typeof meta !== "object" || meta === null || Array.isArray(meta))) throw new TypeError("room.handoff: to.meta must be an object");
      for (const p of opts.players) {
        const player = typeof p === "string" ? p : p.player;
        if (isBot(player)) throw new TypeError(`room.handoff: ${player} is a bot; a handoff moves people, and only a lobby brings bots`);
        const conn = conns.find((c) => c.player === player);
        if (!conn) throw new Error(`room.handoff: ${player} isn't connected to the room`);
        if (players.some((q) => q.id === player)) continue;
        const entry = this.presence.get(player);
        players.push({ id: player, name: entry?.name ?? "", status: entry?.status ?? null });
      }
      if (players.length === 0) throw new RangeError("room.handoff: players names nobody");
    } catch (e) {
      return Promise.reject(e);
    }
    const to = { type: opts.to.type, ...(opts.to.quickJoin ? { quickJoin: true } : {}), ...(opts.to.meta ? { meta: opts.to.meta } : {}) };
    return this.requestHandoff({ players, bots: [], to, stay: opts.stay === true }).then((reply) => {
      if ("error" in reply) throw new HandoffFailed(reply.error, reply.players);
      return reply;
    });
  }

  /** Sends a handoff as the parent's `handoff` frame takes it; a lobby's carries its bots and no `to`. */
  requestHandoff(body: { players: HandoffPlayer[]; bots: HandoffPlayer[]; to?: HandoffOptions["to"]; stay: boolean }): Promise<HandoffReply> {
    return this.ctx.handoff(JSON.stringify(body));
  }

  private load(data: RoomState): void {
    const kinds = new Map(this.schema.kinds.map((k, i) => [k.name, i] as const));
    const values = (k: Kind, v: Record<string, unknown>, what: string) => {
      try {
        return initialValues(k, v);
      } catch (e) {
        throw new Error(`room state for ${what} doesn't fit this build's declarations; add a migration: ${(e as Error).message}`);
      }
    };
    this.tick = data.tick;
    this.shared = new Rec(SHARED_ID, 0, this.schema.kinds[0]!, values(this.schema.kinds[0]!, data.state, "the shared state"), this.tracker);
    for (const [player, v] of Object.entries(data.private)) {
      const k = this.schema.kinds[1]!;
      this.privates.set(player, new Rec(PRIVATE_ID, 1, k, values(k, v, `the private state of ${player}`), this.tracker, player));
      this.seen.set(player, data.privateSeen[player] ?? data.savedAt);
    }
    for (const e of data.entities) {
      const index = kinds.get(e.kind);
      if (index === undefined || index < 2 || this.schema.kinds[index] === this.schema.presence) throw new Error(`room state has entities of kind ${e.kind}, which this build doesn't declare; add a migration`);
      const k = this.schema.kinds[index]!;
      const rec = new Rec(e.id, index, k, values(k, e.values, `${e.kind} ${e.id}`), this.tracker);
      try {
        if (e.owner !== undefined) {
          checkOwner(k, e.owner, `${e.kind} ${e.id}`);
          rec.owner = e.owner;
        }
        this.entities.insert(rec);
      } catch (err) {
        throw new Error(`room state doesn't fit this build's declarations; add a migration: ${(err as Error).message}`);
      }
      if (this.def.interest && !k.hidden) this.staleKeys.add(rec);
    }
    this.entities.nextId = Math.max(this.entities.nextId, data.nextId);
    for (const b of data.bans ?? []) this.banned.set(b.player, b);
    for (const m of data.mutes ?? []) this.muted.set(m.player, m);
    this.bots.restore(data.bots ?? [], data.nextBot ?? 1, data.fill);
  }

  /** Drops the private state of players gone longer than the room's privateRetention. */
  private prunePrivate(): void {
    const retention = this.def.privateRetention ?? PRIVATE_RETENTION;
    const now = this.ctx.wall();
    const connected = new Set([...this.conns.values()].map((c) => c.player));
    for (const b of this.bots) connected.add(b.player);
    for (const player of this.privates.keys()) {
      if (connected.has(player)) this.seen.set(player, now);
      else if (retention !== "forever" && now - (this.seen.get(player) ?? now) > retention) {
        this.privates.delete(player);
        this.seen.delete(player);
      }
    }
  }

  /**
   * Encodes the whole room state, with its presence and connections for a sleep. Throws
   * RoomStopError when it's over the limit.
   */
  base(sleep = false): Uint8Array {
    this.prunePrivate();
    this.bots.sync();
    const h: BaseHeader = {
      version: this.def.version ?? 1,
      tick: this.tick,
      savedAt: this.ctx.wall(),
      nextId: this.entities.nextId,
    };
    const out = encodeBase(
      this.schema,
      h,
      this.shared,
      this.privates.values(),
      this.seen,
      this.entities.recs(),
      this.def.stepper?.save?.(this.entities),
      this.bans(),
      this.voiceMutes(),
      this.bots.records(),
      this.bots.next,
      this.alarmAt,
      sleep ? this.sleeping() : undefined,
      this.bots.level,
    );
    if (out.length > MAX_ROOM_STATE) {
      throw new RoomStopError(`room state is ${(out.length / MB).toFixed(1)} MB; the limit is ${MAX_ROOM_STATE / MB} MB`);
    }
    return out;
  }

  /** Who is in the room as it goes to sleep: people's presence, and every connection. */
  private sleeping(): Slept {
    const presence: Slept["presence"] = [];
    for (const e of this.presence) if (!isBot(e.player)) presence.push({ player: e.player, name: e.name, status: e.status });
    const connections = [...this.conns.values()].map((c) => {
      let data: Record<string, any> = {};
      try {
        const json = JSON.stringify(c.data);
        if (encoder.encode(json).length <= MAX_SLEPT_DATA) data = JSON.parse(json) as Record<string, any>;
        else this.logError(c, `connection data is over ${MAX_SLEPT_DATA} bytes of JSON; it wakes as {}`, undefined);
      } catch (e) {
        this.logError(c, "connection data doesn't serialize as JSON; it wakes as {}", e);
      }
      return { player: c.player, id: c.id, meta: c.meta, protocol: c.protocol, data };
    });
    return { presence, connections };
  }

  /**
   * Sends a full base, which replaces the base and log the parent holds. Changes not yet flushed
   * are in it and in the next batch too, which replays to the same state.
   */
  emitBase(): void {
    let base: Uint8Array;
    try {
      base = this.base();
    } catch (e) {
      this.fail(e);
      return;
    }
    this.lastBaseAt = this.ctx.now();
    this.storedSinceBase = false;
    this.savedAt = this.ctx.wall();
    this.ctx.out({ type: "store-base", room: this.address, base });
  }

  /**
   * Opens a connection. `client` is what the parent knows of its `hello`; without it the client
   * speaks protocol 2.
   */
  open(id: number, player: string, meta: unknown, client?: ClientHello): void {
    const ban = this.banned.get(player);
    if (ban && (ban.expiresAt === null || ban.expiresAt > this.ctx.wall())) {
      this.ctx.out({ type: "kick", room: this.address, connection: id, code: CloseCode.RoomBanned, reason: ban.reason });
      return;
    }
    const protocol = client?.protocol ?? 0;
    if (protocol < MIN_PROTOCOL_VERSION) {
      const reason = `the client speaks protocol ${protocol}; this room needs ${MIN_PROTOCOL_VERSION}, so update @irtio/client`;
      this.ctx.out({ type: "kick", room: this.address, connection: id, code: CloseCode.VersionUnsupported, reason });
      return;
    }
    // A player whose saved connection didn't come back, joining afresh, leaves with it first.
    this.leaveSaved(player);
    this.privateRec(player);
    this.lastActive = this.ctx.now();
    const conn = new Conn(id, player, meta, protocol);
    conn.viewTick = conn.reckonTick = this.tick;
    // Only a client that got an update in this run holds state the room sent; after a room
    // host restart the parent replays opens with their original hello, and those get everything.
    if (client!.resume === this.address.generation && this.runPlayers.has(player)) {
      conn.resumeBy = this.ctx.now() + RESUME_WAIT;
      this.deadline(conn.resumeBy);
    }
    this.conns.set(id, conn);
    this.seen.set(player, this.ctx.wall());
    // The router admits people by their own count, so a person who finds people and bots
    // filling the room, or at its fill level, takes the seat of the bot added last.
    this.reserved.delete(player);
    if (!this.presence.get(player)) while (this.bots.size > 0 && this.botSeats() >= this.bots.limit()) this.bots.remove(this.bots.last()!);
    conn.undoPresence = this.presence.join(player, meta);
    const joined = this.contain(ON_JOIN, this.def.onJoin, (e) => {
      this.logError(conn, "onJoin threw; the connection is closed with 4006", e);
      if (this.conns.get(id) !== conn) return;
      this.conns.delete(id);
      if (conn.reset) {
        conn.undoPresence();
        this.deadline(this.ctx.now());
      } else this.leftPresence(player);
      this.ctx.out({ type: "kick", room: this.address, connection: id, code: CloseCode.Kicked, reason: "" });
    }, conn, this.context);
    if (!this.running) return;
    if (joined) void joined.then(() => this.sendJoin(conn));
    else this.sendJoin(conn);
  }

  /**
   * Sends a joining connection its full update as soon as onJoin has run, rather than at the
   * next tick, which at a low tick rate is most of a second away. Every other connection gets
   * the changes made since the last flush in the same one, so all of them stay on one ordered
   * stream, and the update carries the tick that last ran.
   */
  private sendJoin(conn: Conn): void {
    if (this.stopped || this.conns.get(conn.id) !== conn || !conn.reset || conn.resumeBy !== undefined) return;
    const start = this.ctx.now();
    const fresh = [...this.conns.values()].filter((c) => c.reset && c.resumeBy === undefined);
    try {
      // A resume needs what the client holds, which the join-only shortcut doesn't look at.
      const joinOnly = this.def.interest !== undefined && this.onlyJoined(fresh) && !fresh.some((c) => c.resumeFrom);
      // A room without ticks applied every write as it came, so this is an ordinary flush, and the one it asked for.
      if (!this.ticks && !joinOnly) this.flushPending = false;
      this.flush(this.ticks, joinOnly);
    } catch (e) {
      this.fail(e);
      return;
    }
    this.profile.add(FLUSH, start, this.ctx.now());
  }

  /** A connection closed with `code`: 1000 when the client left, as the router passes it on. */
  close(id: number, code: number): void {
    const conn = this.conns.get(id);
    if (conn && code === CloseCode.Superseded && this.ctx.now() < conn.restoredUntil) this.unrestore(conn);
    else this.closed(id, false, code === LEFT);
  }

  /**
   * A reopened connection whose player's newer connection, held through another router, is
   * reopening too: it goes back to what the room saved, with its `data`, for that one to
   * restore, without onLeave. Not restored by the end of the wake's grace, it gets onLeave
   * then, as any saved connection does.
   */
  private unrestore(conn: Conn): void {
    this.applyWritesOf(conn);
    this.conns.delete(conn.id);
    this.saved ??= new Map();
    this.saved.set(conn.player, { player: conn.player, id: conn.id, meta: conn.meta, protocol: conn.protocol, data: conn.data });
    // Before `woken`, the wake sets the grace itself.
    if (!this.sleptWake && this.savedUntil === Infinity) {
      this.savedUntil = this.ctx.now() + PRESENCE_GRACE;
      this.deadline(this.savedUntil);
    }
    if (!conn.presenceUndone) this.leftPresence(conn.player);
  }

  /**
   * `hibernating` marks the player not connected before onLeave rather than at the next housekeeping,
   * as no tick comes and no reconnect takes over.
   */
  private closed(id: number, hibernating: boolean, left = false): void {
    const conn = this.conns.get(id);
    if (!conn) return;
    this.applyWritesOf(conn);
    this.conns.delete(id);
    this.lastActive = this.ctx.now();
    this.seen.set(conn.player, this.ctx.wall());
    // A player who left ends their presence at the next housekeeping; one who dropped gets the grace.
    if (!conn.presenceUndone) this.leftPresence(conn.player, left ? 0 : PRESENCE_GRACE);
    if (hibernating) this.presence.disconnect(conn.player);
    this.contain(ON_LEAVE, this.def.onLeave, (e) => this.logError(conn, "onLeave threw", e), conn, { ...this.context, left });
  }

  /** The seats people and bots hold, with those a handoff reserves for people yet to join. */
  private botSeats(): number {
    return this.presence.seats + (this.ctx.now() < this.reservedUntil ? this.reserved.size : 0);
  }

  private leftPresence(player: string, grace = PRESENCE_GRACE): void {
    for (const c of this.conns.values()) if (c.player === player) return;
    this.presence.left(player, this.ctx.now() + grace);
    // Marks the player not connected, after any reconnect that's in the same read.
    this.deadline(this.ctx.now());
  }

  /**
   * Closes every connection on the room's side, running onLeave, then onPlayerLeave for every
   * person in presence, before it hibernates. Bots stay, since they're back after the wake, and
   * owners keep what they own: onOwnerLeave waits for the wake's presence grace.
   */
  closeAll(): void {
    this.leaveSaved();
    for (const id of [...this.conns.keys()]) this.closed(id, true);
    for (const player of new Set([...this.presence.takeEnded(), ...this.presence.players().filter((p) => !isBot(p))])) this.playerLeft(player);
  }

  /**
   * Runs onLeave for each saved connection that didn't come back after a wake, or for `player`'s
   * alone when it's given.
   */
  private leaveSaved(player?: string): void {
    const saved = this.saved;
    if (!saved) return;
    let leaving = [...saved.values()];
    if (player === undefined) saved.clear();
    else {
      leaving = leaving.filter((c) => c.player === player);
      saved.delete(player);
    }
    if (saved.size === 0) {
      this.saved = undefined;
      this.savedUntil = Infinity;
    }
    for (const c of leaving) {
      const conn = new Conn(c.id, c.player, c.meta, c.protocol);
      conn.data = c.data;
      this.seen.set(c.player, this.ctx.wall());
      this.contain(ON_LEAVE, this.def.onLeave, (e) => this.logError(conn, "onLeave threw", e), conn, { ...this.context, left: false });
    }
  }

  private playerLeft(player: string): void {
    // A player back after its presence ended gets a full update, so a long-lived room's set
    // holds only who's in it.
    this.runPlayers.delete(player);
    this.contain(ON_PLAYER_LEAVE, this.def.onPlayerLeave, (e) => this.logError(undefined, `onPlayerLeave threw for ${player}`, e), player, this.context);
  }

  /**
   * A player's presence ended: each kind's onOwnerLeave applies to what they still own, after
   * onPlayerLeave has run up to its first await.
   */
  private ownerLeft(player: string): void {
    if (this.stopped) return;
    for (const rec of [...this.entities.owned(player)]) {
      if (rec.kind.onOwnerLeave === "delete") this.entities.delete(rec.object as RoomEntity);
      else this.entities.setOwner(rec.object as RoomEntity, undefined);
    }
  }

  receive(id: number, payload: Uint8Array): void {
    const conn = this.conns.get(id);
    if (!conn) return;
    let m: ClientMessage;
    try {
      m = decodeClient(payload, this.schema.input);
    } catch {
      this.kick(conn);
      return;
    }
    if (m.type !== "ping") this.lastActive = this.ctx.now();
    // A datagram can overtake the reliable `resume`, so only a reliable message ends the wait:
    // clients send pings, unreliable messages and inputs as datagrams.
    if (conn.resumeBy !== undefined && m.type !== "ping" && m.type !== "unreliable" && m.type !== "input" && m.type !== "typedInput") {
      conn.resumeBy = undefined;
      // 0 and 1 are the shared and private state, which a resume always sends.
      if (m.type === "resume") conn.resumeFrom = { update: Math.min(m.update, this.update), held: new Set(m.ids.filter((id) => id >= FIRST_ENTITY_ID)) };
      if (this.running) this.sendJoin(conn);
      if (m.type === "resume") return;
    }
    switch (m.type) {
      case "message":
      case "unreliable": {
        if (m.to) {
          this.closeConn(conn, CloseCode.Kicked, "only native rooms take messages to listed players");
          break;
        }
        let message: Message = m.payload;
        if (m.flags & FLAG_JSON) {
          try {
            message = JSON.parse(decoder.decode(m.payload));
          } catch {
            this.kick(conn);
            return;
          }
        }
        const entry =
          this.trace &&
          this.traced({
            kind: m.type,
            name: messageName(message),
            connection: id,
            player: conn.player,
            tick: this.tick,
            size: m.payload.length,
            result: "ok",
          });
        this.applyWritesOf(conn);
        this.contain(
          ON_MESSAGE,
          this.def.onMessage,
          (e) => {
            if (entry) {
              entry.result = undefined;
              entry.error = e instanceof Error ? e.message : String(e);
            }
            this.logError(conn, "onMessage threw; the message was dropped", e);
          },
          message,
          { ...this.context, connection: conn, unreliable: m.type === "unreliable", viewTick: this.clampView(m.view) },
        );
        break;
      }
      case "input":
        this.queueInputs(conn, m.inputs, (i) => JSON.parse(decoder.decode(i.payload)));
        break;
      case "typedInput": {
        const fields = this.schema.input!.fields;
        this.queueInputs(conn, m.inputs, (i) => Object.fromEntries(fields.map((f, j) => [f.name, i.values[j]])));
        break;
      }
      case "write":
        if (m.seq !== undefined) conn.writeSeq = m.seq;
        this.queueWrites(conn, m.writes);
        // Without ticks, nothing would apply them later, and nobody's traffic decides when anyone else's land.
        if (!this.ticks) this.applyWritesOf(conn);
        break;
      case "call":
        this.call(conn, m.id, m.name, m.flags, this.clampView(m.view), m.payload);
        break;
      case "ping":
        if (m.rtt !== undefined && Number.isFinite(m.rtt) && m.rtt > 0) conn.rtt = m.rtt;
        this.rawOut({
          type: "send",
          room: this.address,
          connection: id,
          flags: FLAG_UNRELIABLE,
          payload: encodeServer({ type: "pong", clientTime: m.clientTime, tick: this.tick, serverTime: this.ctx.wall() }),
        });
        break;
      case "hello":
        this.kick(conn);
        break;
      case "resume":
        // Only a connection's first message can resume; a later one is a client out of step.
        break;
    }
  }

  /**
   * Holds each input for the tick it names. Late ones and ones too far ahead are dropped but
   * acknowledged, so the client stops replaying them.
   */
  private queueInputs<T extends Input | TypedInput>(conn: Conn, inputs: readonly T[], decode: (input: T) => unknown): void {
    const stepper = this.def.stepper;
    if (!stepper) return;
    for (const i of inputs) {
      // A repeat of one already queued, applied or dropped. An older one whose tick is still to
      // run and has none queued was overtaken on the way, as datagrams can be when latency falls,
      // and is still in time.
      if (i.seq <= conn.lastQueued && (i.tick <= this.tick || conn.inputs.has(i.tick))) continue;
      conn.lastQueued = Math.max(conn.lastQueued, i.seq);
      if (i.tick <= this.tick || i.tick > this.tick + INPUT_WINDOW) {
        this.acknowledge(conn, i.seq);
        continue;
      }
      let input: unknown;
      try {
        const raw = decode(i);
        input = stepper.parseInput ? stepper.parseInput(raw) : raw;
      } catch {
        this.acknowledge(conn, i.seq);
        continue;
      }
      const held = conn.inputs.get(i.tick);
      if (held) this.acknowledge(conn, held.seq);
      conn.inputs.set(i.tick, { seq: i.seq, view: i.view, reckon: i.reckon, input });
    }
  }

  private clampView(view: number | undefined): number {
    if (view === undefined || !this.ticks) return this.tick;
    return Math.min(this.tick, Math.max(this.tick - Math.ceil((MAX_REWIND_MS / 1000) * this.tickRate), view));
  }

  private call(conn: Conn, id: number, name: string, flags: number, viewTick: number, payload: Uint8Array): void {
    const entry = this.trace && this.traced({ kind: "call", name, connection: conn.id, player: conn.player, tick: this.tick, size: payload.length });
    this.began();
    const answer = (m: ServerMessage) => {
      this.ended();
      if (entry) {
        if (m.type === "reply") entry.result = `${m.payload.length} bytes`;
        else if (m.type === "error") entry.error = m.message;
      }
      if (this.conns.get(conn.id) === conn) this.ctx.out({ type: "send", room: this.address, connection: conn.id, flags: 0, payload: encodeServer(m) });
    };
    const fail = (message: string) => answer({ type: "error", id, message });
    const handler = Object.hasOwn(this.def.calls ?? {}, name) ? this.def.calls![name] : undefined;
    if (!handler) return fail(`the room has no call ${JSON.stringify(name)}`);
    let args: unknown = payload;
    if (flags & FLAG_JSON) {
      try {
        args = JSON.parse(decoder.decode(payload));
      } catch {
        this.ended();
        this.kick(conn);
        return;
      }
    }
    const parsers: Partial<Record<string, (raw: unknown) => unknown>> = this.schema.calls.parse;
    if (Object.hasOwn(parsers, name)) {
      try {
        args = parsers[name]!(args);
      } catch (e) {
        return fail(`the args of ${name} are invalid: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const reply = (result: unknown) => {
      const binary = result instanceof Uint8Array;
      const body = binary ? result : encoder.encode(JSON.stringify(result ?? null));
      if (body.length > MAX_MESSAGE) return fail(`the reply to ${name} is ${body.length} bytes; the limit is ${MAX_MESSAGE}`);
      const send = () => answer({ type: "reply", id, flags: binary ? 0 : FLAG_JSON, payload: body });
      // A reply means the call's writes reached the host daemon, so it waits for the flush
      // whenever anything is pending. A call that changed nothing usually replies at once.
      if (this.storeChanged()) {
        this.heldReplies.push(send);
        this.changed();
      } else send();
    };
    const threw = (e: unknown) => {
      if (!(e instanceof CallRejected)) this.logError(conn, `call ${name} threw; the client gets the error`, e);
      fail(e instanceof Error ? e.message : String(e));
    };
    if (this.stopped) return fail("the room stopped");
    this.applyWritesOf(conn);
    const start = this.ctx.now();
    try {
      const r = handler(args, { ...this.context, connection: conn, viewTick });
      if (r && typeof (r as Promise<unknown>).then === "function") (r as Promise<unknown>).then(reply, threw);
      else reply(r);
    } catch (e) {
      threw(e);
    }
    this.profile.add(CALL, start, this.ctx.now());
  }

  /**
   * Checks owner writes and holds them for the next tick. The owner's copy now holds what it
   * sent, so a write that fails a check, or that the room changes, draws a correction.
   */
  private queueWrites(conn: Conn, writes: readonly Write[]): void {
    for (const w of writes) {
      const rec = w.id === PRIVATE_ID ? this.privates.get(conn.player) : w.id >= FIRST_ENTITY_ID ? (this.entities.rec(w.id) ?? this.presence.rec(w.id)) : undefined;
      if (!rec || rec.owner !== conn.player) continue;
      let changes: FieldChange[];
      try {
        changes = decodeChanges(w.changes, rec.kind);
      } catch {
        this.kick(conn);
        return;
      }
      rec.ownerCopy ??= copyValues(rec.kind, rec.values);
      const next = new Map<number, unknown>();
      let ok = true;
      for (const c of changes) {
        const f = rec.kind.fields[c.field]!;
        if (!f.writable || "patches" in c) {
          ok = false;
          continue;
        }
        rec.ownerCopy[c.field] = c.value;
        try {
          next.set(c.field, rec.kind === this.schema.presence ? presenceStatus(c.value, "presence status") : coerce(f.type, c.value, `${rec.kind.name}.${f.name}`, f.max));
        } catch {
          ok = false;
        }
      }
      this.written.add(rec);
      this.changed();
      if (ok && next.size > 0) this.writes.push({ conn, rec, next });
    }
    if (!this.writes.some((w) => w.conn === conn)) conn.wroteSeq = conn.writeSeq;
  }

  /**
   * Applies one connection's queued writes ahead of the tick, so its call, message or onLeave
   * sees what it wrote first.
   */
  private applyWritesOf(conn: Conn): void {
    if (this.stopped || !this.writes.some((w) => w.conn === conn)) return;
    const start = this.ctx.now();
    const mine = this.writes.filter((w) => w.conn === conn);
    this.writes = this.writes.filter((w) => w.conn !== conn);
    this.applyWrites(mine);
    this.profile.add(WRITES, start, this.ctx.now());
  }

  /** Applies every queued owner write. A room going to sleep has no next tick to apply them in. */
  applyQueuedWrites(): void {
    const writes = this.writes;
    this.writes = [];
    this.applyWrites(writes);
  }

  private applyWrites(writes: typeof this.writes): void {
    // A connection's queued writes all apply together, so every write message it sent is done.
    for (const { conn } of writes) conn.wroteSeq = conn.writeSeq;
    for (const { conn, rec, next } of writes) {
      if (rec.deleted || rec.owner !== conn.player) continue;
      let apply: Record<string, unknown> | undefined = {};
      for (const [i, v] of next) apply[rec.kind.fields[i]!.name] = v;
      const name = rec.kind.name;
      // The room bounds a status with presence.set, so no write handler sees one.
      const handler = rec.kind !== this.schema.presence && this.def.writes && Object.hasOwn(this.def.writes, name) ? this.def.writes[name] : undefined;
      if (handler) {
        try {
          apply = handler(apply, { ...this.context, connection: conn, entity: rec.object });
          if (apply && typeof (apply as { then?: unknown }).then === "function") throw new Error(`the ${name} write handler returned a promise; it must be synchronous`);
        } catch (e) {
          this.logError(conn, `the ${name} write handler threw; the write was rejected`, e);
          continue;
        }
      }
      if (apply === undefined) continue;
      try {
        const fields = Object.entries(apply).map(([name, v]) => {
          const i = rec.kind.fieldIndex.get(name);
          if (i === undefined) throw new TypeError(`${rec.kind.name} has no field ${JSON.stringify(name)}`);
          return [i, coerce(rec.kind.fields[i]!.type, v, `${rec.kind.name}.${name}`, rec.kind.fields[i]!.max)] as const;
        });
        for (const [i, v] of fields) rec.set(i, v);
      } catch (e) {
        this.logError(conn, `the ${name} write handler returned values that don't fit the entity; the write was rejected`, e);
      }
    }
  }

  private acknowledge(conn: Conn, seq: number): void {
    if (seq <= conn.acked) return;
    // An ack tells the client every input up to it is done with, so one dropped while earlier
    // inputs are still queued, as when a stalled room falls a window behind, waits for them; the
    // client would otherwise stop predicting inputs the room is yet to apply.
    for (const held of conn.inputs.values()) {
      if (held.seq < seq) {
        conn.ackAfter = Math.max(conn.ackAfter, seq);
        return;
      }
    }
    conn.acked = seq;
    conn.ackDirty = true;
  }

  /** Whether the room ticks: it declared a tick rate. */
  get ticks(): boolean {
    return this.tickRate > 0;
  }

  /**
   * Something will go in the next flush. A room with ticks sends it at the next tick; one
   * without asks the room host to flush at the end of the current task, so everything room code
   * does before it yields goes out as one update.
   */
  private changed(): void {
    if (this.ticks || this.flushPending || !this.running) return;
    this.flushPending = true;
    this.ctx.flushSoon();
  }

  private roomOp(op: LogOp): void {
    this.roomOps.push(op);
    this.changed();
  }

  /** Asks for housekeeping by `at`, by the monotonic clock, when that's sooner than what's due already. */
  private deadline(at: number): void {
    if (at >= this.wakeAt) return;
    this.wakeAt = at;
    if (this.running) this.ctx.wake(at);
  }

  /** A wall-clock time on the monotonic clock. */
  private monotonic(wall: number): number {
    return this.ctx.now() + (wall - this.ctx.wall());
  }

  /** When housekeeping is next due, by the monotonic clock; Infinity when nothing is. */
  private nextWake(): number {
    const now = this.ctx.now();
    let at = this.storedSinceBase ? this.lastBaseAt + BASE_INTERVAL : Infinity;
    const soon = (t: number | undefined) => {
      if (t !== undefined && t < at) at = t;
    };
    for (const conn of this.conns.values()) {
      soon(conn.resumeBy);
      if (conn.peersWanted) soon(conn.peersAt + PEERS_INTERVAL);
    }
    soon(this.presence.nextExpiry(now));
    soon(this.ownersBack?.at);
    if (this.savedUntil < Infinity) soon(this.savedUntil);
    for (const m of this.muted.values()) if (m.expiresAt !== null) soon(this.monotonic(m.expiresAt));
    if (this.alarmAt !== undefined && !this.alarmRunning) soon(this.alarmWake ? now : this.monotonic(this.alarmRetry?.at ?? this.alarmAt));
    if (this.bots.filling) {
      if (this.bots.due()) soon(now);
      else if (this.bots.fillFrom > now) soon(this.bots.fillFrom);
      if (this.reserved.size > 0 && this.reservedUntil > now) soon(this.reservedUntil);
    }
    // A sleep already due but held back is asked again by what held it: a call answered, onAlarm done, a grace over.
    const after = this.def.sleep?.after;
    if (after !== undefined && this.lastActive + after > now) soon(this.lastActive + after);
    return at;
  }

  /**
   * Runs what's due by the clock rather than the tick: resumes given up on, presence grace and
   * the onPlayerLeave it ends in, owners not back after a wake, mute expiry, bot fill, the alarm,
   * voice peers held back, bases and sleep. In a room with ticks, what it changes goes out with
   * the next tick; in one without, with the flush it asks for.
   */
  housekeep(): void {
    if (this.stopped) return;
    const start = this.ctx.now();
    this.wakeAt = Infinity;
    for (const conn of [...this.conns.values()]) {
      if (conn.resumeBy === undefined || conn.resumeBy > start) continue;
      conn.resumeBy = undefined;
      this.sendJoin(conn);
    }
    if (this.muted.size > 0) {
      this.pruneMutes();
      this.tellMutes();
    }
    // onLeave before onPlayerLeave, as for any connection; both graces end together.
    if (start >= this.savedUntil) this.leaveSaved();
    if (this.stopped) return;
    this.presence.expire(start);
    for (const player of this.presence.takeEnded()) {
      this.playerLeft(player);
      this.ownerLeft(player);
      this.presence.end(player);
    }
    const back = this.ownersBack;
    if (back && start >= back.at) {
      this.ownersBack = undefined;
      for (const player of back.owners) if (!this.presence.get(player)) this.ownerLeft(player);
    }
    if (this.stopped) return;
    this.bots.top();
    if (this.stopped) return;
    this.checkAlarm();
    if (this.stopped) return;
    if (this.def.voice && !this.ticks) this.sendPeers();
    if (this.storedSinceBase && start - this.lastBaseAt >= BASE_INTERVAL) this.emitBase();
    if (this.stopped) return;
    if (!this.ticks && !this.flushPending) this.afterFlush();
    this.wakeAt = Math.min(this.wakeAt, this.nextWake());
    this.profile.add(TIMERS, start, this.ctx.now());
  }

  /** Runs the flush a room without ticks asked for. */
  flushNow(): void {
    if (!this.flushPending || this.stopped) return;
    const start = this.ctx.now();
    this.bots.sync();
    this.flushPending = false;
    try {
      // Interest functions are room code too.
      this.flush();
    } catch (e) {
      this.fail(e);
      return;
    }
    this.profile.add(FLUSH, start, this.ctx.now());
    this.afterFlush();
  }

  /** What waits for a flush to be out: a hibernation after an alarm wake, and sleep. */
  private afterFlush(): void {
    this.hibernateAfterAlarm();
    this.checkSleep();
  }

  /** Runs one tick: owner writes, bots, the stepper with each connection's input for this tick, onTick, then the state update. */
  step(): void {
    if (this.stopped) return;
    const start = this.ctx.now();
    this.tick++;
    const dt = 1 / this.tickRate;
    if (this.writes.length > 0) {
      this.applyQueuedWrites();
      this.profile.add(WRITES, start, this.ctx.now());
    }
    const stepper = this.def.stepper;
    const inputs = stepper ? new Map<string, unknown>() : undefined;
    if (this.bots.size > 0) {
      const botsStart = this.ctx.now();
      this.bots.tick(dt, inputs);
      this.profile.add(BOTS, botsStart, this.ctx.now());
      if (this.stopped) return;
    }
    if (stepper && inputs) {
      const stepStart = this.ctx.now();
      for (const conn of this.conns.values()) {
        const next = conn.inputs.get(this.tick);
        conn.input = next?.input;
        if (!next) continue;
        conn.inputs.delete(this.tick);
        inputs.set(conn.player, next.input);
        conn.viewTick = this.clampView(next.view);
        conn.reckonTick = this.tick - (conn.protocol >= RECKON_BEHIND_PROTOCOL ? 2 : 1) + next.reckon;
        this.acknowledge(conn, next.seq);
        if (conn.ackAfter > conn.acked) this.acknowledge(conn, conn.ackAfter);
      }
      this.entities.emitted = this.emitted;
      try {
        stepper.step(this.entities, inputs, dt, this.tick);
      } catch (e) {
        this.fail(e);
        return;
      } finally {
        this.entities.emitted = undefined;
      }
      this.profile.add(STEPPER, stepStart, this.ctx.now());
    }
    if (this.def.onTick) {
      const tickStart = this.ctx.now();
      if (!this.run(this.def.onTick, { ...this.context, dt })) return;
      this.profile.add(ON_TICK, tickStart, this.ctx.now());
    }
    if (stepper) for (const conn of this.conns.values()) conn.input = undefined;
    this.bots.sync();
    const flushStart = this.ctx.now();
    try {
      // Interest functions are room code too.
      this.flush();
    } catch (e) {
      this.fail(e);
      return;
    }
    this.history?.record(this.tick);
    this.afterFlush();
    const end = this.ctx.now();
    this.profile.add(FLUSH, flushStart, end);
    this.profile.add(TICK, start, end);
  }

  /** The room as the inspector in `irt dev` shows it: connections, shared and private state, and entities with owners. */
  inspect(): RoomInspection {
    return {
      tick: this.tick,
      tickRate: this.tickRate,
      connections: [...this.conns.values()].map((c) => ({ id: c.id, player: c.player, meta: c.meta })),
      state: plain(this.shared),
      private: Object.fromEntries([...this.privates].map(([player, rec]) => [player, plain(rec)])),
      entities: [...this.entities.recs()].map((r) => ({ id: r.id, kind: r.kind.name, owner: r.owner ?? null, hidden: r.kind.hidden, values: plain(r) })),
      trace: this.trace ?? [],
    };
  }

  /** Whether the next flush's store-append will carry anything: the sets it turns into store ops. */
  private storeChanged(): boolean {
    const stored = (rec: Rec) => rec.kind !== this.schema.presence;
    if (this.ownerMoved.size > 0 || this.roomOps.length > 0) return true;
    if (this.deletedRecs.some(stored)) return true;
    for (const rec of this.created) if (stored(rec)) return true;
    for (const rec of this.dirtyRecs) if (stored(rec)) return true;
    return false;
  }

  /**
   * Whether nothing changed since the last tick but the joins themselves: presence, and the
   * joining players' private state. Then only the joining connections need an update.
   */
  private onlyJoined(fresh: readonly Conn[]): boolean {
    if (this.deletedRecs.length > 0 || this.ownerMoved.size > 0) return false;
    for (const rec of this.created) if (rec.kind !== this.schema.presence) return false;
    const players = new Set(fresh.map((c) => c.player));
    for (const rec of this.dirtyRecs) {
      if (rec.kind !== this.schema.presence && !(rec.privateTo !== undefined && players.has(rec.privateTo))) return false;
    }
    return true;
  }

  private clearChanges(betweenTicks = false): void {
    for (const rec of this.created) rec.changes.clear();
    for (const rec of this.dirtyRecs) rec.changes.clear();
    this.created.clear();
    this.dirtyRecs.clear();
    this.deletedRecs = [];
    if (!betweenTicks) this.written.clear();
    this.ownerMoved.clear();
  }

  /**
   * Sends a state update of what changed since the last flush, under the next update number, and
   * appends the changes to the store. `betweenTicks` is a flush for a join in a room with ticks:
   * owner writes received since the tick aren't applied until the next one, so their entities
   * are left for that tick's corrections. `joinOnly`, with interest, says nothing changed but
   * joins, as onlyJoined checks, so a join doesn't work out every connection's view: the others
   * keep theirs until the next flush.
   */
  flush(betweenTicks = false, joinOnly = false): void {
    this.interestMs = 0;
    this.flushOps(betweenTicks, joinOnly);
    if (!this.def.interest) return;
    // Interest runs in pieces through the flush; added as one span at its end, it still falls
    // inside the flush, which is all the profiler needs to keep it out of the flush's own time.
    const end = this.ctx.now();
    this.profile.add(INTEREST, end - this.interestMs, end);
  }

  private flushOps(betweenTicks: boolean, joinOnly: boolean): void {
    this.update++;
    for (const rec of this.created) rec.changedAt = this.update;
    for (const rec of this.dirtyRecs) rec.changedAt = this.update;
    for (const rec of this.ownerMoved) rec.changedAt = this.update;
    // An entity of a kind with owner-only fields goes to its owner with them and to everyone
    // else without: the defaults in an enter, and left out of a change.
    const enters = new Map<Rec, Uint8Array>();
    const enterOf = (rec: Rec) => {
      let op = enters.get(rec);
      if (!op) enters.set(rec, (op = encodeEnter(this.schema, rec.kind, rec.id, rec.values, rec.owner)));
      return op;
    };
    const publicEnters = new Map<Rec, Uint8Array>();
    const publicEnterOf = (rec: Rec) => {
      if (!rec.kind.ownerOnly) return enterOf(rec);
      let op = publicEnters.get(rec);
      if (!op) publicEnters.set(rec, (op = encodeEnter(this.schema, rec.kind, rec.id, valuesFor(rec, undefined), rec.owner)));
      return op;
    };
    const enterFor = (conn: Conn, rec: Rec) => (rec.owner === conn.player ? enterOf(rec) : publicEnterOf(rec));
    const changes = new Map<Rec, Uint8Array>();
    const publicChanges = new Map<Rec, Uint8Array | undefined>();
    const changeFor = (conn: Conn, rec: Rec) => (!rec.kind.ownerOnly || rec.owner === conn.player ? changes.get(rec) : publicChanges.get(rec));
    // Sent per connection rather than broadcast, since its owner's bytes differ from everyone else's.
    const perConn = (rec: Rec) => rec.kind.ownerOnly && rec.owner !== undefined;
    /** What a new owner gets after the owner op: the owner-only fields it hasn't been sent. */
    const ownerOnlyOf = (rec: Rec) =>
      encodeChange(rec.kind, rec.id, rec.kind.fields.flatMap((f, i) => (f.ownerOnly ? [{ field: i, value: rec.values[i] }] : [])));
    const store: LogOp[] = [];
    // Presence is who's connected now, so it isn't room state.
    for (const rec of this.deletedRecs) if (rec.kind !== this.schema.presence) store.push({ op: encodeLeave(rec.id) });
    for (const rec of this.created) if (rec.kind !== this.schema.presence) store.push({ op: enterOf(rec) });
    for (const rec of this.dirtyRecs) {
      if (this.created.has(rec)) continue;
      const all = rec.fieldChanges();
      const op = encodeChange(rec.kind, rec.id, all);
      changes.set(rec, op);
      if (rec.kind.ownerOnly) {
        const shown = all.filter((c) => !rec.kind.fields[c.field]!.ownerOnly);
        publicChanges.set(rec, shown.length > 0 ? encodeChange(rec.kind, rec.id, shown) : undefined);
      }
      if (rec.kind !== this.schema.presence) store.push(rec.privateTo === undefined ? { op } : { player: rec.privateTo, op });
    }
    const owners = new Map<Rec, Uint8Array>();
    for (const rec of this.ownerMoved) {
      const op = encodeOwner(rec.id, rec.owner ?? "");
      owners.set(rec, op);
      store.push({ op });
    }
    store.push(...this.roomOps);
    this.roomOps = [];
    // Before the tick's state updates and acks, on the same socket, so whatever a client sees of
    // the tick the host daemon already holds when a room host dies mid-tick.
    if (store.length > 0) {
      this.savedAt = this.ctx.wall();
      this.ctx.out({ type: "store-append", room: this.address, batch: encodeBatch(this.savedAt, this.tick, this.entities.nextId, store) });
      if (!this.storedSinceBase) {
        this.storedSinceBase = true;
        this.deadline(this.lastBaseAt + BASE_INTERVAL);
      }
    }
    const corrections = this.corrections(betweenTicks);
    // Ahead of the update, so a client knows which of its writes the corrections in it saw, and
    // keeps what it wrote since.
    for (const conn of this.conns.values()) {
      if (conn.protocol < WRITE_SEQ_PROTOCOL || conn.wroteSeq === conn.wroteSent || conn.resumeBy !== undefined) continue;
      conn.wroteSent = conn.wroteSeq;
      this.ctx.out({ type: "send", room: this.address, connection: conn.id, flags: 0, payload: encodeServer({ type: "wrote", seq: conn.wroteSeq }) });
    }
    // Events go with corrections, to every connection of their player and no one else.
    for (const [player, ops] of this.events) {
      const list = corrections.get(player);
      if (list) list.push(...ops);
      else corrections.set(player, ops);
    }
    this.events.clear();

    const privateChange = (conn: Conn) => {
      const rec = this.privates.get(conn.player);
      return rec ? changes.get(rec) : undefined;
    };
    // A connection waiting for its client's resume gets nothing until it arrives.
    const conns = [...this.conns.values()].filter((c) => c.resumeBy === undefined);
    const fresh = conns.filter((c) => c.reset);
    /** A joining connection's first update: everything, or after a resume what the client doesn't hold or that changed. */
    const firstUpdate = (conn: Conn, visible: Iterable<Rec>): Uint8Array[] => {
      const ops = [enterOf(this.shared), enterOf(this.privates.get(conn.player)!)];
      const from = conn.resumeFrom;
      if (!from) {
        for (const rec of visible) ops.push(enterFor(conn, rec));
        return ops;
      }
      const seen = new Set<number>();
      for (const rec of visible) {
        seen.add(rec.id);
        const mine = rec.owner === conn.player;
        if (!from.held.has(rec.id) || rec.changedAt > from.update || mine) ops.push(enterFor(conn, rec));
      }
      for (const id of from.held) if (!seen.has(id)) ops.push(encodeLeave(id));
      return ops;
    };
    const sendFirst = (conn: Conn, ops: Uint8Array[]) => {
      const parts = packParts(this.update, this.tick, this.address.generation, true, ops);
      if (conn.resumeFrom) parts[0]![0] = (parts[0]![0]! & ~PART_RESET) | PART_RESUME;
      conn.resumeFrom = undefined;
      this.sendParts(conn, parts);
      this.runPlayers.add(conn.player);
    };

    // With seesPresence, each connection's presence is its own, kept in conn.visible. Without it,
    // presence goes to every connection in the broadcast.
    const filtered = this.def.seesPresence !== undefined;
    const broadcast = (common: Uint8Array[]) => {
      // A client opened but not yet sent its first update ignores it.
      for (const part of packParts(this.update, this.tick, this.address.generation, false, common)) {
        this.ctx.out({ type: "broadcast", room: this.address, except: 0, flags: 0, payload: encodeServer({ type: "state", part: deflated(part) }) });
      }
    };
    const sendOwn = (conn: Conn, ops: Uint8Array[], common: Uint8Array[]) => {
      const parts = packParts(this.update, this.tick, this.address.generation, false, ops);
      // The broadcast that follows ends this connection's update for the tick.
      if (common.length > 0) parts[parts.length - 1]![0]! &= ~PART_END;
      this.sendParts(conn, parts);
    };

    if (!this.def.interest) {
      const common: Uint8Array[] = [];
      const toAll = (rec: Rec) => !rec.kind.hidden && !(filtered && rec.kind === this.schema.presence);
      const createdPerConn: Rec[] = [];
      const changedPerConn: Rec[] = [];
      for (const rec of this.deletedRecs) if (toAll(rec)) common.push(encodeLeave(rec.id));
      for (const rec of this.created) {
        if (!toAll(rec)) continue;
        if (perConn(rec)) createdPerConn.push(rec);
        else common.push(publicEnterOf(rec));
      }
      for (const rec of changes.keys()) {
        if (rec.privateTo !== undefined || !toAll(rec)) continue;
        if (perConn(rec)) changedPerConn.push(rec);
        else {
          const op = publicChanges.has(rec) ? publicChanges.get(rec) : changes.get(rec);
          if (op) common.push(op);
        }
      }
      // After the changes, so a client applies a tick's changes before it takes ownership.
      common.push(...owners.values());
      for (const conn of conns) {
        if (conn.reset) continue;
        const own: Uint8Array[] = [];
        for (const rec of createdPerConn) own.push(enterFor(conn, rec));
        for (const rec of changedPerConn) {
          const op = changeFor(conn, rec);
          if (op) own.push(op);
        }
        // A change, so it may come before the broadcast's owner op.
        for (const rec of this.ownerMoved) if (rec.kind.ownerOnly && rec.owner === conn.player && !rec.kind.hidden) own.push(ownerOnlyOf(rec));
        if (filtered) {
          const seen = new Set<Rec>();
          for (const rec of this.presence.recs()) if (this.seesPresence(conn, rec)) seen.add(rec);
          for (const rec of conn.visible) if (!seen.has(rec)) own.push(encodeLeave(rec.id));
          for (const rec of seen) {
            const op = conn.visible.has(rec) ? changes.get(rec) : enterOf(rec);
            if (op) own.push(op);
          }
          conn.visible = seen;
        }
        const op = privateChange(conn);
        if (op) own.push(op);
        own.push(...(corrections.get(conn.player) ?? []));
        if (own.length > 0) sendOwn(conn, own, common);
      }
      if (common.length > 0) broadcast(common);
      for (const conn of fresh) {
        const presence = [...this.presence.recs()].filter((rec) => this.seesPresence(conn, rec));
        const visible = [...this.entities.recs()].filter((rec) => !rec.kind.hidden).concat(presence);
        conn.visible = new Set(presence);
        sendFirst(conn, firstUpdate(conn, visible));
        conn.reset = false;
      }
    } else {
      this.updateIndex(changes);
      const presenceKind = this.schema.presence;
      // Presence has no owner-only fields, so every connection gets the same ops for it.
      const common: Uint8Array[] = [];
      if (!filtered) {
        for (const rec of this.deletedRecs) if (rec.kind === presenceKind) common.push(encodeLeave(rec.id));
        for (const rec of this.created) if (rec.kind === presenceKind) common.push(enterOf(rec));
        for (const [rec, op] of changes) if (rec.kind === presenceKind) common.push(op);
      }
      for (const conn of conns) {
        if (conn.reset) continue;
        // After a join alone, the others keep their views until the next flush.
        const visible = joinOnly ? conn.visible : this.visibleFor(conn);
        const ops: Uint8Array[] = [];
        if (!joinOnly) {
          for (const rec of conn.visible) if (!visible.has(rec)) ops.push(encodeLeave(rec.id));
          for (const rec of visible) if (!conn.visible.has(rec)) ops.push(enterFor(conn, rec));
        }
        const shared = changes.get(this.shared);
        if (shared) ops.push(shared);
        const priv = privateChange(conn);
        if (priv) ops.push(priv);
        ops.push(...(corrections.get(conn.player) ?? []));
        // Walks the smaller of the tick's changes and the connection's view: a tick often
        // changes few of the entities a connection sees, and in a big world many it doesn't.
        const kept = (rec: Rec) => visible.has(rec) && conn.visible.has(rec);
        for (const rec of changes.size < visible.size ? changes.keys() : visible) {
          if (!kept(rec)) continue;
          const op = changeFor(conn, rec);
          if (op) ops.push(op);
        }
        for (const rec of owners.size < visible.size ? owners.keys() : visible) {
          const op = kept(rec) ? owners.get(rec) : undefined;
          if (!op) continue;
          ops.push(op);
          if (rec.kind.ownerOnly && rec.owner === conn.player) ops.push(ownerOnlyOf(rec));
        }
        if (ops.length > 0) sendOwn(conn, ops, common);
        conn.visible = visible;
      }
      if (common.length > 0) broadcast(common);
      // After the broadcast, which a joining client ignores, so it gets presence once.
      for (const conn of fresh) {
        const visible = this.visibleFor(conn);
        sendFirst(conn, firstUpdate(conn, filtered ? visible : [...visible, ...this.presence.recs()]));
        conn.reset = false;
        conn.visible = visible;
      }
    }

    if (this.def.voice) this.sendPeers();
    for (const conn of this.conns.values()) {
      if (!conn.ackDirty) continue;
      conn.ackDirty = false;
      this.ctx.out({
        type: "send",
        room: this.address,
        connection: conn.id,
        flags: 0,
        payload: encodeServer({ type: "ack", tick: this.tick, seq: conn.acked }),
      });
    }
    // After the tick's store-append and state updates, so the client has applied what it waited for.
    const held = this.heldReplies;
    this.heldReplies = [];
    for (const send of held) send();
    if (this.recorder) this.recordTick(enterOf, changes, owners);
    this.resetOwnerCopies(fresh);
    this.clearChanges(betweenTicks);
  }

  /**
   * The corrections each player gets this tick: writable fields of entities it owns whose value
   * differs from its copy. A client ignores changes to those fields, so this is how it learns of
   * a rejected or clamped write and of the room's own writes.
   */
  private corrections(betweenTicks: boolean): Map<string, Uint8Array[]> {
    const out = new Map<string, Uint8Array[]>();
    const check = (rec: Rec) => {
      const copy = rec.ownerCopy;
      if (!copy || rec.owner === undefined || rec.deleted || this.created.has(rec) || this.ownerMoved.has(rec)) return;
      const fixes: FieldChange[] = [];
      rec.kind.fields.forEach((f, i) => {
        if (!f.writable || sameValue(f.type, rec.values[i], copy[i])) return;
        fixes.push({ field: i, value: rec.values[i] });
        copy[i] = copyValue(f.type, rec.values[i]);
      });
      if (fixes.length === 0) return;
      let list = out.get(rec.owner);
      if (!list) out.set(rec.owner, (list = []));
      list.push(encodeCorrect(rec.kind, rec.id, fixes));
    };
    if (!betweenTicks) for (const rec of this.written) check(rec);
    for (const rec of this.dirtyRecs) if (!this.written.has(rec)) check(rec);
    return out;
  }

  /** Records what owners' copies hold after enters: on a new owner, and on an owner's resync. */
  private resetOwnerCopies(fresh: readonly Conn[]): void {
    const reset = (rec: Rec) => {
      if (rec.owner !== undefined && !rec.deleted) rec.ownerCopy = copyValues(rec.kind, rec.values);
    };
    for (const rec of this.created) reset(rec);
    for (const rec of this.ownerMoved) reset(rec);
    for (const conn of fresh) {
      for (const rec of this.entities.owned(conn.player)) reset(rec);
      const priv = this.privates.get(conn.player);
      if (priv) reset(priv);
      const presence = this.presence.of(conn.player);
      if (presence) reset(presence);
    }
  }

  private sendPeers(): void {
    const all = () => [...this.entities.recs()].filter((r) => !r.kind.hidden).map((r) => r.object);
    this.pruneMutes();
    const muted = (player: string) => this.muted.has(player);
    const speakers = speakersOf(this.def.voice!, this.maxSpeakers, this.context, this.def.interest, this.conns.values(), muted, (c) =>
      this.def.interest ? [...(c as Conn).visible].filter((r) => r.kind !== this.schema.presence).map((r) => r.object) : all(),
    );
    const listeners = listenersOf(speakers);
    const now = this.ctx.now();
    for (const [c, list] of speakers) {
      const conn = c as Conn;
      const heard = listeners.get(conn.player) ?? [];
      conn.peersWanted = false;
      if (same(list, conn.speakers) && same(heard, conn.listeners)) continue;
      if (now - conn.peersAt < PEERS_INTERVAL) {
        // A room with ticks sends them with a later tick's flush.
        if (!this.ticks) {
          conn.peersWanted = true;
          this.deadline(conn.peersAt + PEERS_INTERVAL);
        }
        continue;
      }
      conn.speakers = list;
      conn.listeners = heard;
      conn.peersAt = now;
      this.ctx.out({
        type: "send",
        room: this.address,
        connection: conn.id,
        flags: 0,
        payload: encodeServer({ type: "peers", speakers: list, listeners: heard }),
      });
    }
  }

  private sendParts(conn: Conn, parts: Uint8Array[]): void {
    for (const part of parts) {
      this.ctx.out({ type: "send", room: this.address, connection: conn.id, flags: 0, payload: encodeServer({ type: "state", part: deflated(part) }) });
    }
  }

  private unindex(rec: Rec): void {
    const old = this.keys.get(rec);
    if (!old) return;
    for (const k of old) this.index.get(k)?.delete(rec);
    this.keys.delete(rec);
  }

  private updateIndex(changes: Map<Rec, Uint8Array>): void {
    const start = this.ctx.now();
    this.indexKeys(changes);
    this.interestMs += this.ctx.now() - start;
  }

  private indexKeys(changes: Map<Rec, Uint8Array>): void {
    const interest = this.def.interest!;
    for (const rec of this.deletedRecs) this.unindex(rec);
    const stale = this.staleKeys;
    for (const rec of changes.keys()) if (rec.id >= FIRST_ENTITY_ID && rec.kind !== this.schema.presence && !rec.kind.hidden) stale.add(rec);
    for (const rec of stale) {
      if (rec.deleted) continue;
      this.unindex(rec);
      const keys = [...interest.keysOf(rec.object, this.context)];
      this.keys.set(rec, keys);
      for (const k of keys) {
        let set = this.index.get(k);
        if (!set) this.index.set(k, (set = new Set()));
        set.add(rec);
      }
    }
    this.staleKeys = new Set();
  }

  private visibleFor(conn: Conn): Set<Rec> {
    const start = this.ctx.now();
    const visible = this.viewOf(conn);
    this.interestMs += this.ctx.now() - start;
    return visible;
  }

  private viewOf(conn: Conn): Set<Rec> {
    const interest = this.def.interest!;
    const candidates = new Set<Rec>();
    let n = 0;
    for (const key of interest.subscriptionsOf(conn, this.context)) {
      if (++n > MAX_KEYS) {
        this.overCap(conn, `subscribes to more than ${MAX_KEYS} interest keys; the rest are left out`);
        break;
      }
      const set = this.index.get(key);
      if (set) for (const rec of set) candidates.add(rec);
    }
    if (interest.sees) for (const rec of candidates) if (!interest.sees(conn, rec.object, this.context)) candidates.delete(rec);
    let visible = candidates;
    const limit = interest.limit;
    if (limit && candidates.size > limit.max) {
      const ranked = [...candidates].map((rec) => ({ rec, p: limit.priority(conn, rec.object, this.context) }));
      ranked.sort((a, b) => b.p - a.p);
      const keepUntil = Math.ceil(limit.max * 1.1);
      visible = new Set();
      ranked.forEach(({ rec }, rank) => {
        if (rank < limit.max || (rank < keepUntil && conn.visible.has(rec))) visible.add(rec);
      });
    }
    // A player always sees what it owns, whatever interest says.
    for (const rec of this.entities.owned(conn.player)) visible.add(rec);
    // Presence counts toward the cap, but entities are what's left out. Without seesPresence it
    // isn't in the view, since flushOps sends all of it to everyone.
    const presence = this.def.seesPresence ? [...this.presence.recs()].filter((rec) => this.seesPresence(conn, rec)) : [];
    const cap = MAX_VISIBLE - (this.def.seesPresence ? presence.length : this.presence.size);
    if (visible.size > cap) {
      this.overCap(conn, `sees more than ${MAX_VISIBLE} entities; the rest are left out`);
      visible = new Set([...visible].slice(0, cap));
    }
    for (const rec of presence) visible.add(rec);
    return visible;
  }

  private seesPresence(conn: Conn, rec: Rec): boolean {
    const sees = this.def.seesPresence;
    return !sees || rec.owner === conn.player || sees(conn, rec.object as unknown as PresenceEntry, this.context) === true;
  }

  private overCap(conn: Conn, what: string): void {
    if (conn.overCap) return;
    conn.overCap = true;
    console.error(JSON.stringify({ level: "error", project: this.project, room: this.id, connection: conn.id, msg: `connection ${what}` }));
  }

  /**
   * Answers a server API call: `{"type":"state"}`, `{"type":"state-meta"}`, which adds the tick,
   * tick rate and save time, `{"type":"profile"}`, the last stats window,
   * and `{"type":"fetch",...}`, a FetchCall. `irt dev` also sends `{"type":"dev-bots"}`,
   * `{"type":"dev-add-bot","behaviour":...}` and `{"type":"dev-remove-bot","player":...}` for the
   * dev panel; the router builds its own calls, so deployed rooms never get them.
   */
  async api(call: string): Promise<{ ok: boolean; result: string }> {
    this.began();
    try {
      return await this.answerApi(call);
    } finally {
      this.ended();
    }
  }

  private async answerApi(call: string): Promise<{ ok: boolean; result: string }> {
    let c: { type?: unknown; message?: unknown; player?: unknown; behaviour?: unknown };
    try {
      c = JSON.parse(call);
    } catch {
      return { ok: false, result: JSON.stringify("invalid call JSON") };
    }
    if (c.type === "state") return { ok: true, result: JSON.stringify(plain(this.shared)) };
    if (c.type === "profile") return { ok: true, result: JSON.stringify(this.lastProfile ?? { window: 0, profile: {} }) };
    if (c.type === "state-meta") {
      return { ok: true, result: JSON.stringify({ state: plain(this.shared), tick: this.tick, tickRate: this.tickRate, savedAt: new Date(this.savedAt).toISOString() }) };
    }
    if (c.type === "fetch") return { ok: true, result: JSON.stringify(await this.answerFetch(c as FetchCall)) };
    if (c.type === "dev-bots") {
      const bots = [...this.bots].map((b) => ({ player: b.player, behaviour: b.behaviour, name: this.presence.get(b.player)?.name ?? null }));
      return { ok: true, result: JSON.stringify({ behaviours: Object.keys(this.def.bots ?? {}), bots }) };
    }
    if (c.type === "dev-add-bot") {
      try {
        return { ok: true, result: JSON.stringify({ player: this.bots.add(String(c.behaviour)).player }) };
      } catch (e) {
        return { ok: false, result: JSON.stringify((e as Error).message) };
      }
    }
    if (c.type === "dev-remove-bot") {
      const removed = this.bots.remove(String(c.player));
      return { ok: removed, result: JSON.stringify(removed ? { removed: c.player } : `no bot ${String(c.player)}`) };
    }
    if (c.type === "message") {
      return { ok: false, result: JSON.stringify("only a native room takes server messages; a room with room code takes HTTP requests at /fetch/ in its fetch") };
    }
    return { ok: false, result: JSON.stringify(`unsupported call ${String(c.type)}`) };
  }

  /**
   * Answers a request to the server API's `/fetch/*` with the room's fetch. The room's own
   * failures are responses too, problems as the server API's errors are.
   */
  private async answerFetch(c: FetchCall): Promise<FetchReply> {
    const failure = (status: number, code: string, message: string): FetchReply => ({
      status,
      headers: [["content-type", PROBLEM_TYPE]],
      body: toBase64(encoder.encode(JSON.stringify(problem(status, code, message)))),
    });
    const handler = this.def.fetch;
    if (!handler) {
      const build = this.ctx.build ? ` ${this.ctx.build}` : "";
      return failure(404, "not_found", `the room's build${build} has no fetch, so it takes no HTTP requests`);
    }
    let request: Request;
    try {
      const body = typeof c.body === "string" ? fromBase64(c.body) : null;
      if (body && body.length > MAX_FETCH_BODY) return failure(413, "too_large", `the request body is ${body.length} bytes; the limit is ${MAX_FETCH_BODY}`);
      const query = c.query ? `?${c.query}` : "";
      request = new Request(`https://room.invalid${c.path}${query}`, { method: c.method, headers: c.headers, body: c.method === "GET" || c.method === "HEAD" ? null : body });
    } catch (e) {
      return failure(400, "invalid", `the request is invalid: ${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      const response: unknown = await handler(request, this.context);
      if (!(response instanceof Response)) throw new TypeError(`fetch returned ${describeValue(response)}, not a Response`);
      const body = await readLimited(response, MAX_FETCH_BODY);
      if (body === undefined) {
        this.logError(undefined, `fetch returned a body over ${MAX_FETCH_BODY} bytes; the request got a 502`, undefined);
        return failure(502, "room_error", `the room's response body is over ${MAX_FETCH_BODY} bytes`);
      }
      const headers: [string, string][] = [];
      response.headers.forEach((value, name) => headers.push([name, value]));
      return { status: response.status, headers, body: toBase64(body) };
    } catch (e) {
      if (e instanceof CallRejected) return failure(422, "room_error", `fetch rejected the request: ${e.message}`);
      this.logError(undefined, "fetch threw; the request got a 500", e);
      return failure(500, "room_error", `fetch threw: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/** A request to a room's fetch, as the server API sends it in the `api` frame. */
interface FetchCall {
  method: string;
  /** The path below `/fetch`, starting with `/`. */
  path: string;
  /** The query without its `?`, or "". */
  query: string;
  headers: [string, string][];
  /** The body in base64, or null for none. */
  body: string | null;
}

/** The room's answer to a FetchCall: its response, the body in base64. */
interface FetchReply {
  status: number;
  headers: [string, string][];
  body: string;
}

/** A response's body, or undefined once it's over `max` bytes. */
async function readLimited(response: Response, max: number): Promise<Uint8Array | undefined> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function describeValue(v: unknown): string {
  if (v === null) return "null";
  if (typeof v !== "object") return typeof v;
  return v.constructor?.name ? `a ${v.constructor.name}` : "an object";
}

/**
 * A part with its ops compressed at level 1, when they're at least DEFLATE_FROM bytes and come
 * out at most seven eighths of that; otherwise the part as it is. An op larger than MAX_PART has
 * a part of its own, which goes plain, since a client refuses to inflate past MAX_PART.
 */
function deflated(part: Uint8Array): Uint8Array {
  const at = opsOffset(part);
  const n = part.length - at;
  if (n < DEFLATE_FROM || n > MAX_PART || !zlib) return part;
  const ops = zlib.deflateRawSync(part.subarray(at), { level: 1 });
  if (ops.length > (n * 7) / 8) return part;
  const out = new Uint8Array(at + ops.length);
  out.set(part.subarray(0, at));
  out[0] = part[0]! | PART_DEFLATE;
  out.set(ops, at);
  return out;
}

// Looked up at run time rather than imported, since sites bundle this module for browsers with
// the schema; rooms run on Node, which has it.
const zlib = (globalThis as { process?: { getBuiltinModule?(id: string): unknown } }).process?.getBuiltinModule?.("node:zlib") as
  | typeof import("node:zlib")
  | undefined;

function sameValue(type: FieldType, a: unknown, b: unknown): boolean {
  if (type === "bytes") {
    const x = a as Uint8Array;
    const y = b as Uint8Array;
    return x.length === y.length && x.every((v, i) => v === y[i]);
  }
  if (type === "json" || type === "quat") return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  return Object.is(a, b);
}

function copyValue(type: FieldType, v: unknown): unknown {
  if (type === "bytes") return (v as Uint8Array).slice();
  if (type === "json") return JSON.parse(JSON.stringify(v ?? null));
  return v;
}

function copyValues(kind: Kind, values: readonly unknown[]): unknown[] {
  return kind.fields.map((f, i) => copyValue(f.type, values[i]));
}

/** Each kind's defaults, as owner-only fields are sent; they're only encoded, so one copy serves. */
const shownDefaults = new WeakMap<Kind, unknown[]>();

/** An entity's values as `player` is sent them: owner-only fields at their defaults unless it owns the entity. */
function valuesFor(rec: Rec, player: string | undefined): readonly unknown[] {
  if (!rec.kind.ownerOnly || (player !== undefined && rec.owner === player)) return rec.values;
  let defaults = shownDefaults.get(rec.kind);
  if (!defaults) shownDefaults.set(rec.kind, (defaults = rec.kind.fields.map(defaultValue)));
  return rec.kind.fields.map((f, i) => (f.ownerOnly ? defaults[i] : rec.values[i]));
}

function same(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** A message's `type` when it's a string, as the inspector names messages. */
function messageName(message: unknown): string {
  const type = (message as { type?: unknown } | null)?.type;
  return typeof type === "string" ? type : "";
}

function describe(e: unknown): string {
  return e instanceof Error ? (e.stack ?? `${e.name}: ${e.message}`) : String(e);
}

function plain(rec: Rec): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  rec.kind.fields.forEach((f, i) => {
    const v = rec.values[i];
    out[f.name] = v instanceof Uint8Array ? base64(v) : v;
  });
  return out;
}

function base64(b: Uint8Array): string {
  let s = "";
  for (const byte of b) s += String.fromCharCode(byte);
  return btoa(s);
}

function checkPlayer(player: string, what: string): void {
  if (typeof player !== "string" || player.length === 0 || player.length > MAX_PLAYER_ID) {
    throw new TypeError(`${what} needs a player ID of 1 to ${MAX_PLAYER_ID} characters`);
  }
}

function checkReason(reason: string): void {
  if (typeof reason !== "string") throw new TypeError("a close reason must be a string");
  const n = encoder.encode(reason).length;
  if (n > MAX_CLOSE_REASON) throw new RangeError(`the close reason is ${n} bytes; the limit is ${MAX_CLOSE_REASON}`);
}
