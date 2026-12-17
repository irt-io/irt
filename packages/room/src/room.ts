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
  DataError,
  type DataOp,
  type DataQuery,
  encodeDataValue,
  type EntryFile,
  type FileTransport,
  Leaderboard,
  PlayerData,
  decodeChanges,
  decodeClient,
  encodeChange,
  encodeCorrect,
  encodeEnter,
  encodeEvent,
  encodeHeld,
  encodeLeave,
  encodeOwner,
  encodeServer,
  encodeSpawn,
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
  encodedSize,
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
  SPAWN_PROTOCOL,
  type Stepper,
  type Write,
} from "@irtio/protocol";
import { type BotBehaviour, type Bots, RoomBots } from "./bots.js";
import { checkOwner, Entities, entityOverhead, initialValues, MAX_PLAYER_ID, privateOverhead, Rec, recOf, type RoomEntity, sameBytes } from "./entities.js";
import { type ClientHello, FLAG_UNRELIABLE, type HostFrame, type RoomAddress, type WakeReason } from "./frames.js";
import type { Arrival } from "./frames.js";
import { type History, historyTicks, MAX_HISTORY, type PastEntity, RoomHistory } from "./history.js";
import { type AudienceKey, type Audiences, shares } from "./audiences.js";
import { type Interest, type InterestKey, isKeysMap, keysFunction, MAX_KEYS, MAX_VISIBLE, underCap } from "./interest.js";
import { ASSEMBLE, BOTS, CALL, FLUSH, INTEREST, ON_ALARM, ON_JOIN, ON_LEAVE, ON_MESSAGE, ON_PLAYER_LEAVE, ON_TICK, PACK, SEND, STEPPER, STORE, TICK, TickProfile, TIMERS, WRITES } from "./profile.js";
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
  MAX_SHARED_CLIP_LABEL,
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
  overLimitCeiling,
  type Migration,
  migrate,
  type RoomBan,
  type RoomState,
  type RoomMute,
  type Slept,
} from "./store.js";
import type { LifecycleHook, ProfileSummary } from "./profile.js";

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
  /**
   * Where a handoff brought the connection from: the room, and the `data` that room gave the
   * person, or null when it gave none. Null for a connection no handoff brought, a reconnect
   * after the one it brought, and a connection reopened after the room slept. Optional so that
   * connections made up in tests still type.
   */
  readonly handoff?: HandoffArrival | null;
  /**
   * An opaque string, the same for every connection from one IPv4 address or IPv6 /64 to the
   * project's rooms on one UTC day and never the address, for cooldowns a new guest ID doesn't
   * reset. A school or a mobile carrier can put many players on one. Fixed when the connection
   * opens. Undefined when the router or host daemon is from before networks, or has no key for
   * the project, and in native rooms.
   */
  readonly network?: string;
}

/** What `room.ban` takes besides the player. */
export interface BanOptions {
  /** The close reason the player's connections get, at most MAX_CLOSE_REASON bytes. */
  reason?: string;
  /** When the ban lifts, in wall-clock milliseconds; without it or `for`, never. */
  expiresAt?: number;
  /** How long the ban lasts, in milliseconds, in place of `expiresAt`. */
  for?: number;
  /**
   * Also keeps the networks of the player's open connections to this room out of it, whatever
   * player ID they connect with, until the ban lifts, which must be within MAX_NETWORK_BAN.
   * Enforced by the router; the room never sees the addresses.
   */
  network?: boolean;
}

/** The longest a ban with `network` may last: 3 days. */
export const MAX_NETWORK_BAN = 3 * 24 * 3600 * 1000;

/** Where a handoff brought a connection from. */
export interface HandoffArrival {
  /** The ID of the lobby or room the person came from. */
  readonly from: string;
  /** What that room's `room.handoff` gave the person as `data`, parsed from JSON, or null. */
  readonly data: unknown;
}

/** The most bytes of JSON `room.handoff` takes as one person's `data`. */
export const MAX_HANDOFF_DATA = 4096;

/** Where `room.handoff` sends people. */
export interface HandoffOptions {
  /**
   * The people to move, by player ID or presence entry, each connected to this room. An object
   * may carry `data`, JSON of at most MAX_HANDOFF_DATA bytes, which the next room reads on the
   * person's connection as `connection.handoff.data`.
   */
  players: Iterable<string | { player: string; data?: unknown }>;
  /**
   * A room type of the live build: a new private room of it with `meta`, or with `quickJoin` a
   * public room of it whose `meta` matches, with space for everyone. With `room`, the room of
   * that ID, joined as it is, which must have a seat for each person, else the handoff fails
   * with `full`. `type` is optional there, and when given the room must be of it. A room that
   * doesn't exist is created as a private room of `type`, as connecting to the ID would; without
   * `type`, or with `create: false`, the handoff fails with `missing` instead. `room` takes
   * neither `quickJoin` nor `meta`.
   */
  to:
    | { type: string; quickJoin?: boolean; meta?: Record<string, unknown>; room?: undefined; create?: undefined }
    | { room: string; type?: string; create?: boolean; quickJoin?: undefined; meta?: undefined };
  /** Keep the people connected to this room too. Default false: their clients leave it once in the new room. */
  stay?: boolean;
}

/**
 * Why a handoff failed: `players`, `limit`, `spending`, `unavailable`, `invalid`, or for a room
 * `to.room` names, `missing` or `full`, as `reason`.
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

const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A handoff's data as the parent passes it on; the router sends only JSON it parsed, so null is for a parent that didn't. */
function parseArrivalData(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/** A `\uD800`–`\uDFFF` escape in JSON.stringify's output, which writes only lone surrogates so. */
const LONE_SURROGATE = /(?:^|[^\\])(?:\\\\)*\\ud[89a-f]/;

/** One person's handoff `data`, checked as JSON of at most MAX_HANDOFF_DATA bytes; undefined for none. */
function handoffData(player: string, data: unknown): unknown {
  if (data === undefined) return undefined;
  let json: string | undefined;
  try {
    json = JSON.stringify(data);
  } catch (e) {
    throw new TypeError(`room.handoff: the data for ${player} doesn't serialize as JSON: ${(e as Error).message}`);
  }
  if (json === undefined) throw new TypeError(`room.handoff: the data for ${player} doesn't serialize as JSON`);
  // JSON.stringify writes a lone surrogate as an escape, which no JSON parser on the way reads.
  if (LONE_SURROGATE.test(json)) throw new TypeError(`room.handoff: the data for ${player} has a string with a lone surrogate, which isn't valid Unicode`);
  const bytes = encoder.encode(json).length;
  if (bytes > MAX_HANDOFF_DATA) throw new RangeError(`room.handoff: the data for ${player} is ${bytes} bytes of JSON; the limit is ${MAX_HANDOFF_DATA}`);
  return data;
}

/** The close code of `client.leave()`, the only client close the router passes on as the client's. */
const LEFT = 1000;

const HANDOFF_REASONS: Record<HandoffRefusal, string> = {
  players: "too few of the people were still connected",
  limit: "the project is at its room limit; or a player was handed off into a new or inactive room 3 times in the last minute, or into active rooms 60 times; or handoffs into new or inactive rooms moved people from one address 30 times",
  spending: "the project is over its spending limit",
  unavailable: "the new room couldn't be created, another region holds the room to.room names, or the handoff got no answer",
  invalid: "the parent refused the request; check the players, to.type, and that a room to.room names is of to.type and isn't this room",
  missing: "the room to.room names doesn't exist, and the handoff gave no to.type to create it with or set create: false",
  full: "the room to.room names has too few free seats for the people moved",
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
  /**
   * Room state's encoded bytes: its size when last written to the store, with the writes since.
   * A write that would grow it past `stateLimit` throws a RangeError and changes nothing.
   */
  readonly stateSize: number;
  /** The room state bytes the room's size holds. */
  readonly stateLimit: number;
  /** The shared state every connection sees. */
  readonly state: RoomEntity<S>;
  /**
   * The private state only this connection's player sees. It's kept by player ID, so it survives
   * reconnects. An open connection's player always has it, so `create` changes nothing here.
   */
  private(connection: Connection, opts?: { create: true }): RoomEntity<P>;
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
  /** Sends to every connection, or with `seeing` to those that `sees(connection, seeing)` holds for. */
  broadcast(message: Message, opts?: SendOptions & { except?: Connection; seeing?: RoomEntity }): void;
  /**
   * Whether the last state update sent to `connection` showed it `entity`, as interest decided
   * then: false for an entity created since, before the connection's first update, and for a
   * connection that isn't one of the room's open connections. An entity deleted since stays seen
   * until the next update. Throws a TypeError for shared, private or presence state.
   */
  sees(connection: Connection, entity: RoomEntity): boolean;
  /**
   * Closes the connection with 4006, and `reason`, at most MAX_CLOSE_REASON bytes, as the
   * client's IrtError.reason. The client doesn't reconnect by itself, but the player can join
   * again. onLeave runs for it. A connection kicked before its first state update, as in
   * onJoin before any `await`, never shows in presence.
   */
  kick(connection: Connection, reason?: string): void;
  /**
   * Bans a player from this room, until `expiresAt` in wall-clock milliseconds, for `for`
   * milliseconds, or for good. The player's open connections close with 4014 and `reason`, and
   * later ones are closed the same way before onJoin runs or presence shows them. Bans are kept
   * in room state. Banning a banned player replaces the reason and expiry. With `network`, the
   * router also refuses connections to this room from the networks of the player's open
   * connections, with 4014, until the ban lifts, at most MAX_NETWORK_BAN from now. Throws past
   * MAX_ROOM_BANS bans.
   */
  ban(player: string, opts?: BanOptions): void;
  /**
   * Lifts a player's ban from this room, and any network ban of theirs, which can outlast the
   * ban. Returns false when the player had no ban.
   */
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
   * player does wakes it, or its alarm, with no one leaving. A sleep waits until no call is in
   * flight. Every wake bills at least 30 seconds, so a room that sleeps after every message pays
   * that per message; `sleep.after` on the definition sleeps it only once it has gone quiet.
   */
  hibernate(opts?: { keepConnections?: boolean }): void;
  /**
   * Sets the alarm called `name`, or the unnamed alarm, replacing it if it was set: onAlarm runs
   * at `at`, in wall-clock milliseconds as room.now() gives them, whether the room is active or
   * hibernated, waking it if it must. A time in the past runs at once. Alarms are room state.
   * Throws a RangeError for a time that isn't a finite number or is more than MAX_ALARM_AHEAD
   * from now, a name longer than MAX_ALARM_NAME, or a new alarm past MAX_ALARMS, and a TypeError
   * for a name that isn't a string.
   */
  setAlarm(at: number, options?: { name?: string }): void;
  /** Drops the alarm called `name`, or the unnamed alarm. */
  clearAlarm(name?: string): void;
  /** The time the unnamed alarm is set to, or undefined when it isn't set. */
  readonly alarm: number | undefined;
  /** Every alarm set, the unnamed one named "", earliest first, then by name. */
  readonly alarms: readonly Alarm[];
  /**
   * Asks the router to move people connected to this room into another room it creates, quick
   * joins or, with `to.room`, names, holding a seat there for each. Resolves to the room's ID and
   * type once the router has told their clients, which connect to it by themselves. Rejects with
   * HandoffFailed, and nobody moves. A handoff that creates or wakes a room may move a player at
   * most 3 times a minute, and people from one client address 30 times; one into an active room
   * may move a player 60 times a minute, counted apart. Past any of these it fails with `limit`
   * naming them. The people, with their names, statuses and data, are at most 64 KB of JSON;
   * over it the handoff fails as `invalid`.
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
   * Keeps the last `seconds` of the recording as a clip, kept a day after it's made, and
   * returns the clip's ID. Throws when the room isn't recording, made a clip less than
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
   * entry reads it again, since the data service sets its times. A room-scoped collection holds
   * this room's own entries; a player-scoped one is reached through `.of(player)`. An entry's
   * files read their bytes with `bytes()`, and a put takes new files as bytes.
   */
  collection(name: string): Collection<EntryFile>;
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

/** How an earlier room with the same ID was deleted. */
export interface PreviousRoom {
  /** When it was deleted, in milliseconds since the Unix epoch. */
  deletedAt: number;
  /**
   * Why: "retention" for a room that stayed hibernated past its retention, the deletion the
   * `room.deleted` webhook calls "expired". Typed open, so a reason added later isn't a retype.
   */
  reason: "retention" | (string & {});
}

/** What onCreate gets. */
export interface CreateContext<R = Room> extends HookContext<R> {
  /**
   * The room deleted for its retention under this room's ID before it was created, or null for
   * a room whose ID was new, or was deleted some other way or over 30 days ago.
   */
  previous: PreviousRoom | null;
}

/** What onLeave gets after the connection. */
export interface LeaveContext<R = Room> extends HookContext<R> {
  /** True when the player's client closed on purpose; see onLeave. */
  left: boolean;
}

/** Why a player's presence ended, as onPlayerLeave gets it. */
export type PlayerLeaveReason = "left" | "timeout" | "hibernate";

/** What onPlayerLeave gets after the player. */
export interface PlayerLeaveContext<R = Room> extends HookContext<R> {
  /**
   * "left" when the player's client closed on purpose, or the room removed a bot; "timeout" when
   * the presence grace ran out with no new connection; "hibernate" when the room is about to
   * hibernate. A client chooses to leave, so a player can leave just before losing.
   */
  reason: PlayerLeaveReason;
  /**
   * True when the call is one the room makes for everyone in presence before it hibernates, as
   * `reason` "hibernate" says. Nothing calls onPlayerLeave again for a player who doesn't come
   * back after the wake.
   */
  hibernating: boolean;
}

/** What onTick and a bot's `tick` get: `dt` is the fixed timestep in seconds. */
export interface TickContext<R = Room> extends HookContext<R> {
  dt: number;
}

/** What a write handler gets after the write: who wrote, and the entity written. */
export interface WriteContext<R = Room, K extends Kind<any> = Kind> extends HookContext<R> {
  connection: Connection;
  entity: RoomEntity<K>;
  /**
   * Milliseconds since the room applied this connection's last writes to this entity, such as to
   * bound how far they may move it; undefined for its first since the entity was created, given
   * to the player or restored, or since the player reconnected.
   */
  elapsed: number | undefined;
}

/** What an event handler gets after the event: the player it's for, and their connection. */
export interface EventContext<R = Room> extends HookContext<R> {
  player: string;
  /**
   * The connection whose input the room stepped for `player` this tick, else the player's open
   * connection; undefined for a bot and for a player with no open connection.
   */
  connection: Connection | undefined;
}

/** An alarm a room has set. `name` is "" for the unnamed alarm. */
export interface Alarm {
  readonly name: string;
  /** The time it's set to, in wall-clock milliseconds. */
  readonly at: number;
}

/** What onAlarm is told of the alarm that ran it. */
export interface AlarmInfo {
  /** The alarm's name, "" for the unnamed alarm. */
  name: string;
  /** The time the alarm was set to, in the past for a room that couldn't wake in time. */
  at: number;
  /** The same as `at`, for room code that reads this name. */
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
/**
 * How long a hibernation waits for the room's leave hooks and data calls, and how long one of them
 * holds off a sleep from when it began.
 */
export const LEAVE_DEADLINE = 5000;

/** The least time between two runs of a room's view. */
export const VIEW_INTERVAL = 1000;
/** The longest a view waits to be written again after the data service refused it for its rate. */
export const MAX_VIEW_BACKOFF = 60_000;

/** The most onAlarm runs one housekeeping pass makes; alarms due past them run at the next. */
const ALARMS_PER_PASS = 100;
/** The furthest ahead an alarm may be set: 365 days. */
export const MAX_ALARM_AHEAD = 365 * 24 * 3600 * 1000;
/** Seconds between the runs of an onAlarm that keeps throwing; after the last, the alarm is dropped. */
export const ALARM_RETRIES = [2, 4, 8, 16, 32, 64] as const;
/** The most alarms a room has set at once, the unnamed one included. */
export const MAX_ALARMS = 1000;
/** The longest alarm name, in UTF-16 code units. */
export const MAX_ALARM_NAME = 100;

/**
 * What a room publishes of itself: its entry in the collection flagged for views, keyed by room
 * ID. Fields left out are empty, as for a collection's put.
 */
export interface RoomView<T = unknown> {
  value?: T;
  meta?: Record<string, string | number | boolean>;
  score?: number | null;
  owner?: string | null;
}

/**
 * A room's code. Every hook takes what happened first and a context, carrying `room`, last.
 * Errors thrown by onMessage and onLeave are logged and the message dropped; one thrown by
 * fetch is logged and answered with a 500; an error in onJoin closes that connection with 4006;
 * an error anywhere else stops the room.
 */
export type RoomDefinition<S extends Kind<any> = Kind, P extends Kind<any> = Kind, D extends object = Record<string, any>, C extends Calls<any> = Calls, E extends Kind<any> = any, V extends Kind<any> = any> = RoomHooks<S, P, D, C, E, V> &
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
export interface RoomHooks<S extends Kind<any> = Kind, P extends Kind<any> = Kind, D extends object = Record<string, any>, C extends Calls<any> = Calls, E extends Kind<any> = any, V extends Kind<any> = any> {
  /** The room state version; a build that changes the format of room state increments it. */
  version?: number;
  /** Up migrations, keyed by the version each one produces. */
  migrations?: Record<number, Migration>;
  /** The schema from defineSchema, shared with the room's clients. Without one, the room has no entities or calls. */
  schema?: Schema<S, P, C, E, V>;
  interest?: Interest<Room<S, P, D>, E>;
  /**
   * Who besides an entity's owner gets its restricted fields: the connections that share an
   * audience key with it. Without it, only the owner's connections do. A schema with no kind with
   * restricted fields never calls it.
   */
  audiences?: Audiences<Room<S, P, D>, E>;
  /** Turns on voice chat: the room tells each connection who it hears and who hears it. */
  voice?: Voice<Room<S, P, D>>;
  /** Makes `room.data` each time the room starts or wakes, before onCreate or onWake. */
  data?: () => D;
  onCreate?: Hook<[], CreateContext<Room<S, P, D>>>;
  /**
   * Runs when the room starts from room state, after hibernating or after its room host
   * restarted. `savedAt` is the wall-clock time room state was last written, by room.now(), and
   * `elapsed` is the milliseconds from then to now, never negative. `reason` is what woke it.
   */
  onWake?: Hook<[wake: WakeInfo], HookContext<Room<S, P, D>>>;
  /**
   * Runs when one of the room's alarms is due, then clears that alarm unless it set it again.
   * Alarms due together run one at a time, earliest first. It runs at least once per alarm, and
   * again after a room host crash, so it must tolerate a repeat. When it throws it runs again for
   * that alarm after 2, 4, 8, 16, 32 and 64 seconds, with `retry` counting, and then the alarm is
   * dropped; one that set the same alarm again before throwing keeps it and isn't retried, unless
   * it's already due, which runs on the same schedule. Setting an alarm to the time it holds once
   * that time has come changes nothing, so onAlarm still clears it.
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
   * not connected, with `hibernating` true; a player who doesn't come back after the wake gets no
   * second call. After a room host crash it runs for each player present then who isn't back
   * within PRESENCE_GRACE of the restart. The place to delete a player's avatar, which then
   * survives a dropped network. Errors are logged, as for onLeave. When the presence ends, each
   * kind's `onOwnerLeave` then applies to what the player still owns; not at a hibernation.
   * `reason` says which of these ended it.
   */
  onPlayerLeave?: Hook<[player: string], PlayerLeaveContext<Room<S, P, D>>>;
  onHibernate?: Hook<[], HookContext<Room<S, P, D>>>;
  /**
   * What the room publishes of itself, for pages, backends and other rooms to read without
   * waking it: its entry in the collection the project flags with `views`, or null for none.
   * Runs as the room starts or wakes, at most once every VIEW_INTERVAL after the room's state,
   * entities or presence change, and as it hibernates, after onHibernate; after the first, the
   * entry is written only when what it returns differs from what was last written. Must be
   * synchronous. An error is logged and that view isn't written; a write the data service
   * refuses is tried again after a backoff.
   */
  view?: (context: HookContext<Room<S, P, D>>) => RoomView | null;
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
  /**
   * A handler for each event kind in the schema's `events`, by kind name, that the room runs for
   * each event its stepper emits with `world.emit`, with the event's values. They run after the
   * stepper's step for the tick and before onTick, in the order the step emitted them. An error
   * stops the room, as one in onTick does.
   */
  events?: EventHandlers<V, Room<S, P, D>>;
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

export type EventHandler<K extends Kind<any>, R> = (event: ValuesOf<K>, context: EventContext<R>) => void | Promise<void>;

/**
 * A handler for each event kind of V, by kind name. Event kinds the type system doesn't know, as
 * in `RoomDefinition<S, P, D, C>`, take handlers by any name.
 */
export type EventHandlers<V extends Kind<any>, R> = [Kind] extends [V]
  ? { [name: string]: EventHandler<any, R> | undefined }
  : { [T in V as NonNullable<T["_name"]>]?: EventHandler<T, R> };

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
export function defineRoom<S extends Kind<any> = Kind<{}>, P extends Kind<any> = Kind<{}>, D extends object = Record<string, any>, C extends Calls<any> = Calls, E extends Kind<any> = never, V extends Kind<any> = never>(
  def: RoomDefinition<S, P, D, C, E, V>,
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
  for (const [what, keysOf] of [["interest", def.interest?.keysOf], ["audiences", def.audiences?.keysOf]] as const) {
    if (keysOf === null || Array.isArray(keysOf)) throw new TypeError(`${what}.keysOf is ${keysOf === null ? "null" : "an array"}; it must be a function, or an object of functions by entity kind name`);
    if (!isKeysMap(keysOf)) continue;
    for (const [name, f] of Object.entries(keysOf)) {
      const kind = def.schema?.entities.find((k) => k.name === name);
      if (!kind) throw new Error(`${what}.keysOf has a function for ${name}, which isn't an entity kind of the room's schema`);
      if (what === "interest" && kind.hidden) throw new Error(`interest.keysOf has a function for ${name}, which is hidden, so its entities get no interest keys`);
      if (what === "audiences" && !kind.restricted) throw new Error(`audiences.keysOf has a function for ${name}, which has no restricted fields, so it has no audience`);
      if (f !== undefined && typeof f !== "function") throw new TypeError(`${what}.keysOf.${name} is ${typeof f}; it must be a function`);
    }
  }
  for (const [name, handler] of Object.entries(def.events ?? {})) {
    if (!def.schema?.events.some((k) => k.name === name)) throw new Error(`events has a handler for ${name}, which isn't an event kind in the room's schema's events`);
    if (handler && !def.stepper) throw new Error(`events has a handler for ${name}, but the room has no stepper, so nothing emits it`);
  }
  return def;
}

const MAX_MESSAGE = 64 * 1024;
/** The least time between two log lines saying a room went over MAX_VISIBLE, so one at the cap doesn't flood its log. */
const VISIBLE_LOG_INTERVAL = 60_000;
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
  /**
   * Called once when the room stops, from an error in its code or, with `runtime`, a
   * RoomStopError: a reason of the runtime's, such as its size, which may be shown to players.
   * `hook` is the hook it came from, if known.
   */
  failed(room: RoomRuntime, reason: string, runtime: boolean, hook?: string): void;
  /** Sends a data service operation for the room. */
  query: DataQuery;
  /** Moves the room's files; without it, a put with files is refused. */
  files?: FileTransport;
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
  /** The collection the project's data settings flag with `views`, which views are written to. */
  views?: string;
  /** Runs `fn`, the room's hook `name`, so the room host can name it if it blocks. */
  running<T>(name: string, fn: () => T): T;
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
  /** Each kind's entities and their encoded bytes, largest first, which make up most of the room state. */
  kinds: { kind: string; count: number; bytes: number }[];
  /** Room state bytes the room's size holds. */
  maxRoomState: number;
  trace: TraceEntry[];
}

class Conn implements Connection {
  data: Record<string, any> = {};
  handoff: HandoffArrival | null = null;
  network: string | undefined = undefined;
  visible = new Set<Rec>();
  /** The audience keys the connection held at the last flush, from audiences.subscriptionsOf. */
  audience: ReadonlySet<AudienceKey> = new Set();
  reset = true;
  rtt: number | undefined = undefined;
  /** Until when the room waits for this connection's `resume`, or undefined when it doesn't. */
  resumeBy: number | undefined = undefined;
  /** While an async onJoin hasn't settled: the connection gets no update until it has. */
  joining = false;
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
  /** How an earlier room with the ID was deleted, from its record; null for none or a parent before version 13. */
  previous?: PreviousRoom | null;
  /** Room state bytes the room's size holds; MAX_ROOM_STATE when the parent didn't say its size. */
  maxRoomState?: number;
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
  private readonly held: readonly number[];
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
  /** Set, to its message, when onCreate refused the room by throwing CallRejected: the room is discarded rather than stopped. */
  refusal: string | undefined;
  private creating = false;
  /** The room state version this room migrated from when it started, or 0. */
  migratedFrom = 0;
  readonly profile = new TickProfile();
  readonly trace: TraceEntry[] | undefined;
  readonly history: RoomHistory | undefined;
  private shared: Rec;
  private readonly privates = new Map<string, Rec>();
  private readonly seen = new Map<string, number>();
  /** Players whose last connection closed with `left`, so their presence ends for that reason. */
  private readonly quit = new Set<string>();
  private readonly conns = new Map<number, Conn>();
  private readonly created = new Set<Rec>();
  private readonly dirtyRecs = new Set<Rec>();
  private deletedRecs = new Set<Rec>();
  /** Without interest, the entities past MAX_VISIBLE that no connection is sent. */
  private readonly leftOut = new Set<Rec>();
  /** `leftOut` hasn't been worked out since the room started. */
  private cutStale = true;
  /** The room is over MAX_VISIBLE for some connection, and has said so in its log. */
  private overVisible = false;
  /** When the room last logged that it went over MAX_VISIBLE. */
  private overVisibleAt = -Infinity;
  /** A connection's view this flush was cut to MAX_VISIBLE. */
  private cappedNow = false;
  private readonly keys = new Map<Rec, InterestKey[]>();
  private readonly index = new Map<InterestKey, Set<Rec>>();
  private staleKeys = new Set<Rec>();
  /** The interest's keysOf as one function, when the room has interest. */
  private readonly interestKeysOf: ((entity: RoomEntity, context: HookContext<any>) => Iterable<InterestKey>) | undefined;
  /** The audiences' keysOf as one function, when the room uses its audiences. */
  private readonly audienceKeysOf: ((entity: RoomEntity, context: HookContext<any>) => Iterable<AudienceKey>) | undefined;
  /** The audiences hooks, when the room has them and a kind with restricted fields to use them on. */
  private readonly audiences: Audiences<any> | undefined;
  /** Each entity's audience keys, for kinds with restricted fields, when the room has audiences. */
  private readonly audienceKeys = new Map<Rec, AudienceKey[]>();
  /** Entities created or restored since the last flush, whose audience keys it works out. */
  private staleAudience = new Set<Rec>();
  /** The owner each entity given to another owner since the last flush had before, for the access it gave. */
  private readonly ownersBefore = new Map<Rec, string | undefined>();
  /** The `ownerCopy` of each entity in `ownersBefore`, as that owner's client still holds it. */
  private readonly copiesBefore = new Map<Rec, unknown[] | undefined>();
  private lastBaseAt = 0;
  /** When the room started, by the monotonic clock. */
  private readonly startedAt: number;
  /** The room has appended to the store since its last base, so it owes one BASE_INTERVAL after it. */
  private storedSinceBase = false;
  /** The wall-clock time room state was last written to the store. */
  private savedAt = 0;
  /** Set once the room has started, so a join can be sent its state before the next tick. */
  private running = false;
  /** Owner writes held for the tick, with the update their client had applied, when it said. */
  private writes: { conn: Conn; rec: Rec; next: Map<number, unknown>; update: number | undefined }[] = [];
  /** Owned entities their owners wrote this tick, so the flush checks them for corrections. */
  private readonly written = new Set<Rec>();
  /**
   * What the stepper created this tick from connections' inputs: each entity, the connection and
   * input sequence of the input that made it, and its number among that input's of its kind.
   */
  private spawned: { conn: Conn; seq: number; rec: Rec; n: number }[] = [];
  /** Each player's `held` op as last sent, for a schema that declares `held`. */
  private heldInputs = new Map<string, Uint8Array>();
  /** The `held` ops since the last flush, for every connection. */
  private heldOps: Uint8Array[] = [];
  /** The events the stepper emitted this tick, by the player they're for. */
  private readonly events = new Map<string, Uint8Array[]>();
  /** The events the stepper emitted this tick that the room definition has a handler for, in the order emitted. */
  private heard: { handler: EventHandler<any, Room>; values: Record<string, unknown>; by: string }[] = [];
  private readonly emitted = (event: Kind, values: unknown[], by: string) => {
    const op = encodeEvent(this.schema, event, values);
    const list = this.events.get(by);
    if (list) list.push(op);
    else this.events.set(by, [op]);
    const handlers = this.def.events;
    const handler = handlers && Object.hasOwn(handlers, event.name) ? handlers[event.name] : undefined;
    if (handler) this.heard.push({ handler, values: Object.fromEntries(event.fields.map((f, i) => [f.name, values[i]])), by });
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
  /**
   * The stats window the room host last sent for the room, for the server API's profile call,
   * with the room's tick rate and CPU milliseconds as the stats frame gave them.
   */
  lastProfile: { window: number; tickRate?: number; cpu?: number; profile: ProfileSummary } | undefined;
  readonly joinCode: string | null;
  readonly meta: unknown;
  readonly creator: string | null;
  readonly from: Handoff | null;
  private readonly maxSpeakers: number | null;
  /** Room state bytes the room's size holds, past which writes that grow it throw. */
  readonly maxRoomState: number;
  /** Room state's encoded bytes at its last base, with the changes in entity sizes since. */
  private stateBytes = 0;
  /** An owner's write was checked whole, so the fields it sets one by one don't check again. */
  private writeChecked = false;
  /** Replies to calls that changed room state, sent once the store-append carrying it is out. */
  private heldReplies: (() => void)[] = [];
  private recorder: Recorder | undefined;
  /**
   * The room's alarms by name, "" for the unnamed one. `seq` changes with each setAlarm and
   * clearAlarm, so a finished onAlarm can tell whether it set its alarm again.
   */
  private readonly alarmSet = new Map<string, { at: number; seq: number }>();
  private alarmSeq = 0;
  /** room.alarms, built when it's read after a change. */
  private alarmList: readonly Alarm[] | undefined;
  /** The earliest alarm's time, which the parent is told of when it changes or at start; 0 for none. */
  private earliestAlarm = 0;
  private alarmRunning = false;
  /** The next run of each onAlarm that threw, by alarm name, by the room's clock. */
  private readonly alarmRetries = new Map<string, { retry: number; at: number }>();
  /** Alarms that run whatever the clock says, on a wake for the alarm: those due by the time it woke for. */
  private readonly alarmWake = new Set<string>();
  /** Asks to hibernate as idle once the alarm wake's onAlarm is done, when no one has connected. */
  private idleAfterAlarm = false;
  private readonly reason: WakeReason;
  private readonly previous: PreviousRoom | null;
  /**
   * When the room was last busy, by its monotonic clock: a client sent something but a ping, or
   * the room sent, stored or answered something. Its sleep.after counts from here.
   */
  private lastActive: number;
  /** room.hibernate({ keepConnections: true }) was called; the room asks to sleep once nothing is in flight. */
  private sleepWanted = false;
  /** Calls and server API requests the room hasn't answered, which keep it from sleeping. */
  private inFlight = 0;
  /**
   * Leave hooks and data calls still running, with when each began, which a hibernation or sleep
   * waits for, for up to LEAVE_DEADLINE.
   */
  private readonly unsettled = new Map<Promise<void>, number>();
  /** checkSleep put a sleep off for unsettled work, so the end of that work checks again. */
  private sleepDeferred = false;
  private readonly view: ((context: HookContext<Room<any, any, any>>) => RoomView | null) | undefined;
  /** The room changed since its view last ran. */
  private viewDirty = false;
  /** When the view last ran, by the monotonic clock. */
  private viewAt = -Infinity;
  /** The JSON of the operation that last wrote the view since the room started or woke. */
  private viewWritten: string | undefined;
  private viewWrite: Promise<void> | undefined;
  /** How much longer than VIEW_INTERVAL the view waits, after the data service refused it for its rate. */
  private viewBackoff = 0;
  /** The last view failure logged, so one that repeats each second is logged once. */
  private viewFailure: string | undefined;
  private settleWaiters: (() => void)[] = [];
  /**
   * After a wake, the players who owned entities, whose onOwnerLeave applies if they aren't back
   * in presence by `at`, and the people a crash left present, who leave then unless they're back.
   */
  private ownersBack: { at: number; owners: Set<string>; present: Set<string> } | undefined;
  /** The people the log says are present, as of the last batch. */
  private loggedPresent = new Set<string>();
  /** The next batch logs presence again after a base, which isn't activity and owes no base. */
  private relogging = false;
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
  /** Milliseconds the flush in progress spent in each of these parts, for the profile's phases of those names. */
  private interestMs = 0;
  private storeMs = 0;
  private assembleMs = 0;
  private packMs = 0;
  private sendMs = 0;
  private recordedAt = -Infinity;
  private readonly dataCache: DataCache;
  private readonly aborter = new AbortController();
  /** The context of hooks with nothing more to say, and the base of every other. */
  readonly context: HookContext;
  private readonly tracker: { dirty(rec: Rec): void; resize(rec: Rec, bytes: number, what: string, field: string): void; fits(bytes: number, what: string): void; created(rec: Rec): void; deleted(rec: Rec): void; ownerChanged(rec: Rec, before: string | undefined): void; claimed(id: number): void };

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
    this.previous = opts.previous ?? null;
    this.maxRoomState = opts.maxRoomState ?? MAX_ROOM_STATE;
    this.schema = def.schema ?? defineSchema({});
    // Room code built with an SDK from before `held` brings a schema without it.
    this.held = this.schema.held ?? [];
    this.audiences = def.audiences && this.schema.kinds.some((k) => k.restricted) ? def.audiences : undefined;
    this.interestKeysOf = def.interest && keysFunction(def.interest);
    this.audienceKeysOf = this.audiences && keysFunction(this.audiences);
    this.tickRate = def.tickRate ?? 0;
    this.view = def.view;
    // The first view after a start or wake is written whether or not the room changes.
    this.viewDirty = this.view !== undefined;
    this.context = Object.freeze({ room: this, env: ctx.env, signal: this.aborter.signal });
    this.data = def.data?.() ?? {};
    this.dataCache = new DataCache(() => ctx.wall());
    if (ctx.trace) this.trace = [];
    const tracker = {
      dirty: (rec: Rec) => {
        this.dirtyRecs.add(rec);
        this.changed();
      },
      resize: (rec: Rec, bytes: number, what: string, field: string) => {
        if (rec.kind !== this.schema.presence) {
          if (!this.writeChecked) this.tracker.fits(bytes - rec.size, `${what}: writing ${field}`);
          this.stateBytes += bytes - rec.size;
        }
        rec.size = bytes;
      },
      fits: (bytes: number, what: string) => {
        const grown = this.stateBytes + bytes;
        if (bytes > 0 && grown > this.maxRoomState) throw this.overLimit(grown, what);
      },
      created: (rec: Rec) => {
        if (rec.kind !== this.schema.presence) this.stateBytes += rec.size + entityOverhead(rec.id, rec.owner);
        this.created.add(rec);
        this.changed();
        // Every connection sees presence and none sees a hidden entity, so neither has interest keys.
        if (def.interest && rec.kind !== this.schema.presence && !rec.kind.hidden) this.staleKeys.add(rec);
        if (this.audiences && rec.kind.restricted) this.staleAudience.add(rec);
      },
      deleted: (rec: Rec) => {
        if (rec.kind !== this.schema.presence) this.stateBytes -= rec.size + entityOverhead(rec.id, rec.owner);
        this.changed();
        this.dirtyRecs.delete(rec);
        this.written.delete(rec);
        this.ownerMoved.delete(rec);
        this.ownersBefore.delete(rec);
        this.copiesBefore.delete(rec);
        this.staleAudience.delete(rec);
        this.audienceKeys.delete(rec);
        if (this.created.delete(rec)) this.unindex(rec);
        else this.deletedRecs.add(rec);
      },
      ownerChanged: (rec: Rec, before: string | undefined) => {
        if (rec.kind !== this.schema.presence) this.stateBytes += entityOverhead(rec.id, rec.owner) - entityOverhead(rec.id, before);
        if (!this.created.has(rec)) this.ownerMoved.add(rec);
        if (!this.created.has(rec) && !this.ownersBefore.has(rec)) {
          this.ownersBefore.set(rec, before);
          this.copiesBefore.set(rec, rec.ownerCopy);
        }
        // An owner the entity comes back to before the flush still holds its copy, and is corrected against it.
        rec.ownerCopy = rec.owner !== undefined && this.ownersBefore.get(rec) === rec.owner ? this.copiesBefore.get(rec) : undefined;
        rec.lastWrite = undefined;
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
        this.playerLeft(player, "left");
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
    this.stateBytes = this.shared.size;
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
  get stateSize(): number {
    return this.stateBytes;
  }
  get stateLimit(): number {
    return this.maxRoomState;
  }

  /** The error for a write that would grow room state to `bytes`, past its limit. */
  private overLimit(bytes: number, what: string): RangeError {
    return new RangeError(
      `${what} would grow room state to ${(bytes / MB).toFixed(2)} MB, past this room's limit of ${this.maxRoomState / MB} MB; ` +
        "the write was refused. Shrink or delete entities first, or give the room type a larger size.",
    );
  }
  get connections(): ReadonlyMap<number, Connection> {
    return this.conns;
  }
  now(): number {
    return this.ctx.wall();
  }

  private(connection: Connection, opts?: { create: true }): RoomEntity;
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
      this.stateBytes += rec.size + privateOverhead(player);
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

  broadcast(message: Message, opts?: SendOptions & { except?: Connection; seeing?: RoomEntity }): void {
    const { flags, payload } = this.encodeMessage(message, opts);
    if (opts?.seeing === undefined) {
      this.recorder?.message(payload);
      this.ctx.out({ type: "broadcast", room: this.address, except: opts?.except?.id ?? 0, flags, payload });
      return;
    }
    const rec = this.seenRec(opts.seeing, "broadcast");
    const interest = this.def.interest !== undefined;
    // Without interest, the entity is in every connection's last update or in none, so this is asked once.
    if (!interest && !this.flushed(rec)) return;
    let reached = 0;
    for (const conn of this.conns.values()) {
      if (conn === opts.except || conn.reset || (interest && !conn.visible.has(rec))) continue;
      this.ctx.out({ type: "send", room: this.address, connection: conn.id, flags, payload });
      reached++;
    }
    // A replay shows every entity, so it gets a message that reached anyone, but not one no client got.
    if (reached > 0) this.recorder?.message(payload);
  }

  sees(connection: Connection, entity: RoomEntity): boolean {
    const rec = this.seenRec(entity, "sees");
    const conn = this.conns.get(connection.id);
    if (conn !== connection || conn.reset) return false;
    return this.def.interest ? conn.visible.has(rec) : this.flushed(rec);
  }

  private seenRec(entity: RoomEntity, what: string): Rec {
    const rec = recOf(entity);
    if (rec.id < FIRST_ENTITY_ID || rec.kind === this.schema.presence) {
      throw new TypeError(`${what}: shared, private and presence state aren't entities a connection sees; pass an entity from room.entities`);
    }
    return rec;
  }

  // Without interest: whether the last flush sent the entity to every connection, so not one
  // hidden, created since or of another room, and one deleted since only when it had been sent.
  private flushed(rec: Rec): boolean {
    if (rec.kind.hidden || this.leftOut.has(rec)) return false;
    return rec.deleted ? this.deletedRecs.has(rec) : !this.created.has(rec) && this.entities.rec(rec.id) === rec;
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

  ban(player: string, opts: BanOptions = {}): void {
    checkPlayer(player, "room.ban");
    const reason = opts.reason ?? "";
    checkReason(reason);
    const { expiresAt, for: duration, network } = opts;
    if (expiresAt !== undefined && duration !== undefined) throw new TypeError("room.ban takes expiresAt or for, not both");
    if (expiresAt !== undefined && !(typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > 0)) {
      throw new RangeError(`room.ban expiresAt is ${JSON.stringify(expiresAt)}; it must be wall-clock milliseconds, as Date.now() gives`);
    }
    if (duration !== undefined && !(typeof duration === "number" && Number.isFinite(duration) && duration > 0)) {
      throw new RangeError(`room.ban for is ${JSON.stringify(duration)}; it must be milliseconds above 0`);
    }
    if (network !== undefined && typeof network !== "boolean") throw new TypeError(`room.ban network is ${JSON.stringify(network)}; it must be true or false`);
    const now = this.ctx.wall();
    const at = duration !== undefined ? now + duration : expiresAt;
    if (network && (at === undefined || at - now > MAX_NETWORK_BAN)) {
      throw new RangeError(
        `room.ban with network lasts at most ${MAX_NETWORK_BAN} ms, 3 days, so give it a for or expiresAt within that; to keep the player out longer, ban them again without network`,
      );
    }
    this.pruneBans();
    if (!this.banned.has(player) && this.banned.size >= MAX_ROOM_BANS) throw new RangeError(`the room has ${MAX_ROOM_BANS} bans, the most it holds`);
    const ban: RoomBan = { player, reason, expiresAt: at ?? null };
    this.banned.set(player, ban);
    this.roomOp({ ban });
    // Before the kicks, which end the connections whose addresses the router bans. Sent for a
    // player who isn't connected too, so a network ban of theirs gets the new end.
    if (network && at! > now) this.ctx.out({ type: "network-ban", room: this.address, player, until: at! });
    for (const conn of this.conns.values()) if (conn.player === player) this.closeConn(conn, CloseCode.RoomBanned, reason);
  }

  unban(player: string): boolean {
    this.pruneBans();
    // Room state doesn't say which bans had `network`, and a network ban can outlive the
    // player's, so every unban lifts one the router may hold.
    if (typeof player === "string" && player.length > 0 && player.length <= MAX_PLAYER_ID) {
      this.ctx.out({ type: "network-ban", room: this.address, player, until: 0 });
    }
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
    const due = this.sleepWanted || (after !== undefined && this.ctx.now() >= this.lastActive + after);
    if (!due || this.inFlight > 0 || this.alarmRunning || this.presence.leaving || this.ownersBack || this.saved) return;
    const now = this.ctx.now();
    let busyUntil = 0;
    for (const began of this.unsettled.values()) busyUntil = Math.max(busyUntil, began + LEAVE_DEADLINE);
    if (busyUntil > now) {
      this.sleepDeferred = true;
      this.deadline(busyUntil);
      return;
    }
    this.sleepWanted = false;
    this.lastActive = this.ctx.now();
    this.ctx.out({ type: "sleep-request", room: this.address });
  }

  get alarm(): number | undefined {
    return this.alarmSet.get("")?.at;
  }

  get alarms(): readonly Alarm[] {
    if (!this.alarmList) {
      const list = [...this.alarmSet].map(([name, a]) => Object.freeze({ name, at: a.at }));
      this.alarmList = Object.freeze(list.sort(alarmOrder));
    }
    return this.alarmList;
  }

  /** The earliest alarm's time, the one the parent is told of, or undefined when none is set. */
  get nextAlarm(): number | undefined {
    return this.earliestAlarm || undefined;
  }

  setAlarm(at: number, options?: { name?: string }): void {
    if (typeof at !== "number" || !Number.isFinite(at)) {
      throw new RangeError(`room.setAlarm: ${JSON.stringify(at)} isn't a time; give wall-clock milliseconds, as room.now() gives`);
    }
    const latest = this.ctx.wall() + MAX_ALARM_AHEAD;
    if (at > latest) throw new RangeError(`room.setAlarm: ${new Date(at).toISOString()} is more than 365 days ahead`);
    if (options !== undefined && (typeof options !== "object" || options === null)) {
      throw new TypeError(`room.setAlarm: options is an object, such as { name: "turn" }, not ${describeValue(options)}`);
    }
    const name = alarmName("room.setAlarm", options?.name);
    if (!this.alarmSet.has(name) && this.alarmSet.size >= MAX_ALARMS) {
      throw new RangeError(`room.setAlarm: the room has ${MAX_ALARMS} alarms set, the most it may; clear one first`);
    }
    // 0 means no alarm on the wire and in room state, and any time before now runs at once.
    this.putAlarm(name, Math.max(at, 1));
  }

  clearAlarm(name?: string): void {
    this.putAlarm(alarmName("room.clearAlarm", name), undefined);
  }

  private putAlarm(name: string, at: number | undefined): void {
    const had = this.alarmSet.get(name);
    if (at === had?.at) {
      // Setting an alarm again to a time still to come keeps it past a running onAlarm, which
      // an alarm wake runs before the room's clock may reach it; a time that has come would only
      // run onAlarm again at once.
      if (had !== undefined && had.at > this.ctx.wall()) had.seq = ++this.alarmSeq;
      return;
    }
    this.alarmRetries.delete(name);
    // An alarm due on a wake is due only at the time the room woke for.
    this.alarmWake.delete(name);
    this.alarmSet.delete(name);
    if (at !== undefined) this.alarmSet.set(name, { at, seq: ++this.alarmSeq });
    this.alarmList = undefined;
    if (at !== undefined && (this.earliestAlarm === 0 || at < this.earliestAlarm)) this.tellAlarm(at);
    else if (had !== undefined && had.at === this.earliestAlarm) this.tellAlarm(this.findEarliest());
    this.roomOp(name === "" ? { alarm: at ?? 0 } : { alarm: at ?? 0, name });
    if (at !== undefined) this.deadline(this.monotonic(at));
  }

  private findEarliest(): number {
    let earliest = 0;
    for (const a of this.alarmSet.values()) if (earliest === 0 || a.at < earliest) earliest = a.at;
    return earliest;
  }

  private tellAlarm(at: number): void {
    if (at === this.earliestAlarm) return;
    this.earliestAlarm = at;
    if (this.running) this.ctx.out({ type: "alarm", room: this.address, at });
  }

  /** The earliest alarm, then by name, that's due or whose retry is. */
  private dueAlarm(skip?: ReadonlySet<string>): Alarm | undefined {
    const now = this.ctx.wall();
    if (this.alarmWake.size === 0 && this.alarmRetries.size === 0 && (this.earliestAlarm === 0 || this.earliestAlarm > now)) return undefined;
    let due: Alarm | undefined;
    for (const [name, a] of this.alarmSet) {
      if (skip?.has(name) || !(this.alarmWake.has(name) || (this.alarmRetries.get(name)?.at ?? a.at) <= now)) continue;
      const alarm = { name, at: a.at };
      if (!due || alarmOrder(alarm, due) < 0) due = alarm;
    }
    return due;
  }

  /**
   * Runs onAlarm for each alarm that's due, or whose retry is, one at a time, earliest first, up
   * to ALARMS_PER_PASS of them; the rest run at the next housekeeping.
   */
  private checkAlarm(): void {
    // An alarm runs once a pass, so one that onAlarm set again in the past waits for the next.
    const ran = new Set<string>();
    while (!this.alarmRunning && !this.stopped) {
      if (ran.size === ALARMS_PER_PASS) {
        this.deadline(this.ctx.now());
        return;
      }
      const alarm = this.dueAlarm(ran);
      if (!alarm) return;
      ran.add(alarm.name);
      this.runAlarm(alarm);
    }
  }

  private runAlarm(alarm: Alarm): void {
    const { name } = alarm;
    const label = name === "" ? "the alarm" : `alarm ${JSON.stringify(name)}`;
    this.alarmWake.delete(name);
    const info: AlarmInfo = { name, at: alarm.at, scheduledAt: alarm.at, retry: this.alarmRetries.get(name)?.retry ?? 0 };
    const seq = this.alarmSet.get(name)!.seq;
    this.alarmRunning = true;
    const done = (failed: boolean, e?: unknown) => {
      this.alarmRunning = false;
      this.lastActive = this.ctx.now();
      if (this.stopped) return;
      // A sleep, an idle hibernation or another due alarm may have waited for onAlarm to finish.
      this.deadline(this.ctx.now());
      const set = this.alarmSet.get(name);
      if (!failed) {
        this.alarmRetries.delete(name);
        if (set?.seq === seq) this.putAlarm(name, undefined);
        return;
      }
      if (set === undefined) {
        this.logError(undefined, `onAlarm threw after clearing ${label}`, e);
        return;
      }
      if (set.seq !== seq && set.at > this.ctx.wall()) {
        this.logError(undefined, name === "" ? "onAlarm threw after setting a new alarm, which it keeps" : `onAlarm threw after setting ${label} again, which it keeps`, e);
        return;
      }
      const wait = ALARM_RETRIES[info.retry];
      if (wait === undefined) {
        this.logError(undefined, `onAlarm threw on its last retry; ${label} set for ${new Date(set.at).toISOString()} is dropped`, e);
        this.putAlarm(name, undefined);
        return;
      }
      this.logError(undefined, `onAlarm threw; it runs again in ${wait} s${name === "" ? "" : ` for ${label}`}`, e);
      const retry = { retry: info.retry + 1, at: this.ctx.wall() + wait * 1000 };
      this.alarmRetries.set(name, retry);
      this.deadline(this.monotonic(retry.at));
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
    if (!this.idleAfterAlarm || this.alarmRunning || this.alarmRetries.size > 0 || this.dueAlarm()) return;
    this.idleAfterAlarm = false;
    if (this.conns.size === 0) this.ctx.out({ type: "hibernate-request", room: this.address, idle: true });
  }

  playerData(player: string): PlayerData {
    checkPlayer(player, "room.playerData");
    if (isBot(player)) throw new Error(`room.playerData: ${player} is a bot, and bots have no player data`);
    return this.tracked(new PlayerData(this.ctx.query, () => player, this.dataCache));
  }

  collection(name: string): Collection<EntryFile> {
    const collection = this.tracked(new Collection<EntryFile>(this.ctx.query, name, this.dataCache, undefined, this.ctx.files));
    return name === this.ctx.views ? readOnly(collection, name) : collection;
  }

  leaderboard(name: string): Leaderboard {
    return this.tracked(new Leaderboard(this.ctx.query, name));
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
    if (opts.id !== undefined) checkReplayId(opts.id, "clip ID");
    if (share && opts.id !== undefined && opts.id.length > MAX_SHARED_CLIP_LABEL) {
      throw new RangeError(`a shared clip's ID is at most ${MAX_SHARED_CLIP_LABEL} characters, before its random suffix`);
    }
    const id = opts.id === undefined ? randomReplayId() : share ? `${opts.id}-${randomReplayId()}` : opts.id;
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
      const r = this.ctx.running(hook.name, () => hook(...args));
      if (r && typeof (r as Promise<unknown>).then === "function") {
        return (r as Promise<unknown>).then(
          () => !this.stopped,
          (e) => {
            this.fail(e, hook.name);
            return false;
          },
        );
      }
      return true;
    } catch (e) {
      this.fail(e, hook.name);
      return false;
    }
  }

  /** Runs onCreate, onWake or onHibernate with `run`, profiling it until it returns or its promise settles. */
  runHook<A extends unknown[]>(name: LifecycleHook, hook: ((...args: A) => unknown) | undefined, ...args: A): Promise<boolean> | boolean {
    // A stopped room's `run` skips the hook; one that throws is timed until it does.
    const skipped = !hook || this.stopped;
    const start = this.ctx.now();
    const ran = this.run(hook, ...args);
    const timed = (ok: boolean) => {
      if (!skipped) this.profile.addHook(name, start, this.ctx.now());
      return ok;
    };
    return typeof ran === "boolean" ? timed(ran) : ran.then(timed);
  }

  /** Stops the room for `e`, thrown by its hook `hook` when it was one. */
  fail(e: unknown, hook?: string): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.creating && e instanceof CallRejected) this.refusal = e.message;
    this.ctx.failed(this, e instanceof RoomStopError ? e.message : describe(e), e instanceof RoomStopError, hook || undefined);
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
      const r = this.ctx.running(hook.name, () => hook(...args));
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
      this.creating = true;
      const created = await this.runHook("onCreate", this.def.onCreate, { ...this.context, previous: this.previous });
      this.creating = false;
      if (!created) return false;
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
      for (const [name, at] of Object.entries({ ...data.alarms, "": data.alarm })) {
        if (at !== undefined) this.alarmSet.set(name, { at, seq: ++this.alarmSeq });
      }
      this.earliestAlarm = this.findEarliest();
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
        // A hibernation ends everyone's presence before it saves, so anyone still present was
        // here when the room crashed, and gets the grace to come back before they leave.
        const present = new Set((data.present ?? []).filter((p) => !isBot(p)));
        if (owners.size > 0 || present.size > 0) this.ownersBack = { at: this.ctx.now() + PRESENCE_GRACE, owners, present };
      }
      // After this.saved is set, which keeps the players held through a sleep, and before onWake
      // can see or write to private state that expired while the room was hibernated.
      this.prunePrivate();
      if (!data.slept && !(await this.wake(info))) return false;
    }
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
      // The waker's clock, the host daemon's or the control server's, decided the alarm is due;
      // the VM's may trail it.
      if (this.reason === "alarm") {
        for (const [name, a] of this.alarmSet) if (a.at <= this.earliestAlarm) this.alarmWake.add(name);
        this.idleAfterAlarm = true;
      }
      this.bots.startAll();
      return true;
    };
    const ran = this.runHook("onWake", this.def.onWake, info, this.context);
    return typeof ran === "boolean" ? after(ran) : ran.then(after);
  }

  /**
   * Reopens a connection the room saved when it went to sleep, under its new ID and without
   * onJoin. Returns false when the player has no saved connection, for an ordinary join.
   */
  restore(id: number, player: string, meta: unknown, client: ClientHello | undefined, network?: string): boolean {
    const saved = this.saved?.get(player);
    if (!saved) return false;
    this.saved!.delete(player);
    if (this.saved!.size === 0 && this.savedUntil < Infinity) {
      this.saved = undefined;
      this.savedUntil = Infinity;
    }
    const conn = new Conn(id, player, meta, client?.protocol ?? saved.protocol);
    conn.network = network;
    conn.data = saved.data;
    conn.restoredUntil = this.ctx.now() + WOKEN_WAIT + PRESENCE_GRACE;
    conn.viewTick = conn.reckonTick = this.tick;
    this.conns.set(id, conn);
    // Its first update sends its private state, which open() makes for an ordinary join.
    this.privateRec(player);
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
    const players: (HandoffPlayer & { data?: unknown })[] = [];
    let body: string;
    try {
      if (!opts || typeof opts.to !== "object" || opts.to === null) throw new TypeError("room.handoff: to must be an object");
      const { type, meta, room, create } = opts.to;
      if (room === undefined || type !== undefined) {
        if (typeof type !== "string" || !isRoomTypeName(type)) throw new TypeError("room.handoff: to.type must name a room type of the build, such as \"match\"");
      }
      if (meta !== undefined && (typeof meta !== "object" || meta === null || Array.isArray(meta))) throw new TypeError("room.handoff: to.meta must be an object");
      if (create !== undefined && typeof create !== "boolean") throw new TypeError("room.handoff: to.create must be a boolean");
      if (room === undefined) {
        if (create !== undefined) throw new TypeError("room.handoff: to.create needs to.room, the room to create");
      } else {
        if (typeof room !== "string" || !ROOM_ID.test(room)) throw new TypeError("room.handoff: to.room must be a room ID, 1 to 64 characters of A-Z, a-z, 0-9, _ and -");
        if (opts.to.quickJoin || meta !== undefined) throw new TypeError("room.handoff: to.room names the room, so it takes neither quickJoin nor meta");
        if (create === true && type === undefined) throw new TypeError("room.handoff: to.create needs to.type, the type to create the room as");
      }
      for (const p of opts.players) {
        const player = typeof p === "string" ? p : p.player;
        if (isBot(player)) throw new TypeError(`room.handoff: ${player} is a bot; a handoff moves people, and only a lobby brings bots`);
        const conn = conns.find((c) => c.player === player);
        if (!conn) throw new Error(`room.handoff: ${player} isn't connected to the room`);
        // A connection is a person without data: its own `data` is the room's scratch space.
        const data = typeof p === "string" || p instanceof Conn ? undefined : handoffData(player, p.data);
        const named = players.find((q) => q.id === player);
        if (named) {
          if (data !== undefined) named.data = data;
          continue;
        }
        const entry = this.presence.get(player);
        players.push({ id: player, name: entry?.name ?? "", status: entry?.status ?? null, ...(data === undefined ? {} : { data }) });
      }
      if (players.length === 0) throw new RangeError("room.handoff: players names nobody");
      const to = {
        ...(type === undefined ? {} : { type }),
        ...(opts.to.quickJoin ? { quickJoin: true } : {}),
        ...(meta ? { meta } : {}),
        ...(room === undefined ? {} : { room }),
        ...(create === undefined ? {} : { create }),
      };
      body = JSON.stringify({ players, bots: [], to, stay: opts.stay === true });
    } catch (e) {
      return Promise.reject(e);
    }
    return this.ctx.handoff(body).then((reply) => {
      if ("error" in reply) throw new HandoffFailed(reply.error, reply.players);
      return reply;
    });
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
          rec.owner = rec.flushedOwner = e.owner;
        }
        this.entities.insert(rec);
      } catch (err) {
        throw new Error(`room state doesn't fit this build's declarations; add a migration: ${(err as Error).message}`);
      }
      if (this.def.interest && !k.hidden) this.staleKeys.add(rec);
      if (this.audiences && k.restricted) this.staleAudience.add(rec);
    }
    this.entities.nextId = Math.max(this.entities.nextId, data.nextId);
    for (const b of data.bans ?? []) this.banned.set(b.player, b);
    for (const m of data.mutes ?? []) this.muted.set(m.player, m);
    this.bots.restore(data.bots ?? [], data.nextBot ?? 1, data.fill);
    // So the first flush doesn't send leaves for what was left out, which no client holds.
    if (!this.def.interest) this.fitVisible();
    // Measured before onWake, so its writes are held to what the room really holds. Pruning
    // waits for start(), which knows the connections held through a sleep.
    this.stateBytes = this.encode().length;
  }

  /** Drops the private state of players gone longer than the room's privateRetention. */
  private prunePrivate(): void {
    const retention = this.def.privateRetention ?? PRIVATE_RETENTION;
    const now = this.ctx.wall();
    const connected = new Set([...this.conns.values()].map((c) => c.player));
    for (const b of this.bots) connected.add(b.player);
    // A connection held through a sleep stayed open, however long the room slept.
    for (const player of this.saved?.keys() ?? []) connected.add(player);
    for (const player of this.privates.keys()) {
      if (connected.has(player)) this.seen.set(player, now);
      else if (retention !== "forever" && now - (this.seen.get(player) ?? now) > retention) {
        this.stateBytes -= this.privates.get(player)!.size + privateOverhead(player);
        this.privates.delete(player);
        this.seen.delete(player);
      }
    }
  }

  /**
   * Drops expired private state, then encodes the whole room state, with its presence and
   * connections for a sleep. Throws RoomStopError when it's over the limit.
   */
  base(sleep = false): Uint8Array {
    this.prunePrivate();
    return this.encode(sleep);
  }

  /** base() without dropping expired private state first. */
  private encode(sleep = false): Uint8Array {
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
      this.alarm,
      sleep ? this.sleeping() : undefined,
      this.bots.level,
      [...this.alarmSet].flatMap(([name, a]) => (name === "" ? [] : [{ name, at: a.at }])),
    );
    // Writes that would grow room state past its limit throw, so only growth they don't check,
    // such as a migration, takes it over; an eighth over is as far as it may go.
    if (out.length > overLimitCeiling(this.maxRoomState)) {
      throw new RoomStopError(`room state is ${(out.length / MB).toFixed(1)} MB, more than an eighth past the limit of ${this.maxRoomState / MB} MB`);
    }
    this.stateBytes = out.length;
    return out;
  }

  /**
   * Logs the people whose presence started or ended since the last batch, so a room that
   * restarts after a crash knows who it never ran onPlayerLeave for.
   */
  private logPresence(store: LogOp[]): void {
    // People a crash left present stay so until they leave, should the room crash again first.
    const now = new Set(this.ownersBack?.present);
    for (const e of this.presence) if (!isBot(e.player)) now.add(e.player);
    for (const player of now) if (!this.loggedPresent.has(player)) store.push({ present: player });
    for (const player of this.loggedPresent) if (!now.has(player)) store.push({ absent: player });
    this.loggedPresent = now;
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
    // The log starts again after a base, so the next batch says who's present again.
    this.loggedPresent.clear();
    if (this.ownersBack?.present.size || this.presence.players().some((p) => !isBot(p))) {
      this.relogging = true;
      this.changed();
    }
    this.savedAt = this.ctx.wall();
    this.ctx.out({ type: "store-base", room: this.address, base });
  }

  /**
   * Opens a connection. `client` is what the parent knows of its `hello`; without it the client
   * speaks protocol 2. `arrival` is where a handoff brought it from.
   */
  open(id: number, player: string, meta: unknown, client?: ClientHello, arrival?: Arrival, network?: string): void {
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
    conn.network = network;
    if (arrival) conn.handoff = { from: arrival.from, data: arrival.data === null ? null : parseArrivalData(arrival.data) };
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
    // Back after a crash, so their presence ends as anyone's does rather than at the wake's grace.
    this.ownersBack?.present.delete(player);
    const joined = this.contain(ON_JOIN, this.def.onJoin, (e) => {
      const rejected = e instanceof CallRejected;
      if (!rejected) this.logError(conn, "onJoin threw; the connection is closed with 4006", e);
      if (this.conns.get(id) !== conn) return;
      this.conns.delete(id);
      if (conn.reset) {
        conn.undoPresence();
        this.deadline(this.ctx.now());
      } else this.leftPresence(player);
      this.ctx.out({ type: "kick", room: this.address, connection: id, code: CloseCode.Kicked, reason: rejected ? closeReason(e.message) : "" });
    }, conn, this.context);
    if (!joined) {
      if (this.running) this.sendJoin(conn);
      return;
    }
    // A flush before it settles, such as the one presence asked for above, leaves this connection out.
    conn.joining = true;
    void joined.then(() => {
      conn.joining = false;
      if (this.running) this.sendJoin(conn);
    });
  }

  /**
   * Sends a joining connection its full update as soon as onJoin has run, rather than at the
   * next tick, which at a low tick rate is most of a second away. Every other connection gets
   * the changes made since the last flush in the same one, so all of them stay on one ordered
   * stream, and the update carries the tick that last ran.
   */
  private sendJoin(conn: Conn): void {
    if (this.stopped || this.conns.get(conn.id) !== conn || !conn.reset || conn.resumeBy !== undefined || conn.joining) return;
    const start = this.ctx.now();
    const fresh = [...this.conns.values()].filter((c) => c.reset && c.resumeBy === undefined && !c.joining);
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
    if (!conn.presenceUndone) this.leftPresence(conn.player, left ? 0 : PRESENCE_GRACE, left);
    if (hibernating) this.presence.disconnect(conn.player);
    this.track(this.contain(ON_LEAVE, this.def.onLeave, (e) => this.logError(conn, "onLeave threw", e), conn, { ...this.context, left }));
  }

  private track(work: Promise<void> | undefined): void {
    if (!work) return;
    this.unsettled.set(work, this.ctx.now());
    void work.then(() => {
      this.unsettled.delete(work);
      if (this.unsettled.size === 0 && this.sleepDeferred) {
        this.sleepDeferred = false;
        this.deadline(this.ctx.now());
      }
    });
  }

  /**
   * A data facade whose calls count as unsettled from the moment room code makes them, since a
   * call reaches its query only after some awaits of its own, such as a file's hash.
   */
  private tracked<T extends PlayerData | Collection<EntryFile> | Leaderboard>(facade: T): T {
    return new Proxy(facade, {
      get: (target, name) => {
        const value: unknown = Reflect.get(target, name, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const r: unknown = value.apply(target, args);
          if (r instanceof Collection) return this.tracked(r as Collection<EntryFile>);
          if (!(r instanceof Promise)) return r;
          // Room code gets a promise of its own, so one it never handles still rejects unhandled.
          let done!: () => void;
          this.track(new Promise<void>((resolve) => (done = resolve)));
          return r.then(
            (v: unknown) => {
              done();
              return v;
            },
            (e: unknown) => {
              done();
              throw e;
            },
          );
        };
      },
    });
  }

  /**
   * Resolves once no leave hook or data call that began at `since` or later is running, those
   * that start meanwhile too.
   */
  async quiet(since = -Infinity): Promise<void> {
    for (;;) {
      const running = [...this.unsettled].filter(([, began]) => began >= since).map(([work]) => work);
      if (running.length === 0) return;
      await Promise.all(running);
    }
  }

  /** The seats people and bots hold, with those a handoff reserves for people yet to join. */
  private botSeats(): number {
    return this.presence.seats + (this.ctx.now() < this.reservedUntil ? this.reserved.size : 0);
  }

  private leftPresence(player: string, grace = PRESENCE_GRACE, left = false): void {
    for (const c of this.conns.values()) if (c.player === player) return;
    if (left) this.quit.add(player);
    else this.quit.delete(player);
    this.presence.left(player, this.ctx.now() + grace);
    // Marks the player not connected, after any reconnect that's in the same read.
    this.deadline(this.ctx.now());
  }

  /**
   * Closes every connection on the room's side, running onLeave, then onPlayerLeave for every
   * person in presence, before it hibernates. Bots stay, since they're back after the wake, and
   * owners keep what they own: onOwnerLeave waits for the wake's presence grace. Resolves once
   * no leave hook or data call is running, those that began before it too.
   */
  closeAll(): Promise<void> {
    this.leaveSaved();
    for (const id of [...this.conns.keys()]) this.closed(id, true);
    const ended = new Set(this.presence.takeEnded());
    for (const player of ended) this.playerLeft(player);
    // With those a crash left present, who are still present to the room's code.
    const crashed = [...(this.ownersBack?.present ?? [])].filter((p) => !this.presence.get(p));
    this.ownersBack?.present.clear();
    for (const player of new Set([...this.presence.players().filter((p) => !isBot(p)), ...crashed])) if (!ended.has(player)) this.playerLeft(player, "hibernate");
    return this.quiet();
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
      this.track(this.contain(ON_LEAVE, this.def.onLeave, (e) => this.logError(conn, "onLeave threw", e), conn, { ...this.context, left: false }));
    }
  }

  /** The reason is "left" for a player whose last connection closed with `left`, else `otherwise`. */
  private playerLeft(player: string, otherwise: PlayerLeaveReason = "timeout"): void {
    // A player back after its presence ended gets a full update, so a long-lived room's set
    // holds only who's in it.
    this.runPlayers.delete(player);
    const reason = this.quit.delete(player) ? "left" : otherwise;
    const context = { ...this.context, reason, hibernating: reason === "hibernate" };
    this.track(this.contain(ON_PLAYER_LEAVE, this.def.onPlayerLeave, (e) => this.logError(undefined, `onPlayerLeave threw for ${player}`, e), player, context));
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
        if (m.entity !== undefined) {
          this.closeConn(conn, CloseCode.Kicked, "only native rooms take messages to an entity's owner; send a call and forward it");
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
        this.queueWrites(conn, m.writes, m.update);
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
   * sent, so a write that fails a check, or that the room changes, draws a correction. `tagged`
   * is the last state update the writer's client applied: a write sent before the update that
   * carried its entity's latest change of owner is stale and fails. A connection yet to get its
   * first update names one from before this run, as a write held while the room slept does, so
   * its writes go unchecked, as a client of protocol 9's do.
   */
  private queueWrites(conn: Conn, writes: readonly Write[], tagged: number | undefined): void {
    const update = conn.reset ? undefined : tagged;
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
      const stale = update !== undefined && update < rec.ownerAt;
      if (ok && !stale && next.size > 0) this.writes.push({ conn, rec, next, update });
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
    // A connection's writes to one entity go to its handler as one, the later values winning, so
    // writes bunched into one apply can't each claim the time since the last.
    const merged = new Map<string, { conn: Conn; rec: Rec; next: Map<number, unknown> }>();
    for (const { conn, rec, next, update } of writes) {
      if (rec.deleted || rec.owner !== conn.player || (update !== undefined && update < rec.ownerAt)) continue;
      const key = `${conn.id} ${rec.id}`;
      const into = merged.get(key);
      if (into) for (const [i, v] of next) into.next.set(i, v);
      else merged.set(key, { conn, rec, next: new Map(next) });
    }
    const now = this.ctx.now();
    for (const { conn, rec, next } of merged.values()) {
      if (rec.deleted || rec.owner !== conn.player) continue;
      const elapsed = rec.lastWrite?.by === conn.id ? now - rec.lastWrite.at : undefined;
      let apply: Record<string, unknown> | undefined = {};
      for (const [i, v] of next) apply[rec.kind.fields[i]!.name] = v;
      const name = rec.kind.name;
      // The room bounds a status with presence.set, so no write handler sees one.
      const handler = rec.kind !== this.schema.presence && this.def.writes && Object.hasOwn(this.def.writes, name) ? this.def.writes[name] : undefined;
      if (handler) {
        try {
          apply = handler(apply, { ...this.context, connection: conn, entity: rec.object, elapsed });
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
        rec.checkWrite(fields);
        this.writeChecked = true;
        try {
          for (const [i, v] of fields) rec.set(i, v);
        } finally {
          this.writeChecked = false;
        }
        if (handler) rec.lastWrite = { at: now, by: conn.id };
      } catch (e) {
        const what = handler ? `the ${name} write handler returned values that don't fit` : `the ${name} write doesn't fit`;
        this.logError(conn, `${what} the entity or room state; the write was rejected`, e);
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
    if (this.view && !this.viewDirty) {
      this.viewDirty = true;
      this.deadline(Math.max(this.ctx.now(), this.viewDue()));
    }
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
    if (!this.alarmRunning && this.earliestAlarm !== 0) {
      if (this.alarmWake.size > 0) soon(now);
      if (this.alarmRetries.size === 0) soon(this.monotonic(this.earliestAlarm));
      else for (const [name, a] of this.alarmSet) soon(this.monotonic(this.alarmRetries.get(name)?.at ?? a.at));
    }
    if (this.bots.filling) {
      if (this.bots.due()) soon(now);
      else if (this.bots.fillFrom > now) soon(this.bots.fillFrom);
      if (this.reserved.size > 0 && this.reservedUntil > now) soon(this.reservedUntil);
    }
    // A sleep already due but held back is asked again by what held it: a call answered, onAlarm done, a grace over.
    const after = this.def.sleep?.after;
    if (after !== undefined && this.lastActive + after > now) soon(this.lastActive + after);
    if (this.viewDirty) soon(Math.max(now, this.viewDue()));
    return at;
  }

  /** When the view may next run, by the monotonic clock, which may be past. */
  private viewDue(): number {
    return this.viewAt + VIEW_INTERVAL + this.viewBackoff;
  }

  /** Runs the view and writes it when it differs from what was last written, one write at a time. */
  private publishView(): void {
    this.viewDirty = false;
    this.viewAt = this.ctx.now();
    if (this.viewWrite) {
      // What changed meanwhile is written once the write in flight is done.
      this.viewDirty = true;
      return;
    }
    const write = this.viewOperation();
    if (!write || write.json === this.viewWritten) return;
    const sent = this.ctx.query(write.op).then(
      () => {
        this.viewWritten = write.json;
        this.viewBackoff = 0;
        this.viewFailure = undefined;
      },
      (e: unknown) => {
        // Whatever the refusal, the view is tried again, so a finished game's null isn't lost,
        // but no sooner than the backoff, so one the data service will never take costs little.
        this.viewBackoff = Math.min(Math.max(this.viewBackoff * 2, VIEW_INTERVAL), MAX_VIEW_BACKOFF);
        this.viewDirty = true;
        this.deadline(Math.max(this.ctx.now(), this.viewDue()));
        this.viewFailed(e);
      },
    );
    this.viewWrite = sent.finally(() => (this.viewWrite = undefined));
    this.track(this.viewWrite);
  }

  /**
   * Writes the view as the room hibernates, when it differs from what was written. Nothing waits
   * for it: the room leaves its room host before the reply, but the write goes on. With a write
   * still in flight it sends nothing, since the two could land in either order; the next wake
   * writes the view.
   */
  lastView(): void {
    if (!this.view || this.stopped || this.viewWrite) return;
    const write = this.viewOperation();
    if (!write || write.json === this.viewWritten) return;
    // The room host gives up on the reply as the room leaves, which isn't the write failing.
    this.ctx.query(write.op).catch(() => {});
  }

  /** The data operation that writes what the view returns now, and its JSON; undefined when there's none to send. */
  private viewOperation(): { op: DataOp; json: string } | undefined {
    const collection = this.ctx.views;
    if (collection === undefined) {
      if (!unflaggedLogged) this.viewFailed(new Error("the project's data.collections flags no collection with views: true"), "the room has a view but nowhere to publish it");
      unflaggedLogged = true;
      return undefined;
    }
    let v: unknown;
    try {
      v = this.view!(this.context);
    } catch (e) {
      this.viewFailed(e, "view threw");
      return undefined;
    }
    let op: DataOp;
    if (v === null || v === undefined) {
      op = { op: "entry.delete", collection, id: this.id };
    } else {
      const fields = ["value", "meta", "score", "owner"];
      const other = typeof v === "object" && !Array.isArray(v) && !(v instanceof Promise) ? Object.keys(v).find((k) => !fields.includes(k)) : "";
      if (other !== undefined) {
        const what = other === "" ? "something else" : `a field ${JSON.stringify(other)}`;
        this.viewFailed(new Error(`view returned ${what}; it returns { value, meta, score, owner } synchronously, or null for no entry`), "view");
        return undefined;
      }
      const { value = null, meta, score, owner } = v as RoomView;
      op = { op: "entry.put", collection, id: this.id, ...encodeDataValue(value), meta, score, owner };
    }
    try {
      return { op, json: JSON.stringify(op) };
    } catch (e) {
      this.viewFailed(e, "view returned a value that isn't JSON");
      return undefined;
    }
  }

  private viewFailed(e: unknown, what = "the data service refused the room's view"): void {
    if (this.aborter.signal.aborted) return;
    const message = `${what}; the view wasn't written`;
    const key = `${message} ${describe(e)}`;
    if (key === this.viewFailure) return;
    this.viewFailure = key;
    this.logError(undefined, message, e);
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
      for (const player of back.present) {
        if (this.presence.get(player)) continue;
        this.playerLeft(player);
        this.ownerLeft(player);
        back.owners.delete(player);
      }
      // The next batch logs that they left.
      if (back.present.size > 0) this.changed();
      for (const player of back.owners) if (!this.presence.get(player)) this.ownerLeft(player);
    }
    if (this.stopped) return;
    this.bots.top();
    if (this.stopped) return;
    this.checkAlarm();
    if (this.stopped) return;
    if (this.def.voice && !this.ticks) this.sendPeers();
    // The same sum nextWake asks to be woken at: the difference can round below BASE_INTERVAL
    // when the sum rounds to now, and then housekeeping would find the base never due.
    if (this.storedSinceBase && start >= this.lastBaseAt + BASE_INTERVAL) this.emitBase();
    if (this.stopped) return;
    if (this.viewDirty && start >= this.viewDue()) this.publishView();
    if (!this.ticks && !this.flushPending) this.afterFlush();
    this.wakeAt = Math.min(this.wakeAt, this.nextWake());
    this.profile.add(TIMERS, start, this.ctx.now());
  }

  /** Runs the flush a room without ticks asked for. Returns whether it flushed. */
  flushNow(): boolean {
    if (!this.flushPending || this.stopped) return false;
    const start = this.ctx.now();
    this.bots.sync();
    this.flushPending = false;
    try {
      // Interest functions are room code too.
      this.flush();
    } catch (e) {
      this.fail(e);
      return false;
    }
    this.profile.add(FLUSH, start, this.ctx.now());
    this.afterFlush();
    return true;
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
      /** The connection and sequence number of each player's input that runs. */
      const from = new Map<string, { conn: Conn; seq: number }>();
      for (const conn of this.conns.values()) {
        const next = conn.inputs.get(this.tick);
        conn.input = next?.input;
        if (!next) continue;
        conn.inputs.delete(this.tick);
        inputs.set(conn.player, next.input);
        from.set(conn.player, { conn, seq: next.seq });
        conn.viewTick = this.clampView(next.view);
        conn.reckonTick = this.tick - 2 + next.reckon;
        this.acknowledge(conn, next.seq);
        if (conn.ackAfter > conn.acked) this.acknowledge(conn, conn.ackAfter);
      }
      this.entities.emitted = this.emitted;
      this.entities.step({
        inputs,
        // A bot's input has no connection to tell.
        created: (rec, by, n) => {
          const f = from.get(by);
          if (f) this.spawned.push({ conn: f.conn, seq: f.seq, rec, n });
        },
      });
      try {
        stepper.step(this.entities, inputs, dt, this.tick);
      } catch (e) {
        this.fail(e);
        return;
      } finally {
        this.entities.emitted = undefined;
        this.entities.step(undefined);
      }
      if (this.heard.length > 0 && !this.hear(from)) return;
      if (this.held.length > 0) this.holdInputs(inputs);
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

  /**
   * Runs the room definition's handlers for the events this tick's step emitted, in the order
   * emitted. The room steps each tick once, so each event is heard once. Returns false once one
   * stopped the room.
   */
  private hear(from: ReadonlyMap<string, { conn: Conn }>): boolean {
    const heard = this.heard;
    this.heard = [];
    for (const { handler, values, by } of heard) {
      const connection = from.get(by)?.conn ?? [...this.conns.values()].find((c) => c.player === by);
      if (!this.run(handler, values, { ...this.context, player: by, connection })) return false;
    }
    return true;
  }

  /**
   * Notes the held fields of each input that ran, for a schema that declares `held`, and a `held`
   * op for each player whose held fields changed. A player with no input this tick keeps what was
   * held, as a late input would otherwise show them stopping for a tick.
   */
  private holdInputs(inputs: ReadonlyMap<string, unknown>): void {
    const kind = this.schema.input!;
    for (const [player, input] of inputs) {
      const values = this.held.map((i) => (input as Record<string, unknown>)[kind.fields[i]!.name]);
      const op = encodeHeld(this.schema, player, values);
      const was = this.heldInputs.get(player);
      if (was && sameBytes(was, op)) continue;
      this.heldInputs.set(player, op);
      this.heldOps.push(op);
    }
  }

  /** Room state's records, for @irtio/testing's checks, which copy only the records that changed. */
  records(): { shared: Rec; privates: ReadonlyMap<string, Rec>; entities: Iterable<Rec> } {
    return { shared: this.shared, privates: this.privates, entities: this.entities.recs() };
  }

  /** @internal The IDs of the entities a room without interest left out of every connection at the last flush. */
  leftOutIds(): ReadonlySet<number> {
    return new Set([...this.leftOut].map((rec) => rec.id));
  }

  /**
   * The room as the inspector in `irt dev` shows it: connections, shared and private state, and
   * entities with owners. With `bytes` false, a bytes field is its length, as `"<n bytes>"`.
   */
  inspect(opts: { bytes?: boolean } = {}): RoomInspection {
    const values = (rec: Rec) => plain(rec, opts.bytes !== false);
    const kinds = new Map<string, { kind: string; count: number; bytes: number }>();
    for (const rec of this.entities.recs()) {
      const k = kinds.get(rec.kind.name) ?? { kind: rec.kind.name, count: 0, bytes: 0 };
      k.count++;
      k.bytes += encodedSize(rec.kind, rec.values);
      kinds.set(rec.kind.name, k);
    }
    return {
      tick: this.tick,
      tickRate: this.tickRate,
      connections: [...this.conns.values()].map((c) => ({ id: c.id, player: c.player, meta: c.meta })),
      state: values(this.shared),
      private: Object.fromEntries([...this.privates].map(([player, rec]) => [player, values(rec)])),
      entities: [...this.entities.recs()].map((r) => ({ id: r.id, kind: r.kind.name, owner: r.owner ?? null, hidden: r.kind.hidden, values: values(r) })),
      kinds: [...kinds.values()].sort((a, b) => b.bytes - a.bytes),
      maxRoomState: this.maxRoomState,
      trace: this.trace ?? [],
    };
  }

  /** Whether the next flush's store-append will carry anything: the sets it turns into store ops. */
  private storeChanged(): boolean {
    const stored = (rec: Rec) => rec.kind !== this.schema.presence;
    if (this.ownerMoved.size > 0 || this.roomOps.length > 0) return true;
    for (const rec of this.deletedRecs) if (stored(rec)) return true;
    for (const rec of this.created) if (stored(rec)) return true;
    for (const rec of this.dirtyRecs) if (stored(rec)) return true;
    return false;
  }

  /**
   * Whether nothing changed since the last tick but the joins themselves: presence, and the
   * joining players' private state. Then only the joining connections need an update.
   */
  private onlyJoined(fresh: readonly Conn[]): boolean {
    if (this.deletedRecs.size > 0 || this.ownerMoved.size > 0) return false;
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
    this.deletedRecs.clear();
    if (!betweenTicks) this.written.clear();
    this.ownerMoved.clear();
    this.ownersBefore.clear();
    this.copiesBefore.clear();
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
    this.interestMs = this.storeMs = this.assembleMs = this.packMs = this.sendMs = 0;
    this.flushOps(betweenTicks, joinOnly);
    // The flush's parts run in pieces through it. Added as spans laid end to end at its end, with
    // interest inside assemble, they still fall inside the flush, which is all the profiler needs
    // to keep each out of the own time of the phase around it.
    const end = this.ctx.now();
    let at = end - this.storeMs - this.assembleMs - this.packMs - this.sendMs;
    this.profile.add(STORE, at, (at += this.storeMs));
    if (this.def.interest) this.profile.add(INTEREST, at, at + this.interestMs);
    this.profile.add(ASSEMBLE, at, (at += this.assembleMs));
    this.profile.add(PACK, at, (at += this.packMs));
    this.profile.add(SEND, at, end);
  }

  private flushOps(betweenTicks: boolean, joinOnly: boolean): void {
    const storeFrom = this.ctx.now();
    this.update++;
    for (const rec of this.created) {
      rec.changedAt = rec.ownerAt = this.update;
      rec.flushedOwner = rec.owner;
    }
    for (const rec of this.dirtyRecs) rec.changedAt = this.update;
    for (const rec of this.ownerMoved) {
      rec.changedAt = this.update;
      // An owner that came back between two updates moves nothing: its client never saw it go.
      if (rec.owner === rec.flushedOwner) continue;
      rec.ownerAt = this.update;
      rec.flushedOwner = rec.owner;
    }
    // An entity of a kind with restricted fields goes to the connections with access with them,
    // and to the rest without: the defaults in an enter, and left out of a change.
    const enters = new Map<Rec, Uint8Array>();
    const enterOf = (rec: Rec) => {
      let op = enters.get(rec);
      if (!op) enters.set(rec, (op = encodeEnter(this.schema, rec.kind, rec.id, rec.values, rec.owner)));
      return op;
    };
    const publicEnters = new Map<Rec, Uint8Array>();
    const publicEnterOf = (rec: Rec) => {
      if (!rec.kind.restricted) return enterOf(rec);
      let op = publicEnters.get(rec);
      if (!op) publicEnters.set(rec, (op = encodeEnter(this.schema, rec.kind, rec.id, publicValues(rec), rec.owner)));
      return op;
    };
    const enterFor = (conn: Conn, rec: Rec) => (this.hasAccess(conn, rec) ? enterOf(rec) : publicEnterOf(rec));
    const changes = new Map<Rec, Uint8Array>();
    const publicChanges = new Map<Rec, Uint8Array | undefined>();
    const changeFor = (conn: Conn, rec: Rec) => (this.hasAccess(conn, rec) ? changes.get(rec) : publicChanges.get(rec));
    // Sent per connection rather than broadcast, since the bytes for connections with access
    // differ from everyone else's. Without audiences only an owner has access.
    const perConn = (rec: Rec) => rec.kind.restricted && (rec.owner !== undefined || this.audiences !== undefined);
    // A connection that gains access is sent the restricted fields' values, and one that loses
    // it their defaults; each is encoded once and shared.
    const gainedOps = new Map<Rec, Uint8Array>();
    const gainedOf = (rec: Rec) => {
      let op = gainedOps.get(rec);
      if (!op) gainedOps.set(rec, (op = encodeChange(rec.kind, rec.id, rec.kind.fields.flatMap((f, i) => (f.restricted ? [{ field: i, value: rec.values[i] }] : [])))));
      return op;
    };
    const lostOps = new Map<Rec, Uint8Array>();
    const lostOf = (rec: Rec) => {
      let op = lostOps.get(rec);
      if (!op) {
        const defaults = defaultsOf(rec.kind);
        lostOps.set(rec, (op = encodeChange(rec.kind, rec.id, rec.kind.fields.flatMap((f, i) => (f.restricted ? [{ field: i, value: defaults[i] }] : [])))));
      }
      return op;
    };
    const store: LogOp[] = [];
    // Presence is who's connected now, so it isn't room state.
    for (const rec of this.deletedRecs) if (rec.kind !== this.schema.presence) store.push({ op: encodeLeave(rec.id) });
    for (const rec of this.created) if (rec.kind !== this.schema.presence) store.push({ op: enterOf(rec) });
    for (const rec of this.dirtyRecs) {
      if (this.created.has(rec)) continue;
      const all = rec.fieldChanges();
      const op = encodeChange(rec.kind, rec.id, all);
      changes.set(rec, op);
      if (rec.kind.restricted) {
        const shown = all.filter((c) => !rec.kind.fields[c.field]!.restricted);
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
    this.logPresence(store);
    // Presence logged again after a base, alone, is neither activity that keeps the room from
    // sleeping nor a log that owes a base, or an idle room would do both every BASE_INTERVAL.
    const relog = this.relogging && store.every((o) => "present" in o || "absent" in o);
    this.relogging = false;
    // Audience keys are worked out for the update, so their time is assemble's.
    let audienceMs = 0;
    let keysBefore = new Map<Rec, AudienceKey[] | undefined>();
    if (this.audiences) {
      const from = this.ctx.now();
      keysBefore = this.updateAudienceKeys(changes);
      audienceMs = this.ctx.now() - from;
    }
    // A client ignores changes to writable fields of an entity it owns, so the connections of a
    // player that owned an entity before this flush get its owner op before any change to it.
    // Then the room's values of the writable fields this flush doesn't send whole, over a write
    // the room refused or hasn't received yet, since patches would land on the client's value;
    // restricted ones only to a connection that keeps access.
    const released = new Map<string, Rec[]>();
    const releasedOps = (conn: Conn, rec: Rec) => {
      const access = this.hasAccess(conn, rec);
      const fields = rec.kind.fields.flatMap((f, i) => (f.writable && rec.changes.get(i) !== true && (access || !f.restricted) ? [{ field: i, value: rec.values[i] }] : []));
      return fields.length > 0 ? [owners.get(rec)!, encodeChange(rec.kind, rec.id, fields)] : [owners.get(rec)!];
    };
    for (const [rec, before] of this.ownersBefore) {
      if (before === undefined || before === rec.owner) continue;
      const list = released.get(before);
      if (list) list.push(rec);
      else released.set(before, [rec]);
    }
    /**
     * How `conn`'s access to the restricted fields of the entities it holds both before this
     * flush and after it, as `kept` says, changed since the last: `gained` and `lost` are the ops
     * for them. `before` is the audience keys `conn` held before; when they changed, every
     * entity in `held` is checked.
     */
    const accessOf = (conn: Conn, before: ReadonlySet<AudienceKey>, held: Iterable<Rec>, kept: (rec: Rec) => boolean) => {
      const out = { gained: [] as Uint8Array[], lost: [] as Uint8Array[] };
      const check = (rec: Rec) => {
        if (!rec.kind.restricted || !kept(rec)) return;
        const owner = this.ownersBefore.has(rec) ? this.ownersBefore.get(rec) : rec.owner;
        const had = owner === conn.player || shares(keysBefore.has(rec) ? keysBefore.get(rec) : this.audienceKeys.get(rec), before);
        const has = this.hasAccess(conn, rec);
        if (has && !had) out.gained.push(gainedOf(rec));
        else if (had && !has) out.lost.push(lostOf(rec));
      };
      if (!sameKeys(before, conn.audience)) for (const rec of held) check(rec);
      else {
        for (const rec of keysBefore.keys()) check(rec);
        for (const rec of this.ownerMoved) if (!keysBefore.has(rec)) check(rec);
      }
      return out;
    };
    // Before the tick's state updates and acks, on the same socket, so whatever a client sees of
    // the tick the host daemon already holds when a room host dies mid-tick.
    if (store.length > 0) {
      this.savedAt = this.ctx.wall();
      const active = this.lastActive;
      this.ctx.out({ type: "store-append", room: this.address, batch: encodeBatch(this.savedAt, this.tick, this.entities.nextId, store) });
      if (relog) this.lastActive = active;
      else if (!this.storedSinceBase) {
        this.storedSinceBase = true;
        this.deadline(this.lastBaseAt + BASE_INTERVAL);
      }
    }
    // From here to the peers, the flush assembles each connection's update, apart from the time
    // it spends packing and sending, which those count.
    const assembleFrom = this.ctx.now();
    this.storeMs = assembleFrom - storeFrom - audienceMs;
    const corrections = this.corrections(betweenTicks);
    // Ahead of the update, so a client knows which of its writes the corrections in it saw, and
    // keeps what it wrote since.
    const wroteFrom = this.ctx.now();
    for (const conn of this.conns.values()) {
      if (conn.wroteSeq === conn.wroteSent || conn.resumeBy !== undefined) continue;
      conn.wroteSent = conn.wroteSeq;
      this.ctx.out({ type: "send", room: this.address, connection: conn.id, flags: 0, payload: encodeServer({ type: "wrote", seq: conn.wroteSeq }) });
    }
    this.sendMs += this.ctx.now() - wroteFrom;
    // Events go with corrections, to every connection of their player and no one else.
    for (const [player, ops] of this.events) {
      const list = corrections.get(player);
      const events = ops.map((op) => ({ op }));
      if (list) list.push(...events);
      else corrections.set(player, events);
    }
    this.events.clear();
    // Each to the connection whose input made it alone, whether or not it sees the entity. One
    // deleted before the flush never reached any state, and a connection gone or older than
    // SPAWN_PROTOCOL gets none.
    const spawns = new Map<Conn, Uint8Array[]>();
    for (const s of this.spawned) {
      if (s.rec.deleted || s.conn.protocol < SPAWN_PROTOCOL || this.conns.get(s.conn.id) !== s.conn) continue;
      const op = encodeSpawn(s.rec.id, s.seq, s.rec.kindIndex, s.n);
      const list = spawns.get(s.conn);
      if (list) list.push(op);
      else spawns.set(s.conn, [op]);
    }
    this.spawned = [];
    // A player with no connection left and no bot holds nothing.
    for (const player of this.heldInputs.keys()) {
      if (this.bots.get(player) || [...this.conns.values()].some((c) => c.player === player)) continue;
      this.heldInputs.delete(player);
      this.heldOps.push(encodeHeld(this.schema, player, undefined));
    }
    const heldOps = this.heldOps;
    this.heldOps = [];

    const privateChange = (conn: Conn) => {
      const rec = this.privates.get(conn.player);
      return rec ? changes.get(rec) : undefined;
    };
    // A connection waiting for its client's resume gets nothing until it arrives.
    const conns = [...this.conns.values()].filter((c) => c.resumeBy === undefined);
    const fresh = conns.filter((c) => c.reset && !c.joining);
    /** A joining connection's first update: everything, or after a resume what the client doesn't hold or that changed. */
    const firstUpdate = (conn: Conn, visible: Iterable<Rec>): Uint8Array[] => {
      const ops = [enterOf(this.shared), enterOf(this.privates.get(conn.player)!), ...this.heldInputs.values()];
      const from = conn.resumeFrom;
      if (!from) {
        for (const rec of visible) ops.push(enterFor(conn, rec));
        return ops;
      }
      const seen = new Set<number>();
      for (const rec of visible) {
        seen.add(rec.id);
        const mine = rec.owner === conn.player;
        // With audiences, access can change without the entity changing, so the client may hold
        // restricted fields it no longer has access to, or defaults where it now has.
        const access = this.audiences !== undefined && rec.kind.restricted;
        if (!from.held.has(rec.id) || rec.changedAt > from.update || mine || access) ops.push(enterFor(conn, rec));
      }
      for (const id of from.held) if (!seen.has(id)) ops.push(encodeLeave(id));
      return ops;
    };
    const pack = (reset: boolean, ops: Uint8Array[]) => {
      const start = this.ctx.now();
      const parts = packParts(this.update, this.tick, this.address.generation, reset, ops);
      this.packMs += this.ctx.now() - start;
      return parts;
    };
    const sendFirst = (conn: Conn, ops: Uint8Array[]) => {
      const parts = pack(true, ops);
      if (conn.resumeFrom) parts[0]![0] = (parts[0]![0]! & ~PART_RESET) | PART_RESUME;
      conn.resumeFrom = undefined;
      this.sendParts(conn, parts);
      this.runPlayers.add(conn.player);
    };

    // With seesPresence, each connection's presence is its own, kept in conn.visible. Without it,
    // presence goes to every connection in the broadcast.
    const filtered = this.def.seesPresence !== undefined;
    // A client opened but not yet sent its first update ignores a broadcast.
    const broadcast = (common: Uint8Array[]) => this.sendParts(undefined, pack(false, common));
    const sendOwn = (conn: Conn, ops: Uint8Array[], common: Uint8Array[]) => {
      const parts = pack(false, ops);
      // The broadcast that follows ends this connection's update for the tick.
      if (common.length > 0) parts[parts.length - 1]![0]! &= ~PART_END;
      this.sendParts(conn, parts);
    };

    if (!this.def.interest) {
      const common: Uint8Array[] = [];
      const toAll = (rec: Rec) => !rec.kind.hidden && !(filtered && rec.kind === this.schema.presence);
      const createdPerConn: Rec[] = [];
      const changedPerConn: Rec[] = [];
      for (const rec of this.deletedRecs) if (!this.leftOut.delete(rec) && toAll(rec)) common.push(encodeLeave(rec.id));
      const fit = this.fitVisible();
      for (const rec of fit.left) common.push(encodeLeave(rec.id));
      const entered = new Set(fit.entered);
      for (const rec of [...this.created, ...entered]) {
        if (!toAll(rec) || this.leftOut.has(rec)) continue;
        if (perConn(rec)) createdPerConn.push(rec);
        else common.push(publicEnterOf(rec));
      }
      for (const rec of changes.keys()) {
        if (rec.privateTo !== undefined || !toAll(rec) || this.leftOut.has(rec) || entered.has(rec)) continue;
        if (perConn(rec)) changedPerConn.push(rec);
        else {
          const op = publicChanges.has(rec) ? publicChanges.get(rec) : changes.get(rec);
          if (op) common.push(op);
        }
      }
      // After the changes, so a client applies a tick's changes before it takes ownership.
      for (const [rec, op] of owners) if (!this.leftOut.has(rec) && !entered.has(rec)) common.push(op);
      common.push(...heldOps);
      const kept = (rec: Rec) => !rec.deleted && !rec.kind.hidden && !this.created.has(rec) && !this.leftOut.has(rec) && !entered.has(rec);
      for (const conn of conns) {
        if (conn.reset) continue;
        const access = accessOf(conn, this.resubscribe(conn), this.entities.recs(), kept);
        const own: Uint8Array[] = [];
        for (const rec of released.get(conn.player) ?? []) if (kept(rec)) own.push(...releasedOps(conn, rec));
        for (const rec of createdPerConn) own.push(enterFor(conn, rec));
        for (const rec of changedPerConn) {
          const op = changeFor(conn, rec);
          if (op) own.push(op);
        }
        // Changes, so they may come before the broadcast's owner op, which a new owner applies after them.
        own.push(...access.gained, ...access.lost);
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
        for (const c of corrections.get(conn.player) ?? []) if (!c.rec || !this.leftOut.has(c.rec)) own.push(c.op);
        own.push(...(spawns.get(conn) ?? []));
        if (own.length > 0) sendOwn(conn, own, common);
      }
      if (common.length > 0) broadcast(common);
      for (const conn of fresh) {
        this.resubscribe(conn);
        const presence = [...this.presence.recs()].filter((rec) => this.seesPresence(conn, rec));
        const visible = [...this.entities.recs()].filter((rec) => !rec.kind.hidden && !this.leftOut.has(rec)).concat(presence);
        conn.visible = new Set(presence);
        sendFirst(conn, firstUpdate(conn, visible));
        conn.reset = false;
      }
    } else {
      this.updateIndex(changes);
      const presenceKind = this.schema.presence;
      // Presence has no restricted fields, so every connection gets the same ops for it.
      const common: Uint8Array[] = [];
      if (!filtered) {
        for (const rec of this.deletedRecs) if (rec.kind === presenceKind) common.push(encodeLeave(rec.id));
        for (const rec of this.created) if (rec.kind === presenceKind) common.push(enterOf(rec));
        for (const [rec, op] of changes) if (rec.kind === presenceKind) common.push(op);
      }
      common.push(...heldOps);
      for (const conn of conns) {
        if (conn.reset) continue;
        // After a join alone, the others keep their views and audiences until the next flush.
        const before = joinOnly ? conn.audience : this.resubscribe(conn);
        const visible = joinOnly ? conn.visible : this.visibleFor(conn);
        const kept = (rec: Rec) => visible.has(rec) && conn.visible.has(rec);
        const access = accessOf(conn, before, conn.visible, kept);
        const ops: Uint8Array[] = [];
        if (!joinOnly) {
          for (const rec of conn.visible) if (!visible.has(rec)) ops.push(encodeLeave(rec.id));
          for (const rec of visible) if (!conn.visible.has(rec)) ops.push(enterFor(conn, rec));
        }
        const sentOwner = new Set((released.get(conn.player) ?? []).filter(kept));
        for (const rec of sentOwner) ops.push(...releasedOps(conn, rec));
        const shared = changes.get(this.shared);
        if (shared) ops.push(shared);
        const priv = privateChange(conn);
        if (priv) ops.push(priv);
        // Private state and presence are never in the view, and their corrections always go.
        for (const c of corrections.get(conn.player) ?? []) if (!c.rec || c.rec.id < FIRST_ENTITY_ID || c.rec.kind === presenceKind || visible.has(c.rec)) ops.push(c.op);
        ops.push(...(spawns.get(conn) ?? []));
        // Walks the smaller of the tick's changes and the connection's view: a tick often
        // changes few of the entities a connection sees, and in a big world many it doesn't.
        for (const rec of changes.size < visible.size ? changes.keys() : visible) {
          if (!kept(rec)) continue;
          const op = changeFor(conn, rec);
          if (op) ops.push(op);
        }
        // Before the owner ops, so a new owner applies them before it owns the entity.
        ops.push(...access.gained, ...access.lost);
        for (const rec of owners.size < visible.size ? owners.keys() : visible) {
          const op = kept(rec) && !sentOwner.has(rec) ? owners.get(rec) : undefined;
          if (op) ops.push(op);
        }
        if (ops.length > 0) sendOwn(conn, ops, common);
        conn.visible = visible;
      }
      if (common.length > 0) broadcast(common);
      // After the broadcast, which a joining client ignores, so it gets presence once.
      for (const conn of fresh) {
        this.resubscribe(conn);
        const visible = this.visibleFor(conn);
        sendFirst(conn, firstUpdate(conn, filtered ? visible : [...visible, ...this.presence.recs()]));
        conn.reset = false;
        conn.visible = visible;
      }
      if (!joinOnly && conns.length > 0 && !this.cappedNow) this.overVisible = false;
      this.cappedNow = false;
    }
    this.assembleMs = this.ctx.now() - this.packMs - this.sendMs - assembleFrom + audienceMs;

    if (this.def.voice) this.sendPeers();
    const acksFrom = this.ctx.now();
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
    this.sendMs += this.ctx.now() - acksFrom;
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
  private corrections(betweenTicks: boolean): Map<string, { rec?: Rec; op: Uint8Array }[]> {
    const out = new Map<string, { rec?: Rec; op: Uint8Array }[]>();
    const check = (rec: Rec) => {
      const copy = rec.ownerCopy;
      if (!copy || rec.owner === undefined || rec.deleted || this.created.has(rec) || (this.ownersBefore.has(rec) && this.ownersBefore.get(rec) !== rec.owner)) return;
      const fixes: FieldChange[] = [];
      rec.kind.fields.forEach((f, i) => {
        if (!f.writable || sameValue(f.type, rec.values[i], copy[i])) return;
        fixes.push({ field: i, value: rec.values[i] });
        copy[i] = copyValue(f.type, rec.values[i]);
      });
      if (fixes.length === 0) return;
      let list = out.get(rec.owner);
      if (!list) out.set(rec.owner, (list = []));
      list.push({ rec, op: encodeCorrect(rec.kind, rec.id, fixes) });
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
    const all = () => [...this.entities.recs()].filter((r) => !r.kind.hidden && !this.leftOut.has(r)).map((r) => r.object);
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
      if (now < conn.peersAt + PEERS_INTERVAL) {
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

  /** Sends state update parts to `conn`, or to every connection without it, timing their encoding as `pack` and the rest as `send`. */
  private sendParts(conn: Conn | undefined, parts: Uint8Array[]): void {
    const start = this.ctx.now();
    const payloads = parts.map((part) => encodeServer({ type: "state", part: deflated(part) }));
    const packed = this.ctx.now();
    for (const payload of payloads) {
      if (conn) this.ctx.out({ type: "send", room: this.address, connection: conn.id, flags: 0, payload });
      else this.ctx.out({ type: "broadcast", room: this.address, except: 0, flags: 0, payload });
    }
    this.packMs += packed - start;
    this.sendMs += this.ctx.now() - packed;
  }

  /**
   * Works out the audience keys of the entities of kinds with restricted fields that were
   * created, restored, changed or given to another owner since the last flush. Returns the keys
   * those whose keys changed had before, undefined for one that had none.
   */
  private updateAudienceKeys(changes: Map<Rec, Uint8Array>): Map<Rec, AudienceKey[] | undefined> {
    const before = new Map<Rec, AudienceKey[] | undefined>();
    const stale = this.staleAudience;
    for (const rec of changes.keys()) if (rec.kind.restricted) stale.add(rec);
    for (const rec of this.ownerMoved) if (rec.kind.restricted) stale.add(rec);
    for (const rec of stale) {
      if (rec.deleted) continue;
      const old = this.audienceKeys.get(rec);
      const keys = [...this.audienceKeysOf!(rec.object, this.context)];
      this.audienceKeys.set(rec, keys);
      if (!old || !sameKeys(new Set(old), keys)) before.set(rec, old);
    }
    this.staleAudience = new Set();
    return before;
  }

  /** Works out the audience keys `conn` holds now, returning those it held before. */
  private resubscribe(conn: Conn): ReadonlySet<AudienceKey> {
    const before = conn.audience;
    if (!this.audiences) return before;
    const held = new Set<AudienceKey>();
    for (const key of this.audiences.subscriptionsOf(conn, this.context)) {
      if (held.size >= MAX_KEYS && !held.has(key)) {
        this.overCap(conn, `holds more than ${MAX_KEYS} audience keys; the rest are left out`);
        break;
      }
      held.add(key);
    }
    conn.audience = held;
    return before;
  }

  /** Whether `conn` is sent `rec`'s restricted fields: its player owns the entity, or they share an audience key. */
  private hasAccess(conn: Conn, rec: Rec): boolean {
    return !rec.kind.restricted || rec.owner === conn.player || shares(this.audienceKeys.get(rec), conn.audience);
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
    const keysOf = this.interestKeysOf!;
    for (const rec of this.deletedRecs) this.unindex(rec);
    const stale = this.staleKeys;
    for (const rec of changes.keys()) if (rec.id >= FIRST_ENTITY_ID && rec.kind !== this.schema.presence && !rec.kind.hidden) stale.add(rec);
    for (const rec of stale) {
      if (rec.deleted) continue;
      this.unindex(rec);
      const keys = [...keysOf(rec.object, this.context)];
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
      this.visibleOver(`connection ${conn.id} would see ${visible.size + MAX_VISIBLE - cap} entities with presence`, visible.size - cap);
      visible = underCap(visible, cap, (rec) => rec.owner === conn.player);
      this.cappedNow = true;
    }
    for (const rec of presence) visible.add(rec);
    return visible;
  }

  /**
   * Without interest every connection sees the same entities, so past the cap the same ones are
   * left out of all of them, as `underCap` ranks them with the entities a present player owns
   * kept first. Returns those that come back into view, and those that go out of it and weren't
   * created since the last flush.
   */
  private fitVisible(): { entered: Rec[]; left: Rec[] } {
    // Presence counts toward the cap as with interest, but with seesPresence all of it does, since
    // the entities left out are the same for every connection.
    const cap = MAX_VISIBLE - this.presence.size;
    const none = { entered: [], left: [] };
    const shown = this.entities.count - this.hiddenCount();
    if (this.leftOut.size === 0 && shown <= cap) {
      this.overVisible = false;
      return none;
    }
    // Presence joins and leaves are creations and deletions too, and its end moves owners.
    const moved = this.created.size > 0 || this.deletedRecs.size > 0 || this.ownerMoved.size > 0;
    if (!moved && !this.cutStale) return none;
    this.cutStale = false;
    const all: Rec[] = [];
    for (const rec of this.entities.recs()) if (!rec.kind.hidden) all.push(rec);
    // An owner is present, since presence ending releases what its player owns, so a player's
    // entities stay through the grace of a dropped connection.
    const kept = underCap(all, cap, (rec) => rec.owner !== undefined);
    const entered: Rec[] = [];
    const left: Rec[] = [];
    for (const rec of all) {
      if (kept.has(rec)) {
        if (this.leftOut.delete(rec)) entered.push(rec);
      } else if (!this.leftOut.has(rec)) {
        this.leftOut.add(rec);
        if (!this.created.has(rec)) left.push(rec);
      }
    }
    if (this.leftOut.size === 0) this.overVisible = false;
    else this.visibleOver(`every connection would see ${shown + this.presence.size} entities with presence`, this.leftOut.size);
    return { entered, left };
  }

  /** Logs that the room went over MAX_VISIBLE: once until it goes back under, and at most once a minute. */
  private visibleOver(what: string, out: number): void {
    if (this.overVisible) return;
    this.overVisible = true;
    if (this.ctx.now() - this.overVisibleAt < VISIBLE_LOG_INTERVAL) return;
    this.overVisibleAt = this.ctx.now();
    console.error(JSON.stringify({ level: "error", project: this.project, room: this.id, msg: `${what}, more than ${MAX_VISIBLE}; ${out} are left out` }));
  }

  private hiddenCount(): number {
    let n = 0;
    for (const kind of this.schema.kinds) if (kind.hidden) n += this.entities.ofKind(kind).size;
    return n;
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
   * tick rate and save time, `{"type":"profile"}`, the last stats window with the lifecycle hooks' last runs,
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
    if (c.type === "profile") return { ok: true, result: JSON.stringify({ ...(this.lastProfile ?? { window: 0, profile: {} }), hooks: this.profile.kept.hooks }) };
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

/** Each kind's defaults, as restricted fields are sent; they're only encoded, so one copy serves. */
const shownDefaults = new WeakMap<Kind, unknown[]>();

function defaultsOf(kind: Kind): readonly unknown[] {
  let defaults = shownDefaults.get(kind);
  if (!defaults) shownDefaults.set(kind, (defaults = kind.fields.map(defaultValue)));
  return defaults;
}

/** An entity's values as a connection without access to it is sent them: restricted fields at their defaults. */
function publicValues(rec: Rec): readonly unknown[] {
  if (!rec.kind.restricted) return rec.values;
  const defaults = defaultsOf(rec.kind);
  return rec.kind.fields.map((f, i) => (f.restricted ? defaults[i] : rec.values[i]));
}

/** Whether a set of audience keys holds exactly `keys`. */
function sameKeys(held: ReadonlySet<AudienceKey>, keys: Iterable<AudienceKey>): boolean {
  let n = 0;
  for (const k of new Set(keys)) {
    if (!held.has(k)) return false;
    n++;
  }
  return n === held.size;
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

function plain(rec: Rec, bytes = true): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  rec.kind.fields.forEach((f, i) => {
    const v = rec.values[i];
    out[f.name] = v instanceof Uint8Array ? (bytes ? base64(v) : `<${v.length} bytes>`) : v;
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

/** `message` cut to the close reason limit at a character boundary. */
function closeReason(message: string): string {
  const chars = [...message];
  while (encoder.encode(chars.join("")).length > MAX_CLOSE_REASON) chars.pop();
  return chars.join("");
}

function checkReason(reason: string): void {
  if (typeof reason !== "string") throw new TypeError("a close reason must be a string");
  const n = encoder.encode(reason).length;
  if (n > MAX_CLOSE_REASON) throw new RangeError(`the close reason is ${n} bytes; the limit is ${MAX_CLOSE_REASON}`);
}

/** An alarm name as setAlarm and clearAlarm take it: "" for the unnamed alarm. */
function alarmName(method: string, name: unknown): string {
  if (name === undefined) return "";
  if (typeof name !== "string") throw new TypeError(`${method}: an alarm's name is a string, not ${describeValue(name)}`);
  if (name.length > MAX_ALARM_NAME) throw new RangeError(`${method}: an alarm's name is at most ${MAX_ALARM_NAME} characters, not ${name.length}`);
  return name;
}

/** Orders alarms by time, then by name, an order that holds through a wake. */
function alarmOrder(a: Alarm, b: Alarm): number {
  return a.at - b.at || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/** Whether a room of this process has logged that it has a view and no collection to write it to. */
let unflaggedLogged = false;

/** The collection of views as room code reaches it: it reads entries, and only views write them. */
function readOnly(collection: Collection<EntryFile>, name: string): Collection<EntryFile> {
  const refused = () => Promise.reject(new DataError("E_FORBIDDEN", `${name} holds the rooms' published views, which only the room definition's view writes`));
  return new Proxy(collection, {
    get: (target, name) => (name === "put" || name === "delete" ? refused : Reflect.get(target, name, target)),
  });
}
