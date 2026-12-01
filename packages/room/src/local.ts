import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  isBot,
  CHUNK_FULL,
  CloseCode,
  CONNECTION_LIMITS,
  type DataReply,
  CLIENT_MESSAGE_TYPES,
  decodeClient,
  decodeReplayFile,
  DEFAULT_ROOM_TYPE,
  defineSchema,
  encodeReplayFileHead,
  encodeServer,
  encodeStoredChunk,
  type Handoff,
  HANDOFF_RATE,
  type HandoffPlayer,
  type HandoffReply,
  isRoomTypeName,
  type ProjectSettings,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  type ResolvedLobby,
  resolveLobby,
  type ResolvedSettings,
  resolveSettings,
  retentionMs,
  type RoomTypeSettings,
  type Schema,
} from "@irtio/protocol";
import { type DataCaller, LocalData, readsWithoutToken } from "./data.js";
import { decodeRoomState } from "./store.js";
import { type HostFrame, type ParentFrame, type RoomAddress, ROOM_HOST_VERSION, type WakeReason } from "./frames.js";
import { type Clock, type HostStats, projectEnv, RoomHost, schemaMismatch, systemClock } from "./host.js";
import type { ProfileSummary } from "./profile.js";
import { NativeHost, type NativeRoomType } from "./native-host.js";
import { MAX_CLOSE_REASON, type RoomDefinition, type RoomInspection, type RoomRuntime, UNTICKED_REPLAY_RATE } from "./room.js";
import { MAX_SHARED_CLIP_BYTES } from "./replay.js";

export interface RoomRecord {
  created: number;
  /** The room's type; absent for `default`. */
  type?: string;
  generation: number;
  public: boolean;
  meta: unknown;
  /** The player who created the room, when a client did. */
  creator?: string | null;
  joinCode: string | null;
  /** The room's own cap on connections, below its size's connection limit. */
  maxPlayers?: number | null;
  /** The room's own retention, which wins over the project's `rooms.retention`. */
  retention?: string | null;
  /** The handoff that created the room: where its people came from, and the lobby's bots. */
  handoff?: Handoff | null;
}

/** Where the local parent keeps rooms: memory for tests, a directory for `irt dev` and self-hosting. */
export interface RoomStorage {
  record(project: string, id: string): RoomRecord | undefined;
  /** Writes a record; returns false when `create` is set and the room exists. */
  writeRecord(project: string, id: string, record: RoomRecord, create?: boolean): boolean;
  load(project: string, id: string): { base: Uint8Array; log: Uint8Array[] };
  writeBase(project: string, id: string, base: Uint8Array): void;
  append(project: string, id: string, batch: Uint8Array): void;
  code(project: string, code: string): string | undefined;
  /** Maps a join code to a room; returns false when the code is taken. */
  writeCode(project: string, code: string, id: string): boolean;
  /** Deletes a room's record, room state and join code. */
  delete(project: string, id: string): void;
  /** The IDs of the project's rooms that have a record. */
  rooms(project: string): string[];
  /** The projects with a room that has a record. */
  projects(): string[];
  /** Appends to a replay or clip file; with `create`, starts it and returns false when it exists. */
  appendReplay(project: string, room: string, kind: ReplayKind, id: string, bytes: Uint8Array, create?: boolean): boolean;
  /** A replay or clip file, as the control server's download serves it. */
  readReplay(project: string, room: string, kind: ReplayKind, id: string): Uint8Array | undefined;
  /** The IDs of a room's replays or clips, oldest first. */
  listReplays(project: string, room: string, kind: ReplayKind): string[];
  /** Marks a clip as one players may download. A storage without it shares no clips. */
  shareClip?(project: string, room: string, id: string): void;
  /** Whether a clip was shared. */
  clipShared?(project: string, room: string, id: string): boolean;
}

export type ReplayKind = "replays" | "clips";

export class MemoryStorage implements RoomStorage {
  private readonly records = new Map<string, RoomRecord>();
  private readonly states = new Map<string, { base: Uint8Array; log: Uint8Array[] }>();
  private readonly codes = new Map<string, string>();
  private readonly replays = new Map<string, Uint8Array[]>();
  private readonly shared = new Set<string>();

  record(project: string, id: string): RoomRecord | undefined {
    const r = this.records.get(`${project}/${id}`);
    return r && { ...r };
  }
  writeRecord(project: string, id: string, record: RoomRecord, create = false): boolean {
    if (create && this.records.has(`${project}/${id}`)) return false;
    this.records.set(`${project}/${id}`, { ...record });
    return true;
  }
  load(project: string, id: string): { base: Uint8Array; log: Uint8Array[] } {
    const s = this.states.get(`${project}/${id}`);
    return s ? { base: s.base, log: [...s.log] } : { base: new Uint8Array(0), log: [] };
  }
  writeBase(project: string, id: string, base: Uint8Array): void {
    this.states.set(`${project}/${id}`, { base, log: [] });
  }
  append(project: string, id: string, batch: Uint8Array): void {
    const k = `${project}/${id}`;
    const s = this.states.get(k) ?? { base: new Uint8Array(0), log: [] };
    s.log.push(batch);
    this.states.set(k, s);
  }
  code(project: string, code: string): string | undefined {
    return this.codes.get(`${project}/${code}`);
  }
  writeCode(project: string, code: string, id: string): boolean {
    if (this.codes.has(`${project}/${code}`)) return false;
    this.codes.set(`${project}/${code}`, id);
    return true;
  }
  delete(project: string, id: string): void {
    const code = this.records.get(`${project}/${id}`)?.joinCode;
    if (code) this.codes.delete(`${project}/${code}`);
    this.records.delete(`${project}/${id}`);
    this.states.delete(`${project}/${id}`);
  }
  rooms(project: string): string[] {
    const prefix = `${project}/`;
    return [...this.records.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
  }
  projects(): string[] {
    return [...new Set([...this.records.keys()].map((k) => k.slice(0, k.indexOf("/"))))];
  }
  appendReplay(project: string, room: string, kind: ReplayKind, id: string, bytes: Uint8Array, create = false): boolean {
    const k = `${kind}/${project}/${room}/${id}`;
    const parts = this.replays.get(k);
    if (create) {
      if (parts) return false;
      this.replays.set(k, [bytes.slice()]);
      return true;
    }
    parts?.push(bytes.slice());
    return parts !== undefined;
  }
  readReplay(project: string, room: string, kind: ReplayKind, id: string): Uint8Array | undefined {
    const parts = this.replays.get(`${kind}/${project}/${room}/${id}`);
    return parts && Buffer.concat(parts);
  }
  listReplays(project: string, room: string, kind: ReplayKind): string[] {
    const prefix = `${kind}/${project}/${room}/`;
    return [...this.replays.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
  }
  shareClip(project: string, room: string, id: string): void {
    this.shared.add(`${project}/${room}/${id}`);
  }
  clipShared(project: string, room: string, id: string): boolean {
    return this.shared.has(`${project}/${room}/${id}`);
  }
}

/** Room state on disk: a record, a base and an append-only log per room. */
export class DiskStorage implements RoomStorage {
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  private roomDir(project: string, id: string): string {
    return join(this.dir, "rooms", fileName(project), fileName(id));
  }

  record(project: string, id: string): RoomRecord | undefined {
    const path = join(this.roomDir(project, id), "record.json");
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as RoomRecord) : undefined;
  }

  writeRecord(project: string, id: string, record: RoomRecord, create = false): boolean {
    const dir = this.roomDir(project, id);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "record.json");
    if (create && existsSync(path)) return false;
    atomicWrite(path, JSON.stringify(record));
    return true;
  }

  load(project: string, id: string): { base: Uint8Array; log: Uint8Array[] } {
    const dir = this.roomDir(project, id);
    const base = existsSync(join(dir, "base")) ? new Uint8Array(readFileSync(join(dir, "base"))) : new Uint8Array(0);
    const log: Uint8Array[] = [];
    if (existsSync(join(dir, "log"))) {
      const buf = readFileSync(join(dir, "log"));
      let at = 0;
      // A crash mid-append leaves a short last batch, which is dropped.
      while (at + 4 <= buf.length) {
        const len = buf.readUInt32LE(at);
        if (at + 4 + len > buf.length) break;
        log.push(new Uint8Array(buf.subarray(at + 4, at + 4 + len)));
        at += 4 + len;
      }
    }
    return { base, log };
  }

  writeBase(project: string, id: string, base: Uint8Array): void {
    const dir = this.roomDir(project, id);
    mkdirSync(dir, { recursive: true });
    atomicWrite(join(dir, "base"), base);
    writeFileSync(join(dir, "log"), new Uint8Array(0));
  }

  append(project: string, id: string, batch: Uint8Array): void {
    const dir = this.roomDir(project, id);
    mkdirSync(dir, { recursive: true });
    const len = Buffer.alloc(4);
    len.writeUInt32LE(batch.length);
    appendFileSync(join(dir, "log"), Buffer.concat([len, batch]));
  }

  code(project: string, code: string): string | undefined {
    const path = join(this.dir, "codes", fileName(project), code);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  }

  writeCode(project: string, code: string, id: string): boolean {
    const dir = join(this.dir, "codes", fileName(project));
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, code), id, { flag: "wx" });
      return true;
    } catch {
      return false;
    }
  }

  delete(project: string, id: string): void {
    const code = this.record(project, id)?.joinCode;
    if (code) rmSync(join(this.dir, "codes", fileName(project), code), { force: true });
    rmSync(this.roomDir(project, id), { recursive: true, force: true });
  }

  rooms(project: string): string[] {
    const dir = join(this.dir, "rooms", fileName(project));
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => existsSync(join(dir, name, "record.json")))
      .map(idOf);
  }

  projects(): string[] {
    const dir = join(this.dir, "rooms");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).map(idOf).filter((project) => this.rooms(project).length > 0);
  }

  appendReplay(project: string, room: string, kind: ReplayKind, id: string, bytes: Uint8Array, create = false): boolean {
    const dir = this.replayDir(project, room, kind);
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(join(dir, fileName(id)), bytes, { flag: create ? "wx" : "a" });
      return true;
    } catch {
      return false;
    }
  }

  readReplay(project: string, room: string, kind: ReplayKind, id: string): Uint8Array | undefined {
    const path = join(this.replayDir(project, room, kind), fileName(id));
    return existsSync(path) ? new Uint8Array(readFileSync(path)) : undefined;
  }

  listReplays(project: string, room: string, kind: ReplayKind): string[] {
    const dir = this.replayDir(project, room, kind);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .map((name) => ({ id: idOf(name), at: statSync(join(dir, name)).birthtimeMs }))
      .sort((a, b) => a.at - b.at)
      .map((r) => r.id);
  }

  shareClip(project: string, room: string, id: string): void {
    const dir = this.replayDir(project, room, "shared-clips");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, fileName(id)), "");
  }

  clipShared(project: string, room: string, id: string): boolean {
    return existsSync(join(this.replayDir(project, room, "shared-clips"), fileName(id)));
  }

  /** Shared clips' markers are in a directory of their own, so listing clips doesn't see them. */
  private replayDir(project: string, room: string, kind: ReplayKind | "shared-clips"): string {
    return join(this.dir, kind, fileName(project), fileName(room));
  }
}

/**
 * An ID as a file name that stays distinct and valid on any file system. Each capital is `+`
 * and its lowercase, since case-insensitive file systems, the macOS and Windows defaults, would
 * otherwise put rooms `Lobby` and `lobby` in one directory. A name Windows reserves for a device,
 * such as `con` or `com1` with or without an extension, gets a leading `~`. IDs contain neither
 * character, so the mapping can be undone.
 */
function fileName(id: string): string {
  const name = id.replace(/[A-Z]/g, (c) => `+${c.toLowerCase()}`);
  return RESERVED.test(name) ? `~${name}` : name;
}

function idOf(name: string): string {
  return name.replace(/^~/, "").replace(/\+([a-z])/g, (_, c: string) => c.toUpperCase());
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

function atomicWrite(path: string, data: string | Uint8Array): void {
  writeFileSync(`${path}.tmp`, data);
  renameSync(`${path}.tmp`, path);
}

function b64url(b: Uint8Array | string): string {
  return Buffer.from(b).toString("base64url");
}

/** Signs an HS256 player token, naming the key in `kid` when given its ID. */
export function signToken(key: Uint8Array | string, claims: Record<string, unknown>, keyId?: string): string {
  const header = { alg: "HS256", typ: "JWT", ...(keyId === undefined ? {} : { kid: keyId }) };
  const head = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  return `${head}.${b64url(createHmac("sha256", key).update(head).digest())}`;
}

/**
 * Verifies an HS256 token's signature and returns its claims, or undefined. With `keyId`, a
 * token whose `kid` names another key is refused without checking it; one without a `kid`, signed
 * before tokens had one, is checked against `key` as any other.
 */
export function verifyToken(key: Uint8Array | string, token: string, keyId?: string): Record<string, unknown> | undefined {
  const [h, c, s] = token.split(".");
  if (!h || !c || !s) return undefined;
  const want = createHmac("sha256", key).update(`${h}.${c}`).digest();
  const got = Buffer.from(s, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
  try {
    const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
    if (header.alg !== "HS256") return undefined;
    if (keyId !== undefined && header.kid !== undefined && header.kid !== keyId) return undefined;
    const claims = JSON.parse(Buffer.from(c, "base64url").toString("utf8"));
    return typeof claims === "object" && claims !== null ? claims : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether verified claims are for `project`: its slug in `aud`, a string or a list, or, in a token
 * signed before `aud`, in `prj`. A token with both must name it in each.
 */
function tokenIsFor(claims: Record<string, unknown>, project: string): boolean {
  const { aud, prj } = claims;
  if (aud === undefined && prj === undefined) return false;
  const audOk = aud === undefined || aud === project || (Array.isArray(aud) && aud.includes(project));
  return audOk && (prj === undefined || prj === project);
}

/** The `kid` of guest tokens, as the router signs them. */
const GUEST_KEY_ID = "guest";

/** Whether a token, valid or not, names a guest player, without checking its signature. */
function claimsGuest(token: string): boolean {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof claims?.sub === "string" && claims.sub.startsWith("guest:");
  } catch {
    return false;
  }
}

/** Clock skew allowed between a tenant's backend and the parent, as the router allows. */
const SKEW = 60;

/** A client's socket as the local parent sees it. */
export interface ClientSocket {
  send(data: Uint8Array): void;
  close(code: number, reason: string): void;
}

/** The room a client connected on a room URL for, which its hello must name. */
export interface RoomPath {
  project: string;
  room: string;
}

/** What a socket server tells the local parent about one client socket. */
export interface ClientHandle {
  message(data: Uint8Array): void;
  closed(code: number): void;
}

export type RoomStatus = "starting" | "waking" | "active" | "hibernating" | "hibernated" | "stopped";

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const JOIN_CODE = /^[A-HJ-NP-Z2-9]{6}$/;
const MAX_MESSAGE = 64 * 1024;
const MAX_RATE = 120;
const MAX_META = 1024;
/** The close codes a room's kick may give, as the router allows: none makes a client reconnect. */
const ROOM_CLOSE_CODES = new Set<number>([CloseCode.RoomFull, CloseCode.Kicked, CloseCode.SchemaMismatch, CloseCode.RoomBanned, CloseCode.VersionUnsupported]);
/** How long a quick join holds a slot for its client to connect. */
const QUICK_JOIN_HOLD = 10_000;
const MINUTE = 60_000;
export const IDLE_HIBERNATE = 30_000;
/** An idle room whose alarm is due within this stays up, as a host daemon keeps it. */
export const ALARM_HOLD = 120_000;
/** How often an idle room kept up for its alarm checks whether it can hibernate. */
const ALARM_HOLD_CHECK = 1000;
/** What a connection may send while its room sleeps, held for the wake, as the router holds it. */
const HELD_FRAMES = 64;
const HELD_BYTES = 256 * 1024;
const MAX_TIMEOUT = 2 ** 31 - 1;
const DAY = 24 * 3600;
/** Seconds a guest token lasts; each connect renews it. */
export const GUEST_LIFETIME = 30 * DAY;

class Client {
  room: RunningRoom | undefined;
  connection = 0;
  player = "";
  meta = "";
  guestToken = "";
  /** The client protocol the connection speaks, and its hello's resume generation. */
  protocol = 2;
  resume = 0;
  welcomed = false;
  sentWaking = false;
  done = false;
  /** What the client sent while its room slept, held for the wake; undefined while it's awake. */
  held: { frames: Uint8Array[]; bytes: number } | undefined;
  windowStart = 0;
  windowCount = 0;
  constructor(
    readonly socket: ClientSocket,
    readonly path?: RoomPath,
  ) {}
}

interface RunningRoom {
  project: string;
  id: string;
  type: string;
  generation: number;
  status: RoomStatus;
  tickRate: number;
  clients: Map<number, Client>;
  held: Client[];
  nextConnection: number;
  idle: unknown;
  /** Connections the room takes: its size's limit, or its `maxPlayers` below it. */
  capacity: number;
  /** The replay the room is recording, or undefined; null when its ID was refused. */
  recording: string | null | undefined;
  /** The room's alarm in wall-clock milliseconds, as its room host last said. */
  alarm: number | undefined;
  /** The room is hibernating to sleep, keeping its connections. */
  sleeping: boolean;
  /** Something came for the room as it went to sleep, so it wakes again once saved. */
  wakeAfterSleep: boolean;
  /** Connections held while the room slept, which reopen with `slept` once it has started. */
  slept: Client[];
}

/** A room in the public list; `maxPlayers` is its own limit, else its size's connection limit. */
export type PublicRoom = { id: string; players: number; maxPlayers: number; type: string; meta: unknown };

type NewRoom = { id?: string; type?: string; public?: boolean; joinCode?: boolean; meta?: unknown; maxPlayers?: number; creator?: string; handoff?: Handoff };

/**
 * A room type of a local build, with its own size, `maxPlayers` or retention over the project's:
 * a room definition, or a native type, which the native room core runs.
 */
export type LocalRoomType = RoomTypeSettings & ({ room: RoomDefinition<any, any, any, any>; native?: undefined } | (NativeRoomType & { room?: undefined }));

export interface LocalParentOptions {
  /** The room of a build with one type, `default`. Give this or `rooms`. */
  room?: RoomDefinition<any, any, any, any>;
  /** The build's room types by name; a native type is `{ native: true, schema?, tickRate?, lobby? }`. */
  rooms?: Record<string, RoomDefinition<any, any, any, any> | LocalRoomType>;
  storage: RoomStorage;
  /** Verify player tokens, as a project's signing keys do; the first signs the ones `token` makes. */
  signingKeys: readonly (Uint8Array | string)[];
  /** Signs and verifies guest tokens, which no signing key verifies. */
  guestKey: Uint8Array | string;
  clock?: Clock;
  build?: string;
  /** The project's settings, as a build declares them. */
  settings?: ProjectSettings;
  /** A LiveKit server for voice; without one, voice is off locally whatever the settings say. */
  livekit?: LiveKit;
  /** Keeps the recent messages and calls of each room for `inspectRoom`. */
  trace?: boolean;
  /** Room code's `env`; the process's environment without the names IRT reserves when left out. */
  env?: Record<string, string | undefined>;
  /** Player data, collections and leaderboards; in memory when left out. */
  data?: LocalData;
  /**
   * Starts a room host that sends its frames to `out`, such as a process on the room host
   * socket. Without it, a RoomHost runs the room types in process.
   */
  host?: (out: (f: HostFrame) => void) => ParentedHost;
  /**
   * The in-process room host's clock, when it isn't `clock`, and a `defer` that holds back the
   * frames sent to it, so tests can stall the room host alone.
   * @internal
   */
  hostClock?: Clock & { defer(fn: () => void): void };
}

/** A room host as the local parent drives it. */
export interface ParentedHost {
  handle(f: ParentFrame): void;
  /** A room it runs in this process, for inspection; undefined for a room host in another process. */
  room(project: string, id: string): RoomRuntime | undefined;
  /** Stops it at once, as a crash would. */
  close(): void;
}

/** A running room as the inspector lists it. */
export interface RoomSummary {
  project: string;
  id: string;
  generation: number;
  status: RoomStatus;
  tick: number;
  connections: number;
}

export interface LiveKit {
  url: string;
  apiKey: string;
  apiSecret: string;
}

/**
 * A LiveKit access token with the grants the router gives a connection: the player is the
 * identity, the IRT room is the LiveKit room, and only the microphone can be published.
 */
export function voiceToken(livekit: LiveKit, project: string, room: string, player: string, nowSeconds: number): string {
  return signToken(livekit.apiSecret, {
    iss: livekit.apiKey,
    sub: player,
    nbf: nowSeconds - 10,
    exp: nowSeconds + DAY,
    video: {
      room: `${project}/${room}`,
      roomJoin: true,
      canPublish: true,
      canPublishSources: ["microphone"],
      canSubscribe: true,
      canPublishData: false,
      canUpdateOwnMetadata: false,
    },
  });
}

/**
 * The other end of a room host in local mode: it plays the router and host daemon for one
 * build, in process. Rooms are created on first connect when `players.createRooms` is on, wake
 * on connect, and hibernate 30 seconds after their last connection closes. A room that sleeps
 * keeps its connections here, as the router holds them.
 */
export class LocalParent {
  host: ParentedHost;
  readonly settings: ResolvedSettings;
  /** The build's room types by name. */
  readonly types: ReadonlyMap<string, LocalRoomType>;
  private readonly clock: Clock;
  private readonly rooms = new Map<string, RunningRoom>();
  private readonly stops = new Map<string, { reason: string; tick: number }>();
  private readonly apiCalls = new Map<number, (r: { ok: boolean; result: string }) => void>();
  /** Deadlines of slots quick join holds for clients that haven't connected yet, earliest first. */
  private readonly held = new Map<string, number[]>();
  /** When each `project/player` was moved by handoffs in the last minute. */
  private readonly handoffTimes = new Map<string, number[]>();
  private nextApi = 1;
  /** Timers that delete hibernated rooms when their retention passes, by room. */
  private readonly expiries = new Map<string, unknown>();
  /** Timers that wake hibernated rooms for their alarms, by room. They last while this parent runs. */
  private readonly alarms = new Map<string, unknown>();
  /** The connections of sleeping rooms, by room. */
  private readonly asleep = new Map<string, Client[]>();
  private draining: (() => void) | undefined;
  /** The room host's last `stats` frame. */
  lastStats: HostStats | undefined;
  /** Player data, collections and leaderboards, as the data service keeps them. */
  readonly data: LocalData;
  private readonly configured = new Set<string>();

  constructor(private readonly opts: LocalParentOptions) {
    this.clock = opts.clock ?? systemClock;
    if ((opts.room === undefined) === (opts.rooms === undefined)) throw new Error("give LocalParent room or rooms, not both or neither");
    const types = Object.entries(opts.rooms ?? { [DEFAULT_ROOM_TYPE]: opts.room! });
    if (types.length === 0) throw new Error("rooms names no room types");
    for (const [name] of types) if (!isRoomTypeName(name)) throw new Error(`room type ${JSON.stringify(name)} isn't 1 to 32 characters of a-z, 0-9 and -, starting with a letter`);
    this.types = new Map(types.map(([name, t]) => [name, "room" in t || "native" in t ? (t as LocalRoomType) : { room: t }]));
    this.settings = resolveSettings(opts.settings);
    this.data = opts.data ?? new LocalData({ now: () => this.clock.wall() });
    this.host = this.newHost();
    this.rearmAlarms();
  }

  // Arms the alarms of rooms hibernated in storage, kept in their room state, as a host daemon
  // does when it starts. Without it, a restart of `irt dev` would leave them unfired until a
  // connection woke the room.
  private rearmAlarms(): void {
    for (const project of this.opts.storage.projects()) {
      for (const id of this.opts.storage.rooms(project)) {
        const { base, log } = this.opts.storage.load(project, id);
        if (base.length === 0) continue;
        let alarm: number | undefined;
        try {
          alarm = decodeRoomState(base, log).alarm;
        } catch {
          // A room whose state won't load fails when it wakes, which says why.
          continue;
        }
        if (alarm !== undefined) this.alarmAt(project, id, alarm);
      }
    }
  }

  private newHost(): ParentedHost {
    let host: ParentedHost | undefined;
    // Frames from a replaced host are ignored, as a host daemon ignores a dead room host.
    const out = (f: HostFrame) => host === this.host && this.fromHost(f);
    if (this.opts.host) host = this.opts.host(out);
    else {
      const defs = Object.fromEntries([...this.types].flatMap(([name, t]) => (t.room ? [[name, t.room]] : [])));
      const clock = this.opts.hostClock;
      const standard = new RoomHost(defs, out, clock ?? this.clock, this.opts.build ?? "local", this.opts.trace, this.opts.env && projectEnv(this.opts.env));
      standard.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
      const inner: ParentedHost = clock ? { handle: (f) => clock.defer(() => standard.handle(f)), room: (p, id) => standard.room(p, id), close: () => standard.close() } : standard;
      const nativeTypes = Object.fromEntries([...this.types].flatMap(([name, t]) => (t.native ? [[name, t]] : [])));
      host = Object.keys(nativeTypes).length === 0 ? inner : splitHost(inner, new NativeHost(nativeTypes, out, this.clock), new Set(Object.keys(nativeTypes)));
    }
    return host;
  }

  /** Runs a data service operation for a project, with its `data` settings, as the data service does. */
  query(project: string, caller: DataCaller, op: unknown): DataReply {
    if (!this.configured.has(project)) {
      this.data.configure(project, this.opts.settings?.data);
      this.configured.add(project);
    }
    return this.data.query(project, caller, op);
  }

  /**
   * A client's data call with no token, as the router answers it: a leaderboard read when the
   * project's `players.readLeaderboardsWithoutToken` is on, else undefined, which is a 401.
   */
  queryWithoutToken(project: string, op: unknown): DataReply | undefined {
    if (!this.settings.players.readLeaderboardsWithoutToken || !readsWithoutToken(op)) return undefined;
    return this.query(project, { kind: "client" }, op);
  }

  /** Mints a guest, as `POST /v1/guest` on the router does. */
  guest(project: string): { token: string; player: string } {
    if (!ID.test(project)) throw new LocalError(400, "invalid", "invalid project");
    if (!this.settings.players.guests) throw new LocalError(403, "forbidden", "the project doesn't allow guests");
    const player = `guest:${randomId()}`;
    return { token: this.token(project, player, {}, GUEST_LIFETIME), player };
  }

  /** The rooms running or waking now. */
  runningRooms(): RoomSummary[] {
    return [...this.rooms.values()].map((r) => ({
      project: r.project,
      id: r.id,
      generation: r.generation,
      status: r.status,
      tick: this.host.room(r.project, r.id)?.tick ?? 0,
      connections: r.clients.size,
    }));
  }

  /** A running room's connections, state, entities and trace, with its profile from the last `stats` frame. */
  inspectRoom(project: string, id: string): (Omit<RoomSummary, "connections"> & RoomInspection & { profile: ProfileSummary | null }) | undefined {
    const r = this.rooms.get(`${project}/${id}`);
    const rt = this.host.room(project, id);
    if (!r || !rt || rt.address.generation !== r.generation) return undefined;
    const profile = this.lastStats?.rooms.find((s) => s.project === project && s.id === id && s.generation === r.generation)?.profile ?? null;
    return { project, id, generation: r.generation, status: r.status, ...rt.inspect(), profile };
  }

  /** A room's type, from its record; undefined for a room without one. */
  roomType(project: string, id: string): string | undefined {
    const record = this.opts.storage.record(project, id);
    return record && (record.type ?? DEFAULT_ROOM_TYPE);
  }

  /** A room's state as storage holds it, with the tick it's at when running; undefined for a room without a record. */
  roomState(project: string, id: string): { base: Uint8Array; log: Uint8Array[]; tick: number } | undefined {
    if (!this.opts.storage.record(project, id)) return undefined;
    return { ...this.opts.storage.load(project, id), tick: this.host.room(project, id)?.tick ?? 0 };
  }

  /**
   * Puts a room back to a state `roomState` gave, for the dev panel. A running room stops without
   * saving and starts again from it, and its connections close with 4008 so clients reconnect
   * at once. Returns false for a room without a record.
   */
  restoreState(project: string, id: string, state: { base: Uint8Array; log: readonly Uint8Array[] }): boolean {
    const storage = this.opts.storage;
    if (!storage.record(project, id)) return false;
    const r = this.rooms.get(`${project}/${id}`);
    if (r) {
      for (const c of [...r.clients.values(), ...r.held, ...r.slept]) this.closeClient(c, CloseCode.RoomMoved, "room state restored");
      this.clock.clearTimeout(r.idle);
      this.host.handle({ type: "stop-room", room: address(r), save: false });
      this.rooms.delete(`${project}/${id}`);
    }
    storage.writeBase(project, id, state.base);
    for (const batch of state.log) storage.append(project, id, batch);
    if (r) this.startRoom(project, id);
    return true;
  }

  /** Signs a token for a player, as a tenant's backend would. */
  token(project: string, player: string, extra: { room?: string; meta?: unknown } = {}, lifetime = DAY): string {
    const iat = Math.floor(this.clock.wall() / 1000);
    const guest = player.startsWith("guest:");
    const key = guest ? this.opts.guestKey : this.opts.signingKeys[0]!;
    return signToken(key, { sub: player, aud: project, prj: project, iat, exp: iat + lifetime, ...extra }, guest ? GUEST_KEY_ID : undefined);
  }

  /**
   * The claims of a token the router would accept for `project`: a guest token signed with the
   * guest key, or a player token signed with a signing key, unexpired and within its lifetime.
   */
  verify(token: string, project: string): Record<string, unknown> | undefined {
    const guest = claimsGuest(token);
    let claims: Record<string, unknown> | undefined;
    if (guest) claims = verifyToken(this.opts.guestKey, token, GUEST_KEY_ID);
    else for (const key of this.opts.signingKeys) claims ??= verifyToken(key, token);
    if (!claims) return undefined;
    const { sub, iat, exp } = claims;
    const now = this.clock.wall() / 1000;
    if (typeof sub !== "string" || !tokenIsFor(claims, project) || typeof iat !== "number" || typeof exp !== "number") return undefined;
    if (exp <= now || iat > now + SKEW || exp - iat > (guest ? GUEST_LIFETIME : DAY)) return undefined;
    if (!guest && (sub.length === 0 || Buffer.byteLength(sub) > 128 || isBot(sub))) return undefined;
    return claims;
  }

  status(project: string, id: string): RoomStatus | undefined {
    const r = this.rooms.get(`${project}/${id}`);
    if (r) return r.status;
    if (this.stops.has(`${project}/${id}`)) return "stopped";
    return this.opts.storage.record(project, id) ? "hibernated" : undefined;
  }

  /** Why and at which tick the room last stopped, if it stopped from an error. */
  stopped(project: string, id: string): { reason: string; tick: number } | undefined {
    return this.stops.get(`${project}/${id}`);
  }

  /** Takes a client socket; one opened on a room URL passes the room its path names. */
  accept(socket: ClientSocket, path?: RoomPath): ClientHandle {
    const c = new Client(socket, path);
    return {
      message: (data) => this.fromClient(c, data),
      closed: (code) => this.detach(c, code),
    };
  }

  createRoom(project: string, opts: NewRoom): { id: string; joinCode: string | null } {
    if (!ID.test(project)) throw new LocalError(400, "invalid", "invalid project");
    if (!this.settings.players.createRooms) throw new LocalError(403, "forbidden", "the project doesn't let clients create rooms");
    return this.newRoom(project, opts);
  }

  private newRoom(project: string, opts: NewRoom): { id: string; joinCode: string | null } {
    const id = opts.id ?? randomId();
    if (!ID.test(id)) throw new LocalError(400, "invalid", "room IDs are 1 to 64 characters of A-Z, a-z, 0-9, _ and -");
    const type = this.typeFor(opts.type);
    this.checkMaxPlayers(opts.maxPlayers, type);
    let joinCode: string | null = null;
    if (opts.joinCode) {
      do joinCode = Array.from(randomBytes(6), (b) => CODE_CHARS[b % CODE_CHARS.length]).join("");
      while (!this.opts.storage.writeCode(project, joinCode, id));
    }
    const record: RoomRecord = {
      created: this.clock.wall(),
      generation: 0,
      public: opts.public ?? false,
      meta: opts.meta ?? null,
      creator: opts.creator ?? null,
      joinCode,
      ...this.fromType(type, opts.maxPlayers),
      ...(opts.handoff ? { handoff: opts.handoff } : {}),
    };
    if (!this.opts.storage.writeRecord(project, id, record, true)) throw new LocalError(409, "exists", `room ${id} exists`);
    this.cancelExpiry(project, id);
    return { id, joinCode };
  }

  /** The type a new room gets: the one named, else `default`; a type the build lacks is refused. */
  private typeFor(given: string | undefined): string {
    const name = given ?? DEFAULT_ROOM_TYPE;
    if (this.types.has(name)) return name;
    const list = [...this.types.keys()].join(", ");
    throw new LocalError(
      400,
      "invalid",
      given === undefined ? `the build has no default room type; name one of its types: ${list}` : `the build has no room type ${JSON.stringify(given)}; its types are ${list}`,
    );
  }

  private connectionLimit(type: string): number {
    return CONNECTION_LIMITS[this.sizeOf(type)];
  }

  private sizeOf(type: string) {
    return this.types.get(type)?.size ?? this.settings.rooms.size;
  }

  /** A native type's lobby settings. */
  private lobbyOf(type: string): ResolvedLobby | undefined {
    const t = this.types.get(type);
    return t?.native && t.lobby ? resolveLobby({ ...t.lobby, bots: t.lobby.bots ?? undefined }, `${type}.lobby`, t.size) : undefined;
  }

  /** A type's schema: its room definition's, or a native type's, the empty schema when it has none. */
  schemaOf(type: string): Schema {
    const t = this.types.get(type);
    return (t?.native ? t.schema : t?.room.schema) ?? defineSchema({});
  }

  private checkMaxPlayers(maxPlayers: number | undefined, type: string): void {
    const limit = this.connectionLimit(type);
    if (maxPlayers !== undefined && !(Number.isInteger(maxPlayers) && maxPlayers >= 1 && maxPlayers <= limit)) {
      throw new LocalError(400, "invalid", `maxPlayers must be 1 to ${limit}, the room size's connection limit`);
    }
  }

  /**
   * What a new room's record takes from its type, as the router writes it: the type, its
   * retention, and its `maxPlayers` clamped to the size's connection limit when the caller gave
   * none, since the project's size can be below the one the type was declared for.
   */
  private fromType(type: string, maxPlayers: number | undefined): Pick<RoomRecord, "type" | "maxPlayers" | "retention"> {
    const t = this.types.get(type);
    // A lobby's seats are its lobby settings' maxPlayers.
    const declared = t?.maxPlayers ?? this.lobbyOf(type)?.maxPlayers;
    const inherited = declared === undefined ? null : Math.min(declared, this.connectionLimit(type));
    return {
      ...(type === DEFAULT_ROOM_TYPE ? {} : { type }),
      maxPlayers: maxPlayers ?? inherited,
      ...(t?.retention === undefined ? {} : { retention: t.retention }),
    };
  }

  private capacity(record: RoomRecord | undefined): number {
    const limit = this.connectionLimit(record?.type ?? DEFAULT_ROOM_TYPE);
    return Math.min(limit, record?.maxPlayers ?? limit);
  }

  /** A room's retention: its own, from its record, else the project's. */
  private retention(record: RoomRecord | undefined): string {
    return record?.retention ?? this.settings.rooms.retention;
  }

  /** A clip's file when its room shared it, as the router's client HTTP API serves it. */
  sharedClip(project: string, room: string, id: string): Uint8Array | undefined {
    const storage = this.opts.storage;
    if (![project, room, id].every((s) => ID.test(s)) || !storage.clipShared?.(project, room, id)) return undefined;
    return storage.readReplay(project, room, "clips", id);
  }

  /** The room a join code names, whatever its case. */
  roomForCode(project: string, given: string): string | undefined {
    if (!this.settings.players.createRooms) throw new LocalError(403, "forbidden", "the project doesn't let clients use join codes");
    const code = given.trim().toUpperCase();
    if (!ID.test(project) || !JOIN_CODE.test(code)) return undefined;
    const id = this.opts.storage.code(project, code);
    return id && this.opts.storage.record(project, id) ? id : undefined;
  }

  /** The project's active public rooms, of `type` when given. */
  publicRooms(project: string, type?: string): PublicRoom[] {
    if (!this.settings.players.listPublic) throw new LocalError(403, "forbidden", "the project doesn't let clients list public rooms");
    const out: PublicRoom[] = [];
    for (const r of this.rooms.values()) {
      if (r.project !== project || r.status !== "active" || (type !== undefined && r.type !== type)) continue;
      const record = this.opts.storage.record(project, r.id);
      if (record?.public) out.push({ id: r.id, players: r.clients.size, maxPlayers: r.capacity, type: r.type, meta: record.meta });
    }
    return out;
  }

  /**
   * Picks the public room of `type`, else `default`, with the most players and held slots that has
   * space and whose meta has `meta`'s top-level values: a running one, else a hibernated one, else
   * a new public room with `meta` and `maxPlayers`. A room is full at its size's connection limit or its own `maxPlayers`.
   * Holds a slot in it until a client connects to it or 10 seconds pass.
   */
  quickJoin(project: string, opts: { type?: string; meta?: Record<string, unknown>; maxPlayers?: number; creator?: string } = {}): { id: string; joinCode: string | null } {
    const { meta, maxPlayers, creator } = opts;
    if (!ID.test(project)) throw new LocalError(400, "invalid", "invalid project");
    if (!this.settings.players.quickJoin) throw new LocalError(403, "forbidden", "the project doesn't let clients quick join");
    if (meta !== undefined && !isObject(meta)) throw new LocalError(400, "invalid", "meta must be an object");
    const type = this.typeFor(opts.type);
    this.checkMaxPlayers(maxPlayers, type);
    const picked = this.pickPublic(project, type, meta, 1) ?? this.newRoom(project, { type, public: true, meta: meta ?? null, maxPlayers, creator });
    this.hold(project, picked.id, 1);
    return { id: picked.id, joinCode: picked.joinCode };
  }

  /** The public room of `type` whose meta matches with space for `need` more, as quick join picks it. */
  private pickPublic(project: string, type: string, meta: Record<string, unknown> | undefined, need: number): { id: string; joinCode: string | null } | undefined {
    const filter = Object.entries(meta ?? {});
    const now = this.clock.now();
    let best: { id: string; joinCode: string | null; rank: [number, number] } | undefined;
    for (const id of this.opts.storage.rooms(project).sort()) {
      const record = this.opts.storage.record(project, id);
      if (!record?.public || (record.type ?? DEFAULT_ROOM_TYPE) !== type || !filter.every(([k, v]) => hasValue(record.meta, k, v))) continue;
      const r = this.rooms.get(`${project}/${id}`);
      const occupied = (r ? r.clients.size + r.held.length : 0) + this.holds(`${project}/${id}`, now);
      if (occupied + need > this.capacity(record)) continue;
      const rank: [number, number] = [r ? 1 : 0, occupied];
      if (!best || rank[0] > best.rank[0] || (rank[0] === best.rank[0] && rank[1] > best.rank[1])) best = { id, joinCode: record.joinCode, rank };
    }
    return best && { id: best.id, joinCode: best.joinCode };
  }

  private hold(project: string, id: string, n: number): void {
    const k = `${project}/${id}`;
    const until = this.clock.now() + QUICK_JOIN_HOLD;
    this.held.set(k, [...(this.held.get(k) ?? []), ...Array<number>(n).fill(until)]);
  }

  /**
   * Moves people, and a lobby's bots, from room `r` into another room, as the router does for a
   * `handoff` frame: a lobby's from its type's settings, room code's from the frame. Answers
   * with `handoff-reply`.
   */
  private handoff(r: RunningRoom, request: number, json: string): void {
    const host = this.host;
    const answer = (reply: HandoffReply) =>
      queueMicrotask(() => host.handle({ type: "handoff-reply", room: address(r), request, json: JSON.stringify(reply) }));
    let req: unknown;
    try {
      req = JSON.parse(json);
    } catch {
      return answer({ error: "invalid" });
    }
    const lobby = this.lobbyOf(r.type);
    if (!isObject(req) || !Array.isArray(req.players) || !Array.isArray(req.bots)) return answer({ error: "invalid" });
    // Only a lobby brings bots, and a native room without lobby settings asks for nothing.
    if (!lobby && (this.types.get(r.type)?.native || req.bots.length > 0)) return answer({ error: "invalid" });
    const record = this.opts.storage.record(r.project, r.id);
    let to: { type: string; quickJoin: boolean; meta: unknown };
    if (lobby) to = { type: lobby.to.type, quickJoin: lobby.to.quickJoin, meta: record?.meta ?? null };
    else {
      const t = req.to;
      if (!isObject(t) || typeof t.type !== "string" || (t.meta !== undefined && !isObject(t.meta))) return answer({ error: "invalid" });
      to = { type: t.type, quickJoin: t.quickJoin === true, meta: t.meta ?? null };
    }
    if (!this.types.has(to.type)) return answer({ error: "invalid" });
    const stay = lobby ? lobby.stay : req.stay === true;
    const entry = (p: unknown): HandoffPlayer | undefined =>
      isObject(p) && typeof p.id === "string" ? { id: p.id, name: typeof p.name === "string" ? p.name : "", status: p.status ?? null } : undefined;
    // People who aren't connected are left out, as if they'd left.
    const clients = new Map<string, Client>();
    const people: HandoffPlayer[] = [];
    for (const p of req.players.map(entry)) {
      const c = p && !isBot(p.id) && !clients.has(p.id) ? [...r.clients.values()].find((c) => c.player === p.id) : undefined;
      if (!c) continue;
      clients.set(p!.id, c);
      people.push(p!);
    }
    const bots = req.bots.map(entry).filter((b): b is HandoffPlayer => b !== undefined && isBot(b.id));
    if (bots.length !== req.bots.length || (lobby && bots.length > lobby.maxPlayers - people.length)) return answer({ error: "invalid" });
    if (people.length === 0 || (lobby && people.length + bots.length < lobby.minPlayers)) return answer({ error: "players" });
    // Counted per player once every other check passed, as the router does. Its limit per client
    // address isn't kept here, where every client shares one.
    const now = this.clock.now();
    const recent = (player: string) => (this.handoffTimes.get(`${r.project}/${player}`) ?? []).filter((t) => t > now - MINUTE);
    const over = people.filter((p) => recent(p.id).length >= HANDOFF_RATE).map((p) => p.id);
    if (over.length > 0) return answer({ error: "limit", players: over });
    for (const p of people) this.handoffTimes.set(`${r.project}/${p.id}`, [...recent(p.id), now]);
    for (const [k, times] of this.handoffTimes) if (times.at(-1)! <= now - MINUTE) this.handoffTimes.delete(k);
    const meta = isObject(to.meta) ? to.meta : undefined;
    let target: { id: string };
    try {
      if (to.quickJoin) {
        // A quick join brings people only, into a room that may already be running.
        target = this.pickPublic(r.project, to.type, meta, people.length) ?? this.newRoom(r.project, { type: to.type, public: true, meta: to.meta });
      } else {
        const behaviour = bots.length > 0 ? lobby?.bots?.behaviour : undefined;
        const handoff: Handoff = { lobby: r.id, players: people, bots, ...(behaviour ? { behaviour } : {}) };
        target = this.newRoom(r.project, { type: to.type, meta: to.meta, maxPlayers: people.length + bots.length, handoff });
      }
    } catch (e) {
      return answer({ error: e instanceof LocalError && e.status === 400 ? "invalid" : "unavailable" });
    }
    this.hold(r.project, target.id, people.length);
    const roomType = to.type === DEFAULT_ROOM_TYPE ? "" : to.type;
    for (const c of clients.values()) c.socket.send(encodeServer({ type: "handoff", room: target.id, roomType, stay }));
    answer({ room: target.id, type: to.type });
  }

  /** Whether `player`'s token bound to room `bound` is good for `room` too: a handoff from `bound` created `room` with the player in it. */
  private handedOffFrom(project: string, room: string, player: string, bound: unknown): boolean {
    const h = this.opts.storage.record(project, room)?.handoff;
    return !!h && h.lobby === bound && h.players.some((p) => p.id === player);
  }

  private holds(k: string, now: number): number {
    const live = (this.held.get(k) ?? []).filter((t) => t > now);
    if (live.length > 0) this.held.set(k, live);
    else this.held.delete(k);
    return live.length;
  }

  /** Asks the room host to hibernate a room now. */
  hibernate(project: string, id: string): void {
    const r = this.rooms.get(`${project}/${id}`);
    if (!r || r.status !== "active") return;
    r.status = "hibernating";
    this.clock.clearTimeout(r.idle);
    this.host.handle({ type: "hibernate-room", room: address(r) });
  }

  /**
   * Hibernates a room while holding its connections, as a room that asks to sleep does; the next
   * thing one of them does wakes it. Does nothing when the room isn't active, the parent is
   * draining or the room's alarm is near. Returns whether it sleeps.
   */
  sleep(project: string, id: string): boolean {
    const r = this.rooms.get(`${project}/${id}`);
    if (!r || r.status !== "active" || this.draining || (r.alarm !== undefined && r.alarm <= this.clock.wall() + ALARM_HOLD)) return false;
    r.status = "hibernating";
    r.sleeping = true;
    this.clock.clearTimeout(r.idle);
    this.host.handle({ type: "hibernate-room", room: address(r), sleep: true });
    return true;
  }

  /** Wakes a hibernated room with no connection, as a server API call would. */
  /** Starts or wakes a room with no connection; one never created is made of `type`. */
  wake(project: string, id: string, type?: string): void {
    if (!this.rooms.has(`${project}/${id}`)) this.startOrWake(project, id, "api", type);
  }

  /** Starts a hibernated room, reopening its held connections when it was asleep. */
  private startOrWake(project: string, id: string, reason: WakeReason, type?: string): RunningRoom {
    const held = this.asleep.get(`${project}/${id}`);
    this.asleep.delete(`${project}/${id}`);
    const r = this.startRoom(project, id, undefined, reason, type);
    for (const c of held ?? []) {
      c.room = r;
      c.welcomed = false;
    }
    r.slept = held ?? [];
    return r;
  }

  /**
   * Takes what a client sends while its room sleeps, as the router does: answers a ping, drops
   * what may be lost, and holds the rest, which wakes the room.
   */
  private holdFrame(c: Client, data: Uint8Array): void {
    const held = (c.held ??= { frames: [], bytes: 0 });
    const type = data[0];
    if (type === CLIENT_MESSAGE_TYPES.ping) {
      let m;
      try {
        m = decodeClient(data);
      } catch {
        return this.closeClient(c, CloseCode.VersionUnsupported, "malformed ping");
      }
      if (m.type === "ping") c.socket.send(encodeServer({ type: "pong", clientTime: m.clientTime, tick: 0, serverTime: this.clock.wall() }));
      return;
    }
    if (type === CLIENT_MESSAGE_TYPES.unreliable || type === CLIENT_MESSAGE_TYPES.input || type === CLIENT_MESSAGE_TYPES.typedInput) return;
    if (held.frames.length >= HELD_FRAMES || held.bytes + data.length > HELD_BYTES) {
      return this.closeClient(c, CloseCode.Kicked, "sent too much while the room slept");
    }
    held.frames.push(data);
    held.bytes += data.length;
    this.heldWakes(c.room!);
  }

  /** Something a held connection did wakes its sleeping room, or the room once it's saved. */
  private heldWakes(r: RunningRoom): void {
    if (this.asleep.has(`${r.project}/${r.id}`)) this.startOrWake(r.project, r.id, "message");
    else if (r.sleeping) r.wakeAfterSleep = true;
  }

  /** Sends a server API call to a room; it must be active. */
  api(project: string, id: string, call: unknown): Promise<{ ok: boolean; result: unknown }> {
    const r = this.rooms.get(`${project}/${id}`);
    if (!r || r.status !== "active") return Promise.reject(new Error(`room ${project}/${id} isn't active`));
    const request = this.nextApi++;
    return new Promise((resolve) => {
      this.apiCalls.set(request, ({ ok, result }) => resolve({ ok, result: JSON.parse(result) }));
      this.host.handle({ type: "api", room: address(r), request, call: JSON.stringify(call) });
    });
  }

  /**
   * Replaces the room host as if it crashed: its rooms restart in a new one from the room state
   * held here, and their connections close with 4008 so clients reconnect at once.
   */
  restartHost(): void {
    this.host.close();
    this.abandonCalls("the room host crashed before the room answered");
    this.host = this.newHost();
    const running = [...this.rooms.values()];
    this.rooms.clear();
    for (const r of running) {
      for (const c of [...r.clients.values(), ...r.held, ...r.slept]) this.closeClient(c, CloseCode.RoomMoved, "room host restarted");
      this.clock.clearTimeout(r.idle);
      if (r.status !== "hibernating") this.startRoom(r.project, r.id);
    }
  }

  /**
   * Hibernates every room, as draining a room host does, and resolves once each has saved.
   * Connections close with 1001 and new ones are refused, so clients reconnect with backoff to
   * whatever serves the rooms next. Rooms still starting or waking stop without saving.
   */
  drain(): Promise<void> {
    const done = new Promise<void>((resolve) => (this.draining = resolve));
    for (const c of [...this.asleep.values()].flat()) this.closeClient(c, 1001, "room host draining");
    for (const r of [...this.rooms.values()]) {
      for (const c of [...r.clients.values(), ...r.held]) this.closeClient(c, 1001, "room host draining");
      if (r.status === "active") this.hibernate(r.project, r.id);
      else if (r.status !== "hibernating") {
        this.host.handle({ type: "stop-room", room: address(r), save: false });
        this.rooms.delete(`${r.project}/${r.id}`);
      }
    }
    this.settle();
    return done;
  }

  private settle(): void {
    if (this.draining && this.rooms.size === 0) this.draining();
  }

  /** Stops every room without saving and closes every connection. */
  close(): void {
    for (const c of [...this.asleep.values()].flat()) this.closeClient(c, 1001, "server closing");
    this.asleep.clear();
    for (const r of this.rooms.values()) {
      this.clock.clearTimeout(r.idle);
      for (const c of [...r.clients.values(), ...r.held, ...r.slept]) this.closeClient(c, 1001, "server closing");
    }
    this.rooms.clear();
    this.host.close();
    this.abandonCalls("server closing");
  }

  /** Answers with an error the server API calls a closed room host will never answer. */
  private abandonCalls(why: string): void {
    for (const answer of this.apiCalls.values()) answer({ ok: false, result: JSON.stringify(why) });
    this.apiCalls.clear();
  }

  private fromClient(c: Client, data: Uint8Array): void {
    if (c.done) return;
    if (data.length > MAX_MESSAGE + 64) return this.closeClient(c, CloseCode.LimitExceeded, "message too large");
    const now = this.clock.now();
    if (now - c.windowStart >= 1000) {
      c.windowStart = now;
      c.windowCount = 0;
    }
    if (++c.windowCount > MAX_RATE) return this.closeClient(c, CloseCode.LimitExceeded, "too many messages");
    if (!c.room) return this.hello(c, data);
    if (c.held || (c.room.sleeping && c.welcomed)) return this.holdFrame(c, data);
    if (!c.welcomed) return this.closeClient(c, CloseCode.LimitExceeded, "message before welcome");
    const r = c.room;
    if (r.status !== "active") return;
    this.host.handle({ type: "data", room: address(r), connection: c.connection, flags: 0, payload: data });
  }

  private hello(c: Client, data: Uint8Array): void {
    let m;
    try {
      m = decodeClient(data);
    } catch {
      return this.closeClient(c, CloseCode.VersionUnsupported, "expected hello");
    }
    if (m.type !== "hello") return this.closeClient(c, CloseCode.VersionUnsupported, "expected hello");
    // As the router does, before anything else in hello.
    if (c.path && (c.path.project !== m.project || c.path.room !== m.room)) {
      const why = `hello names room ${m.project}/${m.room}, but the connection is for room ${c.path.project}/${c.path.room}`;
      return this.closeClient(c, CloseCode.RoomNotFound, why);
    }
    if (this.draining) return this.closeClient(c, 1001, "room host draining");
    if (m.version < MIN_PROTOCOL_VERSION) {
      return this.closeClient(c, CloseCode.VersionUnsupported, `protocol version ${m.version} isn't supported`);
    }
    // This server is its rooms' room host too, so the connection speaks the lower of the two.
    c.protocol = Math.min(m.version, PROTOCOL_VERSION);
    c.resume = m.resume ?? 0;
    if (!ID.test(m.project) || !ID.test(m.room)) return this.closeClient(c, CloseCode.RoomNotFound, "invalid project or room ID");
    const k = `${m.project}/${m.room}`;
    // As the router does: the client's type, or default, must be the room's and one of the build's.
    const wanted = m.roomType ?? DEFAULT_ROOM_TYPE;
    const running = this.rooms.get(k);
    const record = running ? undefined : this.opts.storage.record(m.project, m.room);
    const roomType = running?.type ?? (record && (record.type ?? DEFAULT_ROOM_TYPE));
    const type = this.types.get(wanted);
    const list = [...this.types.keys()].join(", ");
    if (roomType !== undefined && roomType !== wanted) {
      return this.closeClient(c, CloseCode.RoomTypeMismatch, `room ${m.room} is of room type ${roomType}, not ${wanted}`);
    }
    if (!type) {
      const why = m.roomType ? `the build has no room type ${m.roomType}; its types are ${list}` : `the build has no default room type; connect with one of its types: ${list}`;
      return this.closeClient(c, CloseCode.RoomTypeMismatch, why);
    }
    const hash = this.schemaOf(wanted).hash;
    if (m.schemaHash !== hash) return this.closeClient(c, CloseCode.SchemaMismatch, schemaMismatch(m.schemaHash, hash));
    const verified = m.token === "" ? undefined : this.verify(m.token, m.project);
    const bound = verified?.room;
    const claims =
      verified && (bound === undefined || bound === m.room || this.handedOffFrom(m.project, m.room, String(verified.sub), bound)) ? verified : undefined;
    const sub = claims?.sub as string | undefined;
    const valid = claims !== undefined && sub !== undefined;
    const guest = m.token === "" || (valid ? sub.startsWith("guest:") : claimsGuest(m.token));
    if (guest) {
      if (!this.settings.players.guests) return this.closeClient(c, CloseCode.TokenInvalid, "the project doesn't allow guests; join with a player token");
      // As the router does: a valid guest token keeps its player ID and is renewed, and an
      // expired one starts a new guest rather than locking the browser out.
      c.player = valid ? sub : `guest:${randomId()}`;
      c.guestToken = this.token(m.project, c.player, {}, GUEST_LIFETIME);
    } else {
      if (!valid) return this.closeClient(c, CloseCode.TokenInvalid, "token invalid or expired");
      c.player = sub;
      c.meta = claims.meta === undefined ? "" : JSON.stringify(claims.meta);
      if (c.meta.length > MAX_META) return this.closeClient(c, CloseCode.TokenInvalid, "token meta is over 1 KB");
    }
    if (!this.rooms.has(k) && !this.settings.players.createRooms && !this.opts.storage.record(m.project, m.room)) {
      return this.closeClient(c, CloseCode.RoomNotFound, `room ${m.room} doesn't exist, and the project doesn't let clients create rooms`);
    }
    // The player's held connection gives way to the new one, which wakes the room.
    for (const other of [...(this.asleep.get(k) ?? []), ...(this.rooms.get(k)?.slept ?? [])]) {
      if (other.player === c.player) this.closeClient(other, CloseCode.Superseded, "the player connected again");
    }
    const r = this.rooms.get(k) ?? (this.asleep.has(k) ? this.startOrWake(m.project, m.room, "connect") : this.startRoom(m.project, m.room, { player: c.player, type: wanted }));
    c.room = r;
    this.held.get(k)?.shift();
    if (r.status === "active") {
      this.open(r, c);
      return;
    }
    r.held.push(c);
    // A room starting for the first time has no room state to load, so it isn't waking.
    if (r.status !== "starting") {
      c.sentWaking = true;
      c.socket.send(encodeServer({ type: "status", status: "waking" }));
    }
  }

  /** Starts a room, creating its record for `connecting`, the client whose hello creates it. */
  private startRoom(project: string, id: string, connecting?: { player: string; type: string }, reason: WakeReason = "connect", type?: string): RunningRoom {
    const storage = this.opts.storage;
    const record: RoomRecord = storage.record(project, id) ?? {
      created: this.clock.wall(),
      generation: 0,
      public: false,
      meta: null,
      creator: connecting?.player ?? null,
      joinCode: null,
      ...this.fromType(connecting?.type ?? type ?? DEFAULT_ROOM_TYPE, undefined),
    };
    record.generation++;
    storage.writeRecord(project, id, record);
    this.stops.delete(`${project}/${id}`);
    this.cancelExpiry(project, id);
    this.cancelAlarm(project, id);
    const r: RunningRoom = {
      project,
      id,
      type: record.type ?? DEFAULT_ROOM_TYPE,
      generation: record.generation,
      status: "waking",
      tickRate: 0,
      clients: new Map(),
      held: [],
      nextConnection: 1,
      idle: undefined,
      capacity: this.capacity(record),
      recording: undefined,
      alarm: undefined,
      sleeping: false,
      wakeAfterSleep: false,
      slept: [],
    };
    this.rooms.set(`${project}/${id}`, r);
    const { base, log } = storage.load(project, id);
    if (base.length === 0 && log.length === 0) r.status = "starting";
    this.host.handle({
      type: "start-room",
      room: address(r),
      base,
      log,
      joinCode: record.joinCode,
      maxSpeakers: this.settings.voice.maxSpeakers,
      meta: record.meta == null ? null : JSON.stringify(record.meta),
      creator: record.creator ?? null,
      roomType: record.type ?? null,
      maxPlayers: r.capacity,
      size: this.sizeOf(r.type),
      handoff: record.handoff ? JSON.stringify(record.handoff) : null,
      reason,
    });
    return r;
  }

  private open(r: RunningRoom, c: Client): void {
    const again = [...r.clients.values()].filter((other) => other.player === c.player);
    if (again.length === 0 && r.clients.size >= r.capacity) return this.closeClient(c, CloseCode.RoomFull, `the room has ${r.capacity} connections, its limit`);
    for (const other of again) this.closeClient(other, CloseCode.Superseded, "the player connected again");
    c.connection = r.nextConnection++;
    c.welcomed = true;
    r.clients.set(c.connection, c);
    this.clock.clearTimeout(r.idle);
    r.idle = undefined;
    this.welcome(r, c);
    this.host.handle({
      type: "open",
      room: address(r),
      connection: c.connection,
      player: c.player,
      meta: c.meta,
      schemaHash: this.schemaOf(r.type).hash,
      client: { protocol: c.protocol, resume: c.resume },
    });
  }

  /** Sends a client the room's `welcome`, and its voice token when the project has voice. */
  private welcome(r: RunningRoom, c: Client): void {
    const tick = this.host.room(r.project, r.id)?.tick ?? 0;
    c.socket.send(
      encodeServer({
        type: "welcome",
        connection: c.connection,
        player: c.player,
        guestToken: c.guestToken,
        generation: r.generation,
        tickRate: r.tickRate,
        tick,
        version: c.protocol,
      }),
    );
    const livekit = this.opts.livekit;
    if (livekit && this.settings.voice.enabled) {
      const token = voiceToken(livekit, r.project, r.id, c.player, Math.floor(this.clock.wall() / 1000));
      c.socket.send(encodeServer({ type: "voice", url: livekit.url, token }));
    }
  }

  private closeClient(c: Client, code: number, reason: string): void {
    if (c.done) return;
    c.socket.close(code, cutReason(reason));
    this.detach(c, code);
  }

  private detach(c: Client, code: number): void {
    if (c.done) return;
    c.done = true;
    const r = c.room;
    if (!r) return;
    r.held = r.held.filter((h) => h !== c);
    r.slept = r.slept.filter((h) => h !== c);
    const k = `${r.project}/${r.id}`;
    const asleep = this.asleep.get(k);
    if (asleep?.includes(c)) {
      // With no one left the room stays asleep, and its next wake runs onLeave for everyone it saved.
      const left = asleep.filter((h) => h !== c);
      if (left.length === 0) this.asleep.delete(k);
      else {
        this.asleep.set(k, left);
        this.heldWakes(r);
      }
      return;
    }
    if (r.sleeping && r.clients.get(c.connection) === c) {
      r.clients.delete(c.connection);
      if (r.clients.size > 0) r.wakeAfterSleep = true;
      return;
    }
    if (!c.welcomed || r.clients.get(c.connection) !== c) return;
    r.clients.delete(c.connection);
    if (r.status === "active") {
      this.host.handle({ type: "close", room: address(r), connection: c.connection, code });
      if (r.clients.size === 0) this.armIdle(r);
    }
  }

  private armIdle(r: RunningRoom): void {
    this.clock.clearTimeout(r.idle);
    r.idle = this.clock.setTimeout(() => this.idleOut(r), IDLE_HIBERNATE);
  }

  /** Hibernates, or deletes, a room with no connections, unless its alarm is near; then it checks again soon. */
  private idleOut(r: RunningRoom): void {
    if (r.clients.size !== 0 || r.status !== "active" || this.rooms.get(`${r.project}/${r.id}`) !== r) return;
    if (r.alarm !== undefined && r.alarm <= this.clock.wall() + ALARM_HOLD) {
      this.clock.clearTimeout(r.idle);
      r.idle = this.clock.setTimeout(() => this.idleOut(r), ALARM_HOLD_CHECK);
      return;
    }
    if (this.retention(this.opts.storage.record(r.project, r.id)) === "none") this.deleteRoom(r);
    else this.hibernate(r.project, r.id);
  }

  /**
   * Keeps a room's connections as it goes to sleep, telling those that read it. Something that
   * came for it meanwhile, or a connection that arrived, wakes it again at once.
   */
  private slept(r: RunningRoom): void {
    const k = `${r.project}/${r.id}`;
    const keep = retentionMs(this.retention(this.opts.storage.record(r.project, r.id))) ?? Infinity;
    this.expireAfter(r.project, r.id, keep + Math.max(0, (r.alarm ?? 0) - this.clock.wall()));
    if (r.alarm !== undefined) this.alarmAt(r.project, r.id, r.alarm);
    const held = [...r.clients.values()];
    for (const c of held) {
      c.held ??= { frames: [], bytes: 0 };
      c.socket.send(encodeServer({ type: "sleeping" }));
    }
    if (held.length > 0) this.asleep.set(k, held);
    this.settle();
    if (r.held.length === 0 && !r.wakeAfterSleep) return;
    const next = this.startOrWake(r.project, r.id, r.wakeAfterSleep ? "message" : "connect");
    for (const c of r.held) {
      c.room = next;
      next.held.push(c);
    }
  }

  /**
   * Reopens the connections held while a room slept, as the router does: each `open` with
   * `slept`, then `woken`, then each client's `welcome` and what it sent meanwhile.
   */
  private reopen(r: RunningRoom): void {
    const reopened = r.slept.filter((c) => !c.done);
    r.slept = [];
    const hash = this.schemaOf(r.type).hash;
    for (const c of reopened) {
      c.connection = r.nextConnection++;
      c.welcomed = true;
      r.clients.set(c.connection, c);
      this.host.handle({ type: "open", room: address(r), connection: c.connection, player: c.player, meta: c.meta, schemaHash: hash, client: { protocol: c.protocol, resume: c.resume }, slept: true });
    }
    // Sent on every start, as the router does after each wake it follows, so a room woken from
    // sleep with none of its connections held doesn't wait for it.
    this.host.handle({ type: "woken", room: address(r) });
    if (reopened.length === 0) return;
    for (const c of reopened) {
      if (c.done) continue;
      this.welcome(r, c);
      const frames = c.held?.frames ?? [];
      c.held = undefined;
      for (const payload of frames) this.host.handle({ type: "data", room: address(r), connection: c.connection, flags: 0, payload });
    }
    this.clock.clearTimeout(r.idle);
    r.idle = undefined;
  }

  /** Wakes a hibernated room at its alarm, with the reason `alarm`. */
  private alarmAt(project: string, id: string, at: number): void {
    const k = `${project}/${id}`;
    // setTimeout overflows past about 24.8 days, and an alarm can be a year ahead.
    const arm = () => {
      this.alarms.set(
        k,
        this.clock.setTimeout(() => {
          if (this.clock.wall() < at) return arm();
          this.alarms.delete(k);
          if (!this.rooms.has(k) && this.opts.storage.record(project, id)) this.startOrWake(project, id, "alarm");
        }, Math.min(Math.max(0, at - this.clock.wall()), MAX_TIMEOUT)),
      );
    };
    arm();
  }

  private cancelAlarm(project: string, id: string): void {
    this.clock.clearTimeout(this.alarms.get(`${project}/${id}`));
    this.alarms.delete(`${project}/${id}`);
  }

  /**
   * Deletes a hibernated room once it has stayed hibernated for its retention. Deployed, a
   * sweeper does it up to an hour later; here it happens on time, so tests can cross it.
   */
  private expireAfter(project: string, id: string, ms: number): void {
    if (!Number.isFinite(ms)) return;
    const k = `${project}/${id}`;
    const at = this.clock.now() + ms;
    // setTimeout overflows past about 24.8 days, and a retention can be 365.
    const arm = () => {
      this.expiries.set(
        k,
        this.clock.setTimeout(() => {
          if (this.clock.now() < at) return arm();
          this.expiries.delete(k);
          if (!this.rooms.has(k) && !this.asleep.has(k)) this.opts.storage.delete(project, id);
        }, Math.min(at - this.clock.now(), MAX_TIMEOUT)),
      );
    };
    arm();
  }

  /** Stops a room without saving and deletes its room state, as retention "none" does on idle. */
  private deleteRoom(r: RunningRoom): void {
    this.host.handle({ type: "stop-room", room: address(r), save: false });
    this.rooms.delete(`${r.project}/${r.id}`);
    this.cancelExpiry(r.project, r.id);
    this.cancelAlarm(r.project, r.id);
    this.opts.storage.delete(r.project, r.id);
  }

  private cancelExpiry(project: string, id: string): void {
    this.clock.clearTimeout(this.expiries.get(`${project}/${id}`));
    this.expiries.delete(`${project}/${id}`);
  }

  /**
   * Keeps the replay's last `seconds` as a clip: its chunks from the full state before them on.
   * With `share`, marks it shared unless its replay records private state or it's over
   * MAX_SHARED_CLIP_BYTES, as the host daemon does.
   */
  private clip(r: RunningRoom, replay: string, id: string, seconds: number, share: boolean): void {
    const storage = this.opts.storage;
    const file = decodeReplayFile(storage.readReplay(r.project, r.id, "replays", replay)!);
    const last = file.chunks.at(-1);
    if (!last || !ID.test(id)) return;
    // A room without ticks numbers its chunks on a clock of UNTICKED_REPLAY_RATE ticks a second.
    const from = Math.max(0, last.tick - seconds * (r.tickRate || UNTICKED_REPLAY_RATE));
    let start = file.chunks.findLastIndex((c) => c.flags & CHUNK_FULL && c.tick <= from);
    if (start < 0) start = file.chunks.findIndex((c) => c.flags & CHUNK_FULL);
    const chunks = file.chunks.slice(start).map((c) => encodeStoredChunk(c.flags, c.tick, c.records));
    const head = encodeReplayFileHead(Math.max(from, file.chunks[start]!.tick), file.headerBytes);
    const bytes = Buffer.concat([head, ...chunks]);
    if (!storage.appendReplay(r.project, r.id, "clips", id, bytes, true)) {
      console.error(JSON.stringify({ level: "error", project: r.project, room: r.id, msg: `clip ${id} wasn't kept: the room has a clip with that ID` }));
      return;
    }
    if (!share || !storage.shareClip) return;
    const why = file.header.private
      ? "its replay records private state"
      : bytes.length > MAX_SHARED_CLIP_BYTES
        ? `it's ${bytes.length} bytes, over the ${MAX_SHARED_CLIP_BYTES >> 20} MB a shared clip holds`
        : undefined;
    if (why) console.error(JSON.stringify({ level: "error", project: r.project, room: r.id, msg: `kept clip ${id} but didn't share it: ${why}` }));
    else storage.shareClip(r.project, r.id, id);
  }

  private fromHost(f: HostFrame): void {
    if (f.type === "stats") {
      this.lastStats = JSON.parse(f.json) as HostStats;
      return;
    }
    if (f.type === "room-host-hello") return;
    const r = this.rooms.get(`${f.room.project}/${f.room.id}`);
    if (!r || r.generation !== f.room.generation) return;
    const storage = this.opts.storage;
    switch (f.type) {
      case "handoff":
        this.handoff(r, f.request, f.json);
        break;
      case "query": {
        let reply: DataReply;
        try {
          reply = this.query(r.project, { kind: "room", room: r.id }, JSON.parse(f.json));
        } catch (e) {
          if (!(e instanceof SyntaxError)) throw e;
          reply = { ok: false, error: { code: "E_INVALID", message: "the operation isn't JSON" } };
        }
        // Answered after the call returns, as a parent across a socket would.
        const host = this.host;
        queueMicrotask(() => host.handle({ type: "query-reply", room: f.room, request: f.request, json: JSON.stringify(reply) }));
        break;
      }
      case "room-started": {
        r.status = "active";
        r.tickRate = f.tickRate;
        this.reopen(r);
        const held = r.held;
        r.held = [];
        for (const c of held) {
          if (c.sentWaking) c.socket.send(encodeServer({ type: "status", status: "active" }));
          this.open(r, c);
        }
        if (r.clients.size === 0) this.armIdle(r);
        break;
      }
      case "send": {
        r.clients.get(f.connection)?.socket.send(f.payload);
        break;
      }
      case "broadcast":
        for (const c of r.clients.values()) if (c.connection !== f.except) c.socket.send(f.payload);
        break;
      case "kick": {
        const c = r.clients.get(f.connection);
        if (c) this.closeClient(c, ROOM_CLOSE_CODES.has(f.code) ? f.code : CloseCode.Kicked, f.reason);
        break;
      }
      case "public": {
        const record = storage.record(r.project, r.id);
        if (record && record.public !== f.public) storage.writeRecord(r.project, r.id, { ...record, public: f.public });
        break;
      }
      case "store-base":
        storage.writeBase(r.project, r.id, f.base);
        break;
      case "store-append":
        storage.append(r.project, r.id, f.batch);
        break;
      case "room-hibernated": {
        storage.writeBase(r.project, r.id, f.base);
        this.rooms.delete(`${r.project}/${r.id}`);
        this.clock.clearTimeout(r.idle);
        if (r.sleeping) {
          this.slept(r);
          break;
        }
        // A pending alarm counts as activity, so retention runs from it when it's later.
        const keep = retentionMs(this.retention(storage.record(r.project, r.id))) ?? Infinity;
        this.expireAfter(r.project, r.id, keep + Math.max(0, (r.alarm ?? 0) - this.clock.wall()));
        if (r.alarm !== undefined) this.alarmAt(r.project, r.id, r.alarm);
        for (const c of [...r.clients.values()]) this.closeClient(c, CloseCode.RoomHibernated, "room hibernated");
        this.settle();
        // Connections that arrived while it hibernated wake it again.
        const held = r.held;
        if (held.length > 0) {
          const next = this.startRoom(r.project, r.id);
          for (const c of held) {
            c.room = next;
            next.held.push(c);
          }
        }
        break;
      }
      case "room-stopped":
        this.rooms.delete(`${r.project}/${r.id}`);
        this.clock.clearTimeout(r.idle);
        if (f.reason !== "stopped") {
          this.stops.set(`${r.project}/${r.id}`, { reason: f.reason, tick: this.host.room(r.project, r.id)?.tick ?? 0 });
        }
        for (const c of [...r.clients.values(), ...r.held]) this.closeClient(c, CloseCode.RoomStopped, "room stopped");
        this.settle();
        break;
      case "hibernate-request":
        if (!f.idle) this.hibernate(r.project, r.id);
        else if (r.clients.size === 0 && r.held.length === 0) this.idleOut(r);
        break;
      // Dropped, as a host daemon drops it, when the alarm is near or the room is hibernating.
      case "sleep-request":
        this.sleep(r.project, r.id);
        break;
      case "alarm":
        r.alarm = f.at > 0 ? f.at : undefined;
        break;
      case "replay-start":
        r.recording = ID.test(f.id) && storage.appendReplay(r.project, r.id, "replays", f.id, encodeReplayFileHead(0, f.header), true) ? f.id : null;
        if (r.recording === null) console.error(JSON.stringify({ level: "error", project: r.project, room: r.id, msg: `replay ${f.id} wasn't recorded: the room has a replay with that ID` }));
        break;
      case "replay-chunk":
        if (r.recording) storage.appendReplay(r.project, r.id, "replays", r.recording, encodeStoredChunk(f.flags, f.tick, f.records));
        break;
      case "replay-end":
        r.recording = undefined;
        break;
      case "clip":
        if (r.recording) this.clip(r, r.recording, f.id, f.seconds, f.share ?? false);
        break;
      case "api-reply":
        this.apiCalls.get(f.request)?.(f);
        this.apiCalls.delete(f.request);
        break;
    }
  }
}

export class LocalError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Whether `meta` is an object whose `key` holds a value equal to `want` as JSON values. */
function hasValue(meta: unknown, key: string, want: unknown): boolean {
  return isObject(meta) && Object.hasOwn(meta, key) && sameJson(meta[key], want);
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function sameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  if (isObject(a)) {
    if (!isObject(b) || Object.keys(a).length !== Object.keys(b).length) return false;
    return Object.keys(a).every((k) => Object.hasOwn(b, k) && sameJson(a[k], b[k]));
  }
  return a === b;
}

function address(r: RunningRoom): RoomAddress {
  return { project: r.project, id: r.id, generation: r.generation };
}

function randomId(): string {
  return randomBytes(9).toString("base64url");
}

/** A close reason cut to the bytes WebSocket allows, as the router cuts it; `ws` throws past them. */
function cutReason(reason: string): string {
  const bytes = Buffer.from(reason);
  if (bytes.length <= MAX_CLOSE_REASON) return reason;
  return new TextDecoder().decode(bytes.subarray(0, MAX_CLOSE_REASON)).replace(/�+$/, "");
}

/** Reads the local key from `dir`, creating it on first use, so guest tokens survive restarts. */
export function localKey(dir: string): Uint8Array {
  const path = join(dir, "key");
  mkdirSync(dir, { recursive: true });
  if (!existsSync(path)) writeFileSync(path, randomBytes(32), { mode: 0o600, flag: "wx" });
  return new Uint8Array(readFileSync(path));
}

/**
 * One build's room hosts as the host daemon runs them: native types' rooms in the native room
 * host, and the rest in the room host, each frame going to the host that runs its room.
 */
function splitHost(standard: ParentedHost, native: ParentedHost, nativeTypes: ReadonlySet<string>): ParentedHost {
  const inNative = new Map<string, boolean>();
  return {
    handle(f) {
      if (f.type === "parent-hello") return standard.handle(f);
      const key = `${f.room.project}/${f.room.id}`;
      if (f.type === "start-room") inNative.set(key, nativeTypes.has(f.roomType ?? DEFAULT_ROOM_TYPE));
      (inNative.get(key) ? native : standard).handle(f);
    },
    room: (project, id) => standard.room(project, id),
    close() {
      standard.close();
      native.close();
    },
  };
}
