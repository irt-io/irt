import { PROTOCOL_VERSION, ProtocolError, Reader, type RoomSize, Writer } from "@irtio/protocol";

/** The room host socket version this room SDK speaks. Its parent answers with the version the socket speaks. */
export const ROOM_HOST_VERSION = 14;

/** The room host socket version whose parent takes `room-refused`; before it, a refused room goes as `room-stopped`. */
export const REFUSED_VERSION = 14;

/** The room host socket version whose `open` carries the whole 64-bit schema hash. */
export const WIDE_HASH_VERSION = 11;

/** The room host socket version whose `open` carries a handoff's arrival. */
export const ARRIVAL_VERSION = 12;

/** The room host socket version whose `open` carries the client's network, and which takes `network-ban`. */
export const NETWORK_VERSION = 12;

/** Why a room woke: a connection, a server API call, its alarm, or a message to a sleeping room. */
export type WakeReason = "connect" | "api" | "alarm" | "message";
const WAKE_REASONS: WakeReason[] = ["connect", "api", "alarm", "message"];

/** Each room size's byte in `start-room`, as in the link's `wake`. */
export const SIZE_CODES: Record<RoomSize | "small", number> = { small: 0, standard: 1, large: 2, "extra-large": 3 };
const SIZES = Object.keys(SIZE_CODES) as (RoomSize | "small")[];

/** What a room host says it speaks of the client protocol, in `room-host-hello`. */
export const CLIENT_PROTOCOL = PROTOCOL_VERSION;

/** The client protocol a connection speaks and its `hello`'s resume generation, or 0. */
export interface ClientHello {
  protocol: number;
  resume: number;
}

/** A running room as frames name it. */
export interface RoomAddress {
  project: string;
  id: string;
  generation: number;
}

/** Frames from the room host's parent: the host daemon, the agent, or the local parent. */
export type ParentFrame =
  /**
   * `joinCode` and `maxSpeakers`, the project's `voice.maxSpeakers`, are absent on the wire when
   * every trailing field is null. `meta`, the room's meta as JSON, and `creator` come from the
   * room's record. `roomType` is absent for the `default` type. `maxPlayers` is the room's seat
   * limit: its `maxPlayers`, or its room size's. `size` follows it when set. `handoff` is the
   * handoff that created the room as JSON, and needs `size`. `reason` is why the room woke,
   * absent for a connect, and needs `size` too. `previous` is how an earlier room with the ID was
   * deleted, `{deletedAt, reason}` as JSON from the room's record, and needs `size`.
   */
  | {
      type: "start-room";
      room: RoomAddress;
      base: Uint8Array;
      log: Uint8Array[];
      joinCode: string | null;
      maxSpeakers: number | null;
      meta?: string | null;
      creator?: string | null;
      roomType?: string | null;
      maxPlayers?: number | null;
      size?: RoomSize | "small" | null;
      handoff?: string | null;
      reason?: WakeReason | null;
      previous?: string | null;
    }
  /** With `sleep`, the room saves its presence and connections and runs no leave hooks. */
  | { type: "hibernate-room"; room: RoomAddress; sleep?: boolean }
  | { type: "stop-room"; room: RoomAddress; save: boolean }
  | { type: "request-base"; room: RoomAddress }
  /**
   * `schemaHash` is the one the client sent in hello, which the room host checks against its own.
   * `v10` is an `open` in the layout of socket version 10, which carries the hash's low 32 bits.
   * `client` is the client protocol and resume generation; a parent always sends it. `slept`, only
   * with `client`, is a connection the router held while the room slept, which the room restores
   * rather than joins. `handoff`, only with `client`, is where a handoff brought the connection
   * from; with `slept` it's for a connection whose first `open` met the room going to sleep, and
   * a room that restores the connection ignores it. `network`, only with `client`, is the
   * client's network as room code sees it.
   */
  | { type: "open"; room: RoomAddress; connection: number; player: string; meta: string; schemaHash: bigint; client?: ClientHello; slept?: boolean; v10?: boolean; handoff?: Arrival; network?: string }
  /** Every connection held while the room slept has its `open`. */
  | { type: "woken"; room: RoomAddress }
  /** The version the socket speaks, the answer to `room-host-hello`. */
  | { type: "parent-hello"; version: number }
  | { type: "data"; room: RoomAddress; connection: number; flags: number; payload: Uint8Array }
  | { type: "close"; room: RoomAddress; connection: number; code: number }
  | { type: "api"; room: RoomAddress; request: number; call: string }
  /** The reply to `query` with the same request ID, as JSON. */
  | { type: "query-reply"; room: RoomAddress; request: number; json: string }
  /** The reply to `handoff` with the same request ID, as JSON. */
  | { type: "handoff-reply"; room: RoomAddress; request: number; json: string };

/** Frames from the room host to its parent. */
export type HostFrame =
  | { type: "room-host-hello"; version: number; build: string; clientProtocol?: number }
  /**
   * `migratedFrom` is the room state version the room migrated from on start, or 0.
   * `voiceMutes` are the players muted on voice, on the wire only when there are any or `canSleep`
   * follows. `canSleep` says the room's definition has `sleep`.
   */
  | { type: "room-started"; room: RoomAddress; tickRate: number; migratedFrom: number; voiceMutes?: string[]; canSleep?: boolean }
  /** Every player the room muted on voice, after the set changed. */
  | { type: "voice-mutes"; room: RoomAddress; players: string[] }
  | { type: "room-hibernated"; room: RoomAddress; base: Uint8Array }
  | { type: "store-append"; room: RoomAddress; batch: Uint8Array }
  | { type: "store-base"; room: RoomAddress; base: Uint8Array }
  /**
   * `runtime` is set when the runtime stopped the room for a reason of its own, such as its
   * size, rather than an error in room code, so the reason can be shown to its players. Only an
   * in-process parent sees it: the socket encoding drops it.
   */
  | { type: "room-stopped"; room: RoomAddress; reason: string; runtime?: boolean }
  /** onCreate refused the room, with `reason`: it saved nothing, and the parent deletes its record rather than keep it. */
  | { type: "room-refused"; room: RoomAddress; reason: string }
  /**
   * `idle` asks for the hibernation a room with no connections gets, which a
   * connection opening meanwhile turns into a wake; without it the room hibernates as requested.
   */
  | { type: "hibernate-request"; room: RoomAddress; idle?: boolean }
  /** The room's alarm in wall-clock milliseconds, or 0 for none, after each change and when it starts with one. */
  | { type: "alarm"; room: RoomAddress; at: number }
  /** Asks to sleep: hibernate while the router holds the room's connections. */
  | { type: "sleep-request"; room: RoomAddress }
  /** The room lists itself for quick join and the public list, or takes itself off them. */
  | { type: "public"; room: RoomAddress; public: boolean }
  /**
   * Bans the networks of the player's connections to the room until `until`, in wall-clock
   * milliseconds, or lifts the player's network ban from the room with 0.
   */
  | { type: "network-ban"; room: RoomAddress; player: string; until: number }
  | { type: "stats"; json: string }
  /** Starts a recording, ending any the room had. `header` is the replay header from @irtio/protocol. */
  | { type: "replay-start"; room: RoomAddress; id: string; header: Uint8Array }
  /** One tick of the recording; `flags` has CHUNK_FULL when `records` begin with a full state. */
  | { type: "replay-chunk"; room: RoomAddress; flags: number; tick: number; records: Uint8Array }
  | { type: "replay-end"; room: RoomAddress }
  /** Keeps the last `seconds` of the recording as a clip; with `share`, players may download it. */
  | { type: "clip"; room: RoomAddress; id: string; seconds: number; share?: boolean }
  | { type: "send"; room: RoomAddress; connection: number; flags: number; payload: Uint8Array }
  | { type: "broadcast"; room: RoomAddress; except: number; flags: number; payload: Uint8Array }
  /** The router closes the connection with `code` if it is 4004 SchemaMismatch, and with 4006 Kicked otherwise. */
  | { type: "kick"; room: RoomAddress; connection: number; code: number; reason: string }
  | { type: "api-reply"; room: RoomAddress; request: number; ok: boolean; result: string }
  /** A data service operation as JSON, without `project` or `caller`, which the parent adds. */
  | { type: "query"; room: RoomAddress; request: number; json: string }
  /** Asks the parent to move people, and a lobby's bots, into another room, as JSON. */
  | { type: "handoff"; room: RoomAddress; request: number; json: string };

/**
 * The room a handoff brought a connection from, and the person's data from it as JSON, or null.
 * `id` names the handoff, under 2^53.
 */
export interface Arrival {
  from: string;
  data: string | null;
  id: number;
}

/** Bits of the byte after an `open`'s `client`: held while the room slept, an `Arrival` follows, and the network follows. */
const OPEN_SLEPT = 1;
const OPEN_HANDOFF = 2;
const OPEN_NETWORK = 4;

/** `open`'s type from socket version 11; version 10's is 0x02. */
const OPEN = 0x28;

/** Payload flag: the payload arrived as, or should go as, a datagram. */
export const FLAG_UNRELIABLE = 1;

const MAX_FRAME = 16 * 1024 * 1024;
export const MAX_LARGE_FRAME = 40 * 1024 * 1024;

const TYPES = {
  open: 0x02,
  data: 0x03,
  close: 0x04,
  api: 0x05,
  "start-room": 0x20,
  "hibernate-room": 0x21,
  "stop-room": 0x22,
  "request-base": 0x23,
  "parent-hello": 0x24,
  "query-reply": 0x25,
  "handoff-reply": 0x26,
  woken: 0x27,
  send: 0x82,
  broadcast: 0x83,
  kick: 0x84,
  "api-reply": 0x85,
  "room-host-hello": 0xa0,
  "room-started": 0xa1,
  "room-hibernated": 0xa2,
  "store-append": 0xa3,
  "store-base": 0xa4,
  "room-stopped": 0xa5,
  "hibernate-request": 0xa6,
  stats: 0xa7,
  "replay-start": 0xa8,
  "replay-chunk": 0xa9,
  "replay-end": 0xaa,
  clip: 0xab,
  "voice-mutes": 0xac,
  query: 0xad,
  handoff: 0xae,
  alarm: 0xaf,
  "sleep-request": 0xc0,
  public: 0xc1,
  "network-ban": 0xc2,
  "room-refused": 0xc3,
} as const;

function writeRoom(w: Writer, room: RoomAddress): Writer {
  return w.string(room.project).string(room.id).varint(room.generation);
}

function readRoom(r: Reader): RoomAddress {
  return { project: r.string(), id: r.string(), generation: r.varint() };
}

function writePlayers(w: Writer, players: readonly string[]): Writer {
  w.varint(players.length);
  for (const p of players) w.string(p);
  return w;
}

function readPlayers(r: Reader): string[] {
  const n = r.varint();
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(r.string());
  return out;
}

const PARENT_TYPES = new Set(["start-room", "hibernate-room", "stop-room", "request-base", "open", "data", "close", "api", "parent-hello", "query-reply", "handoff-reply", "woken"]);

export function isParentFrame(f: ParentFrame | HostFrame): f is ParentFrame {
  return PARENT_TYPES.has(f.type);
}

/** Encodes a frame with its u32 length prefix. */
export function encodeFrame(f: ParentFrame | HostFrame): Uint8Array {
  const w = new Writer();
  w.u32(0).u8(f.type === "open" && !f.v10 ? OPEN : TYPES[f.type]);
  switch (f.type) {
    case "start-room":
      writeRoom(w, f.room).bytes(f.base).varint(f.log.length);
      for (const b of f.log) w.bytes(b);
    {
      if ((f.handoff || f.reason || f.previous) && !f.size) throw new Error("a start-room with a handoff, a wake reason or a previous needs the room's size");
      const more = !!(f.maxPlayers || f.size);
      if (f.joinCode !== null || f.maxSpeakers !== null || f.meta || f.creator || f.roomType || more) w.string(f.joinCode ?? "").varint(f.maxSpeakers ?? 0);
      if (f.meta || f.creator || f.roomType || more) w.string(f.meta ?? "").string(f.creator ?? "");
      if (f.roomType || more) w.string(f.roomType ?? "");
      if (more) w.varint(f.maxPlayers ?? 0);
      if (f.size) w.u8(SIZE_CODES[f.size]);
      if (f.handoff || f.reason || f.previous) w.string(f.handoff ?? "");
      if (f.reason || f.previous) w.u8(WAKE_REASONS.indexOf(f.reason ?? "connect"));
      if (f.previous) w.string(f.previous);
      break;
    }
    case "parent-hello":
      w.varint(f.version);
      break;
    case "request-base":
    case "replay-end":
    case "woken":
    case "sleep-request":
      writeRoom(w, f.room);
      break;
    case "hibernate-room":
      writeRoom(w, f.room);
      if (f.sleep) w.u8(1);
      break;
    case "hibernate-request":
      writeRoom(w, f.room);
      if (f.idle) w.u8(1);
      break;
    case "public":
      writeRoom(w, f.room).u8(f.public ? 1 : 0);
      break;
    case "network-ban":
      writeRoom(w, f.room).string(f.player).f64(f.until);
      break;
    case "alarm":
      writeRoom(w, f.room).f64(f.at);
      break;
    case "stop-room":
      writeRoom(w, f.room).u8(f.save ? 1 : 0);
      break;
    case "open":
      writeRoom(w, f.room).varint(f.connection).string(f.player).string(f.meta);
      if (f.v10) w.u32(Number(BigInt.asUintN(32, f.schemaHash)));
      else w.u64(f.schemaHash);
      if (f.client) w.varint(f.client.protocol).varint(f.client.resume);
      if (f.client && (f.slept || f.handoff || f.network !== undefined)) {
        w.u8((f.slept ? OPEN_SLEPT : 0) | (f.handoff ? OPEN_HANDOFF : 0) | (f.network !== undefined ? OPEN_NETWORK : 0));
      }
      if (f.client && f.handoff) w.string(f.handoff.from).string(f.handoff.data ?? "").varint(f.handoff.id);
      if (f.client && f.network !== undefined) w.string(f.network);
      break;
    case "data":
    case "send":
      writeRoom(w, f.room).varint(f.connection).u8(f.flags).raw(f.payload);
      break;
    case "close":
      writeRoom(w, f.room).varint(f.connection).u16(f.code);
      break;
    case "api":
      writeRoom(w, f.room).varint(f.request).string(f.call);
      break;
    case "query":
    case "query-reply":
    case "handoff":
    case "handoff-reply":
      writeRoom(w, f.room).varint(f.request).string(f.json);
      break;
    case "broadcast":
      writeRoom(w, f.room).varint(f.except).u8(f.flags).raw(f.payload);
      break;
    case "kick":
      writeRoom(w, f.room).varint(f.connection).u16(f.code).string(f.reason);
      break;
    case "api-reply":
      writeRoom(w, f.room).varint(f.request).u8(f.ok ? 1 : 0).string(f.result);
      break;
    case "room-host-hello":
      w.varint(f.version).string(f.build);
      if (f.clientProtocol !== undefined) w.varint(f.clientProtocol);
      break;
    case "room-started":
      writeRoom(w, f.room).u16(f.tickRate).varint(f.migratedFrom);
      if (f.voiceMutes?.length || f.canSleep) writePlayers(w, f.voiceMutes ?? []);
      if (f.canSleep) w.u8(1);
      break;
    case "voice-mutes":
      writePlayers(writeRoom(w, f.room), f.players);
      break;
    case "room-hibernated":
      writeRoom(w, f.room).bytes(f.base);
      break;
    case "store-append":
      writeRoom(w, f.room).raw(f.batch);
      break;
    case "store-base":
      writeRoom(w, f.room).raw(f.base);
      break;
    case "room-stopped":
    case "room-refused":
      writeRoom(w, f.room).string(f.reason);
      break;
    case "stats":
      w.string(f.json);
      break;
    case "replay-start":
      writeRoom(w, f.room).string(f.id).raw(f.header);
      break;
    case "replay-chunk":
      writeRoom(w, f.room).u8(f.flags).varint(f.tick).raw(f.records);
      break;
    case "clip":
      writeRoom(w, f.room).string(f.id).u16(f.seconds);
      if (f.share) w.u8(1);
      break;
  }
  const out = w.finish();
  new DataView(out.buffer).setUint32(0, out.length - 4, true);
  return out;
}

/** Decodes one frame body: the type byte and what follows, without the length prefix. */
export function decodeFrame(body: Uint8Array): ParentFrame | HostFrame {
  const r = new Reader(body);
  const type = r.u8();
  let f: ParentFrame | HostFrame;
  switch (type) {
    case 0x20: {
      const room = readRoom(r);
      const base = r.bytes();
      const n = r.varint();
      const log: Uint8Array[] = [];
      for (let i = 0; i < n; i++) log.push(r.bytes());
      const extras = r.remaining > 0;
      const joinCode = (extras && r.string()) || null;
      const maxSpeakers = (extras && r.varint()) || null;
      const start: ParentFrame = { type: "start-room", room, base, log, joinCode, maxSpeakers };
      if (r.remaining > 0) {
        start.meta = r.string() || null;
        start.creator = r.string() || null;
      }
      if (r.remaining > 0) start.roomType = r.string() || null;
      if (r.remaining > 0) start.maxPlayers = r.varint() || null;
      if (r.remaining > 0) {
        const code = r.u8();
        start.size = SIZES[code];
        if (start.size === undefined) throw new ProtocolError(`unknown room size ${code}`);
      }
      if (r.remaining > 0) start.handoff = r.string() || null;
      if (r.remaining > 0) {
        const code = r.u8();
        start.reason = WAKE_REASONS[code];
        if (start.reason === undefined) throw new ProtocolError(`unknown wake reason ${code}`);
      }
      if (r.remaining > 0) start.previous = r.string() || null;
      f = start;
      break;
    }
    case 0x24:
      f = { type: "parent-hello", version: r.varint() };
      break;
    case 0x25:
      f = { type: "query-reply", room: readRoom(r), request: r.varint(), json: r.string() };
      break;
    case 0xad:
      f = { type: "query", room: readRoom(r), request: r.varint(), json: r.string() };
      break;
    case 0x26:
      f = { type: "handoff-reply", room: readRoom(r), request: r.varint(), json: r.string() };
      break;
    case 0xae:
      f = { type: "handoff", room: readRoom(r), request: r.varint(), json: r.string() };
      break;
    case 0x21: {
      const hibernate: ParentFrame = { type: "hibernate-room", room: readRoom(r) };
      if (r.remaining > 0) hibernate.sleep = r.u8() === 1;
      f = hibernate;
      break;
    }
    case 0x27:
      f = { type: "woken", room: readRoom(r) };
      break;
    case 0xc0:
      f = { type: "sleep-request", room: readRoom(r) };
      break;
    case 0xc1:
      f = { type: "public", room: readRoom(r), public: r.u8() === 1 };
      break;
    case 0xc2:
      f = { type: "network-ban", room: readRoom(r), player: r.string(), until: r.f64() };
      break;
    case 0x22:
      f = { type: "stop-room", room: readRoom(r), save: r.u8() === 1 };
      break;
    case 0x23:
      f = { type: "request-base", room: readRoom(r) };
      break;
    case 0x02:
    case OPEN: {
      const v10 = type === 0x02;
      const [room, connection, player, meta] = [readRoom(r), r.varint(), r.string(), r.string()];
      const open: ParentFrame = { type: "open", room, connection, player, meta, schemaHash: v10 ? BigInt(r.u32()) : r.u64() };
      if (v10) open.v10 = true;
      if (r.remaining > 0) open.client = { protocol: r.varint(), resume: r.varint() };
      const flags = r.remaining > 0 ? r.u8() : 0;
      if (flags & ~(OPEN_SLEPT | OPEN_HANDOFF | OPEN_NETWORK)) throw new ProtocolError(`open has flags ${flags}`);
      if (flags & OPEN_SLEPT) open.slept = true;
      if (flags & OPEN_HANDOFF) open.handoff = { from: r.string(), data: r.string() || null, id: r.varint() };
      if (flags & OPEN_NETWORK) open.network = r.string();
      f = open;
      break;
    }
    case 0x03:
      return { type: "data", room: readRoom(r), connection: r.varint(), flags: r.u8(), payload: r.rest() };
    case 0x04:
      f = { type: "close", room: readRoom(r), connection: r.varint(), code: r.u16() };
      break;
    case 0x05:
      f = { type: "api", room: readRoom(r), request: r.varint(), call: r.string() };
      break;
    case 0x82:
      return { type: "send", room: readRoom(r), connection: r.varint(), flags: r.u8(), payload: r.rest() };
    case 0x83:
      return { type: "broadcast", room: readRoom(r), except: r.varint(), flags: r.u8(), payload: r.rest() };
    case 0x84:
      f = { type: "kick", room: readRoom(r), connection: r.varint(), code: r.u16(), reason: r.string() };
      break;
    case 0x85:
      f = { type: "api-reply", room: readRoom(r), request: r.varint(), ok: r.u8() === 1, result: r.string() };
      break;
    case 0xa0: {
      const hello: HostFrame = { type: "room-host-hello", version: r.varint(), build: r.string() };
      if (r.remaining > 0) hello.clientProtocol = r.varint();
      f = hello;
      break;
    }
    case 0xa1: {
      const started: HostFrame = { type: "room-started", room: readRoom(r), tickRate: r.u16(), migratedFrom: r.varint() };
      if (r.remaining > 0) started.voiceMutes = readPlayers(r);
      if (r.remaining > 0) started.canSleep = r.u8() === 1;
      f = started;
      break;
    }
    case 0xac:
      f = { type: "voice-mutes", room: readRoom(r), players: readPlayers(r) };
      break;
    case 0xa2:
      f = { type: "room-hibernated", room: readRoom(r), base: r.bytes() };
      break;
    case 0xa3:
      return { type: "store-append", room: readRoom(r), batch: r.rest() };
    case 0xa4:
      return { type: "store-base", room: readRoom(r), base: r.rest() };
    case 0xa5:
      f = { type: "room-stopped", room: readRoom(r), reason: r.string() };
      break;
    case 0xc3:
      f = { type: "room-refused", room: readRoom(r), reason: r.string() };
      break;
    case 0xa6: {
      const req: HostFrame = { type: "hibernate-request", room: readRoom(r) };
      if (r.remaining > 0) req.idle = r.u8() === 1;
      f = req;
      break;
    }
    case 0xaf:
      f = { type: "alarm", room: readRoom(r), at: r.f64() };
      break;
    case 0xa7:
      f = { type: "stats", json: r.string() };
      break;
    case 0xa8:
      return { type: "replay-start", room: readRoom(r), id: r.string(), header: r.rest() };
    case 0xa9:
      return { type: "replay-chunk", room: readRoom(r), flags: r.u8(), tick: r.varint(), records: r.rest() };
    case 0xaa:
      f = { type: "replay-end", room: readRoom(r) };
      break;
    case 0xab:
      f = { type: "clip", room: readRoom(r), id: r.string(), seconds: r.u16() };
      if (r.remaining > 0) f.share = r.u8() === 1;
      break;
    default:
      throw new ProtocolError(`unknown frame type 0x${type.toString(16)}`);
  }
  r.end();
  return f;
}

/** Splits a byte stream into frame bodies. */
export class FrameReader {
  private buf = new Uint8Array(64 * 1024);
  private start = 0;
  private end = 0;

  push(chunk: Uint8Array): Uint8Array[] {
    if (this.end + chunk.length > this.buf.length) {
      const live = this.buf.subarray(this.start, this.end);
      const next = live.length + chunk.length > this.buf.length ? new Uint8Array((live.length + chunk.length) * 2) : this.buf;
      next.set(live, 0);
      this.buf = next;
      this.end = live.length;
      this.start = 0;
    }
    this.buf.set(chunk, this.end);
    this.end += chunk.length;
    const bodies: Uint8Array[] = [];
    while (this.end - this.start >= 5) {
      const len = new DataView(this.buf.buffer, this.start).getUint32(0, true);
      const type = this.buf[this.start + 4]!;
      const max = type === 0x20 || type === 0xa2 || type === 0xa4 ? MAX_LARGE_FRAME : MAX_FRAME;
      if (len > max) throw new ProtocolError(`frame of ${len} bytes is over the limit`);
      if (this.end - this.start - 4 < len) break;
      bodies.push(this.buf.slice(this.start + 4, this.start + 4 + len));
      this.start += 4 + len;
    }
    return bodies;
  }
}
