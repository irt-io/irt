import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  type BucketFetch,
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
  HANDOFF_ACTIVE_RATE,
  HANDOFF_RATE,
  type HandoffPlayer,
  type HandoffReply,
  isRoomTypeName,
  JOIN_CODE_LENGTHS,
  type ProjectSettings,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  type ResolvedLobby,
  ROOM_STATE_LIMITS,
  resolveLobby,
  type ResolvedSettings,
  resolveSettings,
  retentionMs,
  type RoomTypeSettings,
  type Schema,
  WELCOME_TIME_PROTOCOL,
  viewsCollection,
} from "@irtio/protocol";
import { atomicWrite, type DataCaller, diskFault, fileOperation, LocalData, readsWithoutToken } from "./data.js";
import { decodeRoomState, maxStoredState, overLimitCeiling } from "./store.js";
import { type Arrival, type HostFrame, type ParentFrame, type RoomAddress, ROOM_HOST_VERSION, type WakeReason } from "./frames.js";
import { type Clock, type HostStats, projectEnv, RoomHost, schemaMismatch, systemClock } from "./host.js";
import { KeptProfiles, type ProfileSummary } from "./profile.js";
import { NativeHost, type NativeRoomType } from "./native-host.js";
import { MAX_CLOSE_REASON, MAX_HANDOFF_DATA, MAX_NETWORK_BAN, type PreviousRoom, type RoomDefinition, type RoomInspection, type RoomRuntime, UNTICKED_REPLAY_RATE } from "./room.js";
import { MAX_SHARED_CLIP_BYTES } from "./replay.js";
import type { RoomEvent } from "./webhooks.js";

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
  /** How an earlier room with the ID was deleted, when it was deleted for its retention within PREVIOUS_KEPT. */
  previous?: PreviousRoom | null;
}

/**
 * Where the local parent keeps rooms: memory for tests, a directory for `irt dev` and self-hosting.
 * A write the disk refuses, as `diskFault` tells, throws and leaves what was stored before it.
 */
export interface RoomStorage {
  record(project: string, id: string): RoomRecord | undefined;
  /** Writes a record; returns false when `create` is set and the room exists. */
  writeRecord(project: string, id: string, record: RoomRecord, create?: boolean): boolean;
  load(project: string, id: string): { base: Uint8Array; log: Uint8Array[] };
  /** Replaces a room's state with a base and, for a restored state, its log, all or nothing. */
  writeBase(project: string, id: string, base: Uint8Array, log?: readonly Uint8Array[]): void;
  append(project: string, id: string, batch: Uint8Array): void;
  code(project: string, code: string): string | undefined;
  /** Maps a join code to a room; returns false when the code is taken. */
  writeCode(project: string, code: string, id: string): boolean;
  /**
   * When the join code was written, in wall-clock milliseconds since the epoch, so a code whose
   * room has no record is taken over only once it's past the grace a create needs. Without it,
   * such a code is taken over at once.
   */
  codeWrittenAt?(project: string, code: string): number | undefined;
  deleteCode(project: string, code: string): void;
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
  /** Keeps what the server API says of a replay that its file doesn't hold. */
  writeReplayInfo?(project: string, room: string, id: string, info: ReplayInfo): void;
  replayInfo?(project: string, room: string, id: string): ReplayInfo | undefined;
}

export type ReplayKind = "replays" | "clips";

/** The generation and build that recorded a replay, as the control server records them. */
export interface ReplayInfo {
  generation: number;
  build: string;
}

export class MemoryStorage implements RoomStorage {
  private readonly records = new Map<string, RoomRecord>();
  private readonly states = new Map<string, { base: Uint8Array; log: Uint8Array[] }>();
  private readonly codes = new Map<string, string>();
  private readonly codeTimes = new Map<string, number>();
  private readonly replays = new Map<string, Uint8Array[]>();
  private readonly shared = new Set<string>();
  private readonly replayInfos = new Map<string, ReplayInfo>();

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
  writeBase(project: string, id: string, base: Uint8Array, log: readonly Uint8Array[] = []): void {
    this.states.set(`${project}/${id}`, { base, log: [...log] });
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
    this.codeTimes.set(`${project}/${code}`, Date.now());
    return true;
  }
  codeWrittenAt(project: string, code: string): number | undefined {
    return this.codeTimes.get(`${project}/${code}`);
  }
  deleteCode(project: string, code: string): void {
    this.codes.delete(`${project}/${code}`);
    this.codeTimes.delete(`${project}/${code}`);
  }
  delete(project: string, id: string): void {
    const code = this.records.get(`${project}/${id}`)?.joinCode;
    if (code) this.deleteCode(project, code);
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
  writeReplayInfo(project: string, room: string, id: string, info: ReplayInfo): void {
    this.replayInfos.set(`${project}/${room}/${id}`, { ...info });
  }
  replayInfo(project: string, room: string, id: string): ReplayInfo | undefined {
    return this.replayInfos.get(`${project}/${room}/${id}`);
  }
}

/**
 * Room state on disk: a record, a base and an append-only log per room. Only one process may use
 * a data directory, since `load` completes a base switch a crash cut short.
 */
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
    finishBase(dir);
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

  // The new base and log are written whole beside the old ones, then switched in by renames,
  // which need no space. `log.old` marks a switch under way, which `finishBase` completes after
  // a crash, so a base never meets a log it didn't come with.
  writeBase(project: string, id: string, base: Uint8Array, log: readonly Uint8Array[] = []): void {
    const dir = this.roomDir(project, id);
    mkdirSync(dir, { recursive: true });
    finishBase(dir);
    const path = (name: string) => join(dir, name);
    rmSync(path("log.tmp"), { force: true });
    try {
      writeFileSync(path("base.tmp"), base);
      if (log.length > 0) writeFileSync(path("log.tmp"), Buffer.concat(log.map(framed)));
      if (!existsSync(path("log"))) writeFileSync(path("log"), new Uint8Array(0));
    } catch (e) {
      rmSync(path("base.tmp"), { force: true });
      rmSync(path("log.tmp"), { force: true });
      throw e;
    }
    renameSync(path("log"), path("log.old"));
    finishBase(dir);
  }

  append(project: string, id: string, batch: Uint8Array): void {
    const dir = this.roomDir(project, id);
    mkdirSync(dir, { recursive: true });
    appendWhole(join(dir, "log"), framed(batch), "a");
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
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      rmSync(join(dir, code), { force: true });
      throw e;
    }
  }

  codeWrittenAt(project: string, code: string): number | undefined {
    return statSync(join(this.dir, "codes", fileName(project), code), { throwIfNoEntry: false })?.mtimeMs;
  }

  deleteCode(project: string, code: string): void {
    rmSync(join(this.dir, "codes", fileName(project), code), { force: true });
  }

  delete(project: string, id: string): void {
    const code = this.record(project, id)?.joinCode;
    if (code) this.deleteCode(project, code);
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
      appendWhole(join(dir, fileName(id)), bytes, create ? "wx" : "a");
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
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

  writeReplayInfo(project: string, room: string, id: string, info: ReplayInfo): void {
    const dir = this.replayDir(project, room, "replay-info");
    mkdirSync(dir, { recursive: true });
    atomicWrite(join(dir, fileName(id)), JSON.stringify(info));
  }

  replayInfo(project: string, room: string, id: string): ReplayInfo | undefined {
    const path = join(this.replayDir(project, room, "replay-info"), fileName(id));
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as ReplayInfo) : undefined;
  }

  /** Shared clips' markers and replays' info are in directories of their own, so listing replays and clips doesn't see them. */
  private replayDir(project: string, room: string, kind: ReplayKind | "shared-clips" | "replay-info"): string {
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

// Appends all of `bytes` or nothing: a write the disk cuts short is cut back off, so the next
// append doesn't land after half a batch, and a file it was creating is removed.
function appendWhole(path: string, bytes: Uint8Array, flag: "a" | "wx"): void {
  const fd = openSync(path, flag);
  try {
    const size = fstatSync(fd).size;
    try {
      for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at);
    } catch (e) {
      ftruncateSync(fd, size);
      if (flag === "wx") rmSync(path, { force: true });
      throw e;
    }
  } finally {
    closeSync(fd);
  }
}

function framed(batch: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32LE(batch.length);
  return Buffer.concat([len, batch]);
}

// Completes a base switch that `log.old` says is under way: `base.tmp` and `log.tmp`, whole by
// then, take their places, and the old log goes.
function finishBase(dir: string): void {
  const path = (name: string) => join(dir, name);
  if (!existsSync(path("log.old"))) return;
  if (existsSync(path("base.tmp"))) renameSync(path("base.tmp"), path("base"));
  if (existsSync(path("log.tmp"))) renameSync(path("log.tmp"), path("log"));
  rmSync(path("log.old"));
}

function logRoom(room: { project: string; id: string }, level: "error" | "info", msg: string): void {
  (level === "error" ? console.error : console.log)(JSON.stringify({ level, project: room.project, room: room.id, msg }));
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

/** The key `localNetwork` hashes with, in place of a project's network key. */
const LOCAL_NETWORK_KEY = "irt local network";

/** The 4014 reason for a connection from a network room code banned from the room, as the router gives it. */
export const NETWORK_BANNED = "a player on this network is banned from this room for a time";

/**
 * A client's `connection.network` under `irt dev` and in tests: made as the router makes it, from
 * the IPv4 address or the IPv6 /64, but under a fixed key and the same every day, so it stays the
 * same from run to run. 127.0.0.1 when no address is known.
 */
export function localNetwork(address = "127.0.0.1"): string {
  return createHmac("sha256", LOCAL_NETWORK_KEY).update(networkOf(address)).digest().subarray(0, 16).toString("base64url");
}

/** The network an address is one of, as text: an IPv4 address itself, and an IPv6 address's /64. */
function networkOf(address: string): string {
  const bare = address.split("%")[0]!;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(bare);
  if (v4) return v4[1]!;
  const [head = "", tail] = bare.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = tail === undefined ? front : [...front, ...Array<string>(8 - front.length - back.length).fill("0"), ...back];
  return groups
    .slice(0, 4)
    .map((g) => parseInt(g || "0", 16).toString(16))
    .join(":");
}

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
const JOIN_CODE = /^[A-HJ-NP-Z2-9]{4,8}$/;
/** Random join codes tried at each length before a longer one, as the router does. */
const CODE_ATTEMPTS = 5;
/**
 * How old a join code whose room has no record must be to be taken over, so a create between
 * writing its code and its record keeps it.
 */
const CODE_ORPHAN_GRACE = 60_000;
const MAX_MESSAGE = 64 * 1024;
const MAX_RATE = 240;
const MAX_META = 1024;
/** The close codes a room's kick may give, as the router allows: none makes a client reconnect. */
const ROOM_CLOSE_CODES = new Set<number>([CloseCode.RoomFull, CloseCode.Kicked, CloseCode.SchemaMismatch, CloseCode.RoomBanned, CloseCode.VersionUnsupported]);
/** How long a quick join holds a slot for its client to connect. */
const QUICK_JOIN_HOLD = 10_000;
const MINUTE = 60_000;
export const IDLE_HIBERNATE = 30_000;
/** How long a room with retention "none" that hibernated without emptying is kept unless it wakes. */
const NONE_KEPT = 3600_000;
/** How long a room deleted for its retention is remembered for the next room created with its ID, as the router keeps its tombstone's marker. */
const PREVIOUS_KEPT = 30 * 24 * 3600_000;
/** An idle room whose alarm is due within this stays up, as a host daemon keeps it. */
export const ALARM_HOLD = 120_000;
/** How often an idle room kept up for its alarm checks whether it can hibernate. */
const ALARM_HOLD_CHECK = 1000;
/** What a connection may send while its room sleeps, held for the wake, as the router holds it. */
const HELD_FRAMES = 64;
const HELD_BYTES = 256 * 1024;
const MAX_TIMEOUT = 2 ** 31 - 1;
/** How often a room whose state the disk refused tries to save it again. */
const SAVE_RETRY = 10_000;
/** How often a room whose state stays unsaved says so again. */
const UNSAVED_RELOG = 10 * 60_000;
/**
 * The bases the disk refused that hibernated rooms keep in memory, past which no room hibernates:
 * each stays running rather than add another.
 */
export const MAX_UNSAVED_BYTES = 256 * 1024 * 1024;
/** The router's close for a connection it can't serve now; clients reconnect with backoff. */
const TRY_AGAIN = 1013;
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
  /** The hello offered several room types, so the welcome names the room's. */
  several = false;
  welcomed = false;
  done = false;
  /** What the client sent while its room slept, held for the wake; undefined while it's awake. */
  held: { frames: Uint8Array[]; bytes: number } | undefined;
  /** Where a handoff brought the client from, when the seat it held let the client in. */
  arrival: Arrival | undefined;
  /**
   * Messages the client may send at once: a bucket of MAX_RATE refilled at MAX_RATE a second, as
   * the router's is, so a pace up to MAX_RATE a second passes in bursts of up to MAX_RATE.
   */
  allowance = MAX_RATE;
  allowanceAt = 0;
  constructor(
    readonly socket: ClientSocket,
    readonly path: RoomPath | undefined,
    /** The client's network, as `localNetwork` gives it. */
    readonly network: string,
  ) {}
}

interface RunningRoom {
  project: string;
  id: string;
  type: string;
  generation: number;
  /** The record's `created`, which names this incarnation of the room. */
  incarnation: number;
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
  /** How the room's connections closed when it stopped or onCreate refused it. */
  ended?: { code: number; reason: string };
  /** The bytes of the stored base and of the log since it, the log's batches past the limit included. */
  stateBytes: { base: number; log: number; batches: number };
  /**
   * Batches that took the base and log past the room's state limit, or its ceiling for a base
   * already past the limit, kept from storage until a base within it arrives, so a room stopped
   * for its size wakes from before them, as hosted.
   */
  overLimit: Uint8Array[];
  baseRequested: boolean;
  /** Asks for a base for batches past the limit that didn't ask at once. */
  unkeptTimer?: unknown;
  warnedSize: boolean;
  /** Why the parent stopped the room, which its room host's `room-stopped` doesn't know. */
  stopReason?: string;
}

/**
 * A room whose state the disk refused, so what's stored is behind until a base is written. A
 * hibernated one keeps its `base` here, to save and to wake from, until a later one is written.
 */
interface Unsaved {
  project: string;
  id: string;
  fault: string;
  /** When the log last said the state isn't saved. */
  loggedAt: number;
  /** Whether the log said so at all, so it says when the state is saved again. */
  announced: boolean;
  base?: Uint8Array;
}

/** When the log since a base is this large, the parent asks for a new base, as a host daemon does. */
const LOG_BYTES_BEFORE_BASE = 4 * 1024 * 1024;
const LOG_BATCHES_BEFORE_BASE = 4096;
/**
 * How long a batch the parent doesn't keep waits before it asks for a base. A host daemon asks
 * at the room's next flush; irt dev stores every batch as it comes, so a second stands in.
 */
const UNKEPT_BEFORE_BASE = 1000;
const MB = 1024 * 1024;

/** A room in the public list; `maxPlayers` is its own limit, else its size's connection limit. */
export type PublicRoom = { id: string; players: number; maxPlayers: number; type: string; meta: unknown };

type NewRoom = { id?: string; type?: string; public?: boolean; joinCode?: boolean; code?: string; meta?: unknown; maxPlayers?: number; creator?: string; handoff?: Handoff };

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
  /** Called with each room and player event that webhooks carry, as it happens. */
  events?: (event: RoomEvent) => void;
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
  private readonly unsaved = new Map<string, Unsaved>();
  private saveRetry: unknown;
  // Set when the disk refuses a save, so a retry pass stops there.
  private saveRefused = false;
  // The generation of each room whose record the disk refused, which its next start counts on from.
  private readonly generations = new Map<string, number>();
  // When each kind of refused write was last logged, so a full disk logs a line a minute of each.
  private readonly diskLoggedAt = new Map<string, number>();
  private readonly unsavedCap = MAX_UNSAVED_BYTES;
  private readonly apiCalls = new Map<number, (r: { ok: boolean; result: string }) => void>();
  /** Deadlines of slots quick join holds for clients that haven't connected yet, earliest first. */
  private readonly held = new Map<string, number[]>();
  /** Networks room code banned from its room, by room, then player: the player's networks, until when, and when it was made. */
  private readonly networkBans = new Map<string, Map<string, { networks: Set<string>; until: number; since: number }>>();
  /** The slots handoffs hold for each person in their targets, by room, then player: until when, and where the person came from. */
  private readonly handedOff = new Map<string, Map<string, { until: number } & Arrival>>();
  private nextHandoff = 1;
  /** When each `project/player` was moved by handoffs that create or wake a room in the last minute. */
  private readonly handoffTimes = new Map<string, number[]>();
  /** When each `project/player` was moved by handoffs into an active room in the last minute. */
  private readonly activeHandoffTimes = new Map<string, number[]>();
  private nextApi = 1;
  /** Timers that delete hibernated rooms when their retention passes, by room. */
  private readonly expiries = new Map<string, unknown>();
  /** When each room deleted for its retention was deleted, by room, until a room is created with its ID. */
  private readonly expired = new Map<string, number>();
  /** Timers that wake hibernated rooms for their alarms, by room. They last while this parent runs. */
  private readonly alarms = new Map<string, unknown>();
  /** The connections of sleeping rooms, by room. */
  private readonly asleep = new Map<string, Client[]>();
  private draining: (() => void) | undefined;
  /** The room host's last `stats` frame. */
  lastStats: HostStats | undefined;
  readonly profiles = new KeptProfiles();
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
          const stored = decodeRoomState(base, log);
          const times = [stored.alarm, ...Object.values(stored.alarms ?? {})].filter((at) => at !== undefined);
          if (times.length > 0) alarm = Math.min(...times);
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
      // Files go to LocalData's own bucket, which answers the URLs it signs.
      const bucket: BucketFetch = async (url, init) => {
        const { status, body } = this.data.bucket(url, init);
        return { status, arrayBuffer: async () => body.slice().buffer };
      };
      const standard = new RoomHost(defs, out, clock ?? this.clock, this.build, this.opts.trace, this.opts.env && projectEnv(this.opts.env), undefined, bucket);
      standard.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
      standard.keptProfile = (project, id) => this.profiles.of(project, id);
      standard.views = viewsCollection(this.opts.settings?.data);
      const inner: ParentedHost = clock ? { handle: (f) => clock.defer(() => standard.handle(f)), room: (p, id) => standard.room(p, id), close: () => standard.close() } : standard;
      const nativeTypes = Object.fromEntries([...this.types].flatMap(([name, t]) => (t.native ? [[name, t]] : [])));
      host = Object.keys(nativeTypes).length === 0 ? inner : splitHost(inner, new NativeHost(nativeTypes, out, this.clock), new Set(Object.keys(nativeTypes)));
    }
    return host;
  }

  /**
   * Runs a data service operation for a project, with its `data` settings, as the data service
   * does. The server API's `room` reads the room's own entries of a room-scoped collection, as of
   * the room's record, as the control server looks it up.
   */
  query(project: string, caller: DataCaller, op: unknown): DataReply {
    this.configure(project);
    if (caller.kind === "server" && typeof op === "object" && op !== null && !Array.isArray(op)) {
      const { incarnation: _, ...rest } = op as Record<string, unknown>;
      op = typeof rest.room === "string" && ID.test(rest.room) ? { ...rest, incarnation: this.opts.storage.record(project, rest.room)?.created ?? 0 } : rest;
    }
    return this.data.query(project, caller, op);
  }

  private configure(project: string): void {
    if (this.configured.has(project)) return;
    this.data.configure(project, this.opts.settings?.data);
    this.configured.add(project);
  }

  /** Whether clients may read leaderboards with no token: with guests on, since anyone could mint one, or with `players.readLeaderboardsWithoutToken`. */
  get boardsWithoutToken(): boolean {
    return this.settings.players.guests || this.settings.players.readLeaderboardsWithoutToken;
  }

  /**
   * A client's data call with no token, as the router answers it: a leaderboard read when
   * `boardsWithoutToken`, else undefined, which is a 401.
   */
  queryWithoutToken(project: string, op: unknown): DataReply | undefined {
    if (!this.boardsWithoutToken || !readsWithoutToken(op)) return undefined;
    return this.query(project, { kind: "client" }, op);
  }

  /** Mints a guest, as `POST /v1/guest` on the router does. */
  guest(project: string): { token: string; player: string } {
    if (!ID.test(project)) throw new LocalError(400, "invalid", "invalid project");
    if (!this.settings.players.guests) throw settingOff("players.guests");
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
  inspectRoom(project: string, id: string, opts: { bytes?: boolean } = {}): (Omit<RoomSummary, "connections"> & RoomInspection & { profile: ProfileSummary | null }) | undefined {
    const r = this.rooms.get(`${project}/${id}`);
    const rt = this.host.room(project, id);
    if (!r || !rt || rt.address.generation !== r.generation) return undefined;
    const profile = this.lastStats?.rooms.find((s) => s.project === project && s.id === id && s.generation === r.generation)?.profile ?? null;
    return { project, id, generation: r.generation, status: r.status, ...rt.inspect(opts), profile };
  }

  /** The build rooms run on, as the server API names it. */
  get build(): string {
    return this.opts.build ?? "local";
  }

  /** How many connections a sleeping room holds, as the router counts them for it. */
  heldConnections(project: string, id: string): number {
    return this.asleep.get(`${project}/${id}`)?.length ?? 0;
  }

  /** A room's type, from its record; undefined for a room without one. */
  roomType(project: string, id: string): string | undefined {
    const record = this.opts.storage.record(project, id);
    return record && (record.type ?? DEFAULT_ROOM_TYPE);
  }

  /** A room's state as storage holds it, with the tick it's at when running; undefined for a room without a record. */
  roomState(project: string, id: string): { base: Uint8Array; log: Uint8Array[]; tick: number } | undefined {
    if (!this.opts.storage.record(project, id)) return undefined;
    return { ...this.stored(project, id), tick: this.host.room(project, id)?.tick ?? 0 };
  }

  /** A room's room state as stored, or the base the disk refused for it, which is newer. */
  stored(project: string, id: string): { base: Uint8Array; log: Uint8Array[] } {
    const base = this.unsaved.get(`${project}/${id}`)?.base;
    return base ? { base, log: [] } : this.opts.storage.load(project, id);
  }

  /**
   * Puts a room back to a state `roomState` gave, for the dev panel. A running room stops without
   * saving and starts again from it, and its connections close with 4008 so clients reconnect
   * at once. Returns false for a room without a record. A room whose state the disk refused is
   * left as it is, and so is the stored state when the disk refuses the restored one.
   */
  restoreState(project: string, id: string, state: { base: Uint8Array; log: readonly Uint8Array[] }): boolean {
    const storage = this.opts.storage;
    if (!storage.record(project, id)) return false;
    const unsaved = this.unsaved.get(`${project}/${id}`);
    if (unsaved) throw new LocalError(503, "unavailable", `room ${id}'s state isn't saved, since the disk refused it (${unsaved.fault}); restore once the disk has space`);
    storage.writeBase(project, id, state.base, state.log);
    const r = this.rooms.get(`${project}/${id}`);
    if (r) {
      for (const c of [...r.clients.values(), ...r.held, ...r.slept]) this.closeClient(c, CloseCode.RoomMoved, "room state restored");
      this.clock.clearTimeout(r.idle);
      this.host.handle({ type: "stop-room", room: address(r), save: false });
      this.rooms.delete(`${project}/${id}`);
      this.startRoom(project, id);
    }
    return true;
  }

  /**
   * Deletes a room and its room state, for `irt dev`. A running room stops without saving, and
   * its connections, held ones too, close with 4008, so clients reconnect at once and get a new
   * room where `players.createRooms` lets them, or 4002. A room created again with its ID gets no
   * `previous`, as after a delete through the API. Returns false for a room that doesn't exist.
   */
  delete(project: string, id: string): boolean {
    const k = `${project}/${id}`;
    const r = this.rooms.get(k);
    const asleep = this.asleep.get(k) ?? [];
    const record = this.opts.storage.record(project, id);
    if (!r && asleep.length === 0 && !record) return false;
    const generation = Math.max(r?.generation ?? 0, record?.generation ?? 0, this.generations.get(k) ?? 0);
    // Taken first, so a held connection closing doesn't wake the room it held.
    this.asleep.delete(k);
    for (const c of [...(r?.clients.values() ?? []), ...(r?.held ?? []), ...(r?.slept ?? []), ...asleep]) this.closeClient(c, CloseCode.RoomMoved, "room deleted");
    if (r) {
      this.clock.clearTimeout(r.idle);
      this.host.handle({ type: "stop-room", room: address(r), save: false });
      this.rooms.delete(k);
    }
    this.cancelExpiry(project, id);
    this.cancelAlarm(project, id);
    this.forget(project, id);
    // The next room counts on from this one's generation, so a frame the stopped one sent late
    // can't pass for the new one's.
    this.generations.set(k, generation);
    this.stops.delete(k);
    this.expired.delete(k);
    this.settle();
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

  /**
   * Takes a client socket; one opened on a room URL passes the room its path names, and one
   * whose address is known passes its network, as `localNetwork` gives it.
   */
  accept(socket: ClientSocket, path?: RoomPath, network = localNetwork()): ClientHandle {
    const c = new Client(socket, path, network);
    return {
      message: (data) => this.fromClient(c, data),
      closed: (code) => this.detach(c, code),
    };
  }

  createRoom(project: string, opts: NewRoom): { id: string; joinCode: string | null } {
    if (!ID.test(project)) throw new LocalError(400, "invalid", "invalid project");
    if (!this.settings.players.createRooms) throw settingOff("players.createRooms");
    return this.newRoom(project, opts);
  }

  private newRoom(project: string, opts: NewRoom): { id: string; joinCode: string | null } {
    const id = opts.id ?? randomId();
    if (!ID.test(id)) throw new LocalError(400, "invalid", "room IDs are 1 to 64 characters of A-Z, a-z, 0-9, _ and -");
    const type = this.typeFor(opts.type);
    this.checkMaxPlayers(opts.maxPlayers, type);
    const joinCode = opts.code !== undefined ? this.chosenCode(project, id, opts.code) : opts.joinCode ? this.randomCode(project, id, type) : null;
    const record: RoomRecord = {
      created: this.clock.wall(),
      generation: 0,
      public: opts.public ?? false,
      meta: opts.meta ?? null,
      creator: opts.creator ?? null,
      joinCode,
      ...this.fromType(type, opts.maxPlayers),
      ...(opts.handoff ? { handoff: opts.handoff } : {}),
      ...this.previous(project, id),
    };
    let created = false;
    try {
      created = this.creating(project, id, () => this.opts.storage.writeRecord(project, id, record, true));
    } finally {
      if (!created && joinCode) this.opts.storage.deleteCode(project, joinCode);
    }
    if (!created) throw new LocalError(409, "exists", `room ${id} exists`);
    this.expired.delete(`${project}/${id}`);
    this.cancelExpiry(project, id);
    this.created(project, id, record);
    return { id, joinCode };
  }

  /**
   * Takes a random join code of the type's length, or a longer one once every attempt at a length
   * finds its code taken, as the project's live codes near that length's space.
   */
  private randomCode(project: string, id: string, type: string): string {
    for (let length = this.types.get(type)?.joinCode?.length ?? JOIN_CODE_LENGTHS.default; length <= JOIN_CODE_LENGTHS.max; length++) {
      for (let i = 0; i < CODE_ATTEMPTS; i++) {
        const code = Array.from(randomBytes(length), (b) => CODE_CHARS[b % CODE_CHARS.length]).join("");
        if (this.takeCode(project, id, code)) return code;
      }
    }
    throw new LocalError(503, "unavailable", "no free join code");
  }

  private chosenCode(project: string, id: string, given: string): string {
    const code = given.replace(/[a-z]/g, (c) => c.toUpperCase());
    if (!JOIN_CODE.test(code)) throw new LocalError(400, "invalid", "a join code is 4 to 8 characters of A-H, J-N, P-Z and 2-9");
    if (!this.takeCode(project, id, code)) throw new LocalError(409, "exists", "a room has that join code");
    return code;
  }

  /**
   * Takes `code` for room `id`, taking it over when the room holding it has no record and it was
   * written over CODE_ORPHAN_GRACE ago, as the router does.
   */
  private takeCode(project: string, id: string, code: string): boolean {
    const storage = this.opts.storage;
    if (this.creating(project, id, () => storage.writeCode(project, code, id))) return true;
    const holder = storage.code(project, code);
    if (holder !== undefined && storage.record(project, holder)) return false;
    const written = storage.codeWrittenAt?.(project, code);
    if (written !== undefined && Date.now() - written < CODE_ORPHAN_GRACE) return false;
    storage.deleteCode(project, code);
    return this.creating(project, id, () => storage.writeCode(project, code, id));
  }

  /** A new room's `previous`, when a room with its ID was deleted for its retention within PREVIOUS_KEPT. */
  private previous(project: string, id: string): Pick<RoomRecord, "previous"> {
    const deletedAt = this.expired.get(`${project}/${id}`);
    return deletedAt !== undefined && this.clock.wall() - deletedAt < PREVIOUS_KEPT ? { previous: { deletedAt, reason: "retention" } } : {};
  }

  private emit(type: string, project: string, room: string, data: Record<string, unknown>): void {
    this.opts.events?.({ type, project, room, data });
  }

  /** Emits `room.created` with the data the router gives it. */
  private created(project: string, id: string, record: RoomRecord): void {
    this.emit("room.created", project, id, { type: record.type ?? DEFAULT_ROOM_TYPE, public: record.public, joinCode: record.joinCode, retention: record.retention ?? null });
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

  /** Stops a room whose state is over its size's limit; it wakes from its stored state, from before. */
  private stopForSize(r: RunningRoom, why: string): void {
    if (r.stopReason) return;
    r.stopReason = why;
    console.error(JSON.stringify({ level: "error", project: r.project, room: r.id, msg: `room ${r.id} stopped: ${why}` }));
    this.host.handle({ type: "stop-room", room: address(r), save: false });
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
   * What a new room's record takes from its type, as the router writes it: the type, and its
   * `maxPlayers` clamped to the size's connection limit when the caller gave none, since the
   * project's size can be below the one the type was declared for. The type's retention isn't
   * copied: the room follows the type's as it is now.
   */
  private fromType(type: string, maxPlayers: number | undefined): Pick<RoomRecord, "type" | "maxPlayers"> {
    const t = this.types.get(type);
    // A lobby's seats are its lobby settings' maxPlayers.
    const declared = t?.maxPlayers ?? this.lobbyOf(type)?.maxPlayers;
    const inherited = declared === undefined ? null : Math.min(declared, this.connectionLimit(type));
    return {
      ...(type === DEFAULT_ROOM_TYPE ? {} : { type }),
      maxPlayers: maxPlayers ?? inherited,
    };
  }

  private capacity(record: RoomRecord | undefined): number {
    const limit = this.connectionLimit(record?.type ?? DEFAULT_ROOM_TYPE);
    return Math.min(limit, record?.maxPlayers ?? limit);
  }

  /** A room's retention: its own, from its record, else its type's, else the project's. */
  private retention(record: RoomRecord | undefined): string {
    return record?.retention ?? this.types.get(record?.type ?? DEFAULT_ROOM_TYPE)?.retention ?? this.settings.rooms.retention;
  }

  /** A clip's file when its room shared it, as the router's client HTTP API serves it. */
  sharedClip(project: string, room: string, id: string): Uint8Array | undefined {
    const storage = this.opts.storage;
    if (![project, room, id].every((s) => ID.test(s)) || !storage.clipShared?.(project, room, id)) return undefined;
    return storage.readReplay(project, room, "clips", id);
  }

  /** The room a join code names, whatever its case. */
  roomForCode(project: string, given: string): string | undefined {
    if (!this.settings.players.createRooms) throw settingOff("players.createRooms");
    const code = given.trim().toUpperCase();
    if (!ID.test(project) || !JOIN_CODE.test(code)) return undefined;
    const id = this.opts.storage.code(project, code);
    return id && this.opts.storage.record(project, id) ? id : undefined;
  }

  /** The project's active public rooms, of `type` when given. */
  publicRooms(project: string, type?: string): PublicRoom[] {
    if (!this.settings.players.listPublic) throw settingOff("players.listPublic");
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
  quickJoin(project: string, opts: { type?: string; meta?: Record<string, unknown>; maxPlayers?: number; creator?: string; network?: string } = {}): { id: string; joinCode: string | null } {
    const { meta, maxPlayers, creator } = opts;
    if (!ID.test(project)) throw new LocalError(400, "invalid", "invalid project");
    if (!this.settings.players.quickJoin) throw settingOff("players.quickJoin");
    if (meta !== undefined && !isObject(meta)) throw new LocalError(400, "invalid", "meta must be an object");
    const type = this.typeFor(opts.type);
    this.checkMaxPlayers(maxPlayers, type);
    const picked = this.pickPublic(project, type, meta, 1, opts.network) ?? this.newRoom(project, { type, public: true, meta: meta ?? null, maxPlayers, creator });
    this.hold(project, picked.id, 1);
    return { id: picked.id, joinCode: picked.joinCode };
  }

  /**
   * The public room of `type` whose meta matches with space for `need` more, as quick join picks
   * it, other than one that has banned `network`.
   */
  private pickPublic(project: string, type: string, meta: Record<string, unknown> | undefined, need: number, network?: string): { id: string; joinCode: string | null } | undefined {
    const filter = Object.entries(meta ?? {});
    const now = this.clock.now();
    let best: { id: string; joinCode: string | null; rank: [number, number] } | undefined;
    for (const id of this.opts.storage.rooms(project).sort()) {
      const record = this.opts.storage.record(project, id);
      if (!record?.public || (record.type ?? DEFAULT_ROOM_TYPE) !== type || !filter.every(([k, v]) => hasValue(record.meta, k, v))) continue;
      if (this.networkBanned(`${project}/${id}`, network)) continue;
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
    if (Buffer.byteLength(json) > MAX_MESSAGE) return answer({ error: "invalid" });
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
    // `type` is undefined only for a named room, which is of the type its record says.
    let to: { type?: string; quickJoin: boolean; meta: unknown; room?: string; create: boolean };
    if (lobby) to = { type: lobby.to.type, quickJoin: lobby.to.quickJoin, meta: record?.meta ?? null, create: false };
    else {
      const t = req.to;
      if (!isObject(t) || (t.type !== undefined && typeof t.type !== "string") || (t.meta !== undefined && !isObject(t.meta))) return answer({ error: "invalid" });
      if (t.create !== undefined && typeof t.create !== "boolean") return answer({ error: "invalid" });
      if (t.room === undefined ? t.type === undefined || t.create !== undefined : typeof t.room !== "string" || !ID.test(t.room) || t.room === r.id || t.quickJoin === true || t.meta !== undefined || (t.create === true && t.type === undefined)) {
        return answer({ error: "invalid" });
      }
      to = {
        ...(t.type === undefined ? {} : { type: t.type as string }),
        quickJoin: t.quickJoin === true,
        meta: t.meta ?? null,
        ...(t.room === undefined ? {} : { room: t.room as string }),
        create: t.create !== false && t.type !== undefined,
      };
    }
    if (to.type !== undefined && !this.types.has(to.type)) return answer({ error: "invalid" });
    const stay = lobby ? lobby.stay : req.stay === true;
    const entry = (p: unknown): HandoffPlayer | undefined =>
      isObject(p) && typeof p.id === "string" ? { id: p.id, name: typeof p.name === "string" ? p.name : "", status: p.status ?? null } : undefined;
    // As the router does, each person's data travels as JSON, kept apart from what a new room's
    // record lists of them.
    const data = new Map<string, string>();
    for (const p of req.players) {
      if (!isObject(p) || p.data === undefined || p.data === null || typeof p.id !== "string") continue;
      const json = sortedJson(p.data);
      if (Buffer.byteLength(json) > MAX_HANDOFF_DATA) return answer({ error: "invalid" });
      data.set(p.id, json);
    }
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
    const meta = isObject(to.meta) ? to.meta : undefined;
    const picked = to.quickJoin ? this.pickPublic(r.project, to.type!, meta, people.length) : to.room === undefined ? undefined : { id: to.room };
    // A named room is joined as it is, so it must be of the type when the handoff gave one.
    let named: string | undefined;
    if (to.room !== undefined) {
      const running = this.rooms.get(`${r.project}/${to.room}`);
      const existing = running ? undefined : this.opts.storage.record(r.project, to.room);
      named = running?.type ?? (existing && (existing.type ?? DEFAULT_ROOM_TYPE));
      if (named !== undefined && to.type !== undefined && named !== to.type) return answer({ error: "invalid" });
    }
    // Counted per player once every other check passed, as the router does: a handoff into an
    // active room apart from one that creates or wakes a room. Its limit per client address isn't
    // kept here, where every client shares one.
    const active = picked !== undefined && this.rooms.get(`${r.project}/${picked.id}`)?.status === "active";
    const [times, rate] = active ? [this.activeHandoffTimes, HANDOFF_ACTIVE_RATE] : [this.handoffTimes, HANDOFF_RATE];
    const now = this.clock.now();
    const recent = (player: string) => (times.get(`${r.project}/${player}`) ?? []).filter((t) => t > now - MINUTE);
    const over = people.filter((p) => recent(p.id).length >= rate).map((p) => p.id);
    if (over.length > 0) return answer({ error: "limit", players: over });
    for (const p of people) times.set(`${r.project}/${p.id}`, [...recent(p.id), now]);
    for (const m of [this.handoffTimes, this.activeHandoffTimes]) for (const [k, t] of m) if (t.at(-1)! <= now - MINUTE) m.delete(k);
    // Counted, as the router does, so its limit bounds probing for room IDs.
    if (to.room !== undefined && named === undefined && !to.create) return answer({ error: "missing" });
    let target: { id: string };
    try {
      if (to.room !== undefined) {
        // Created, when it doesn't exist, as a connect to its ID creates it, but whatever
        // players.createRooms says.
        target = named === undefined ? this.newRoom(r.project, { id: to.room, type: to.type }) : { id: to.room };
      } else if (to.quickJoin) {
        // A quick join brings people only, into a room that may already be running.
        target = picked ?? this.newRoom(r.project, { type: to.type, public: true, meta: to.meta });
      } else {
        const behaviour = bots.length > 0 ? lobby?.bots?.behaviour : undefined;
        const handoff: Handoff = { lobby: r.id, players: people, bots, ...(behaviour ? { behaviour } : {}) };
        // A type that declares maxPlayers gets it, so a match can have spectators; it's raised
        // only to hold the handoff. A type without one seats just the handoff.
        const seats = people.length + bots.length;
        const declared = this.types.get(to.type ?? DEFAULT_ROOM_TYPE)?.maxPlayers;
        target = this.newRoom(r.project, { type: to.type, meta: to.meta, ...(declared !== undefined && declared >= seats ? {} : { maxPlayers: seats }), handoff });
      }
    } catch (e) {
      // As the router does, a named room it failed to create counts nothing.
      if (to.room !== undefined) for (const p of people) times.get(`${r.project}/${p.id}`)?.pop();
      return answer({ error: e instanceof LocalError && e.status === 400 ? "invalid" : "unavailable" });
    }
    const k = `${r.project}/${target.id}`;
    const persons = new Map([...(this.handedOff.get(k) ?? [])].filter(([, seat]) => seat.until > now));
    const renewed = people.filter((p) => persons.has(p.id)).length;
    // A named room must have a seat for each person who neither holds one there already nor is
    // connected to it, counting its connections, those held while it sleeps, and the slots held
    // for people on their way.
    let fresh = 0;
    if (to.room !== undefined) {
      const running = this.rooms.get(k);
      const there = new Set([...(running?.clients.values() ?? [])].map((c) => c.player));
      fresh = people.filter((p) => !persons.has(p.id) && !there.has(p.id)).length;
      const occupied = (running ? running.clients.size + running.held.length : 0) + this.holds(k, now);
      if (occupied + fresh > this.capacity(this.opts.storage.record(r.project, target.id))) return answer({ error: "full" });
    }
    const id = this.nextHandoff++;
    for (const p of people) persons.set(p.id, { until: now + QUICK_JOIN_HOLD, from: r.id, data: data.get(p.id) ?? null, id });
    this.handedOff.set(k, persons);
    // A person who still holds a slot there keeps that one, renewed, so a person handed off again
    // and again can't hold every free slot of a room. The earliest slots are the oldest. A named
    // room's are held only for those it counted.
    if (to.room === undefined) {
      this.hold(r.project, target.id, people.length);
      this.held.get(k)!.splice(0, renewed);
    } else this.hold(r.project, target.id, fresh);
    const type = named ?? to.type!;
    const roomType = type === DEFAULT_ROOM_TYPE ? "" : type;
    for (const c of clients.values()) c.socket.send(encodeServer({ type: "handoff", room: target.id, roomType, stay }));
    answer({ room: target.id, type });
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
    if (!r || r.status !== "active" || this.holdingUnsaved()) return;
    r.status = "hibernating";
    this.clock.clearTimeout(r.idle);
    this.host.handle({ type: "hibernate-room", room: address(r) });
  }

  /**
   * Hibernates a room while holding its connections, as a room that asks to sleep does; the next
   * thing one of them does, or its alarm, wakes it. Does nothing when the room isn't active or
   * the parent is draining. Returns whether it sleeps.
   */
  sleep(project: string, id: string): boolean {
    const r = this.rooms.get(`${project}/${id}`);
    if (!r || r.status !== "active" || this.draining || this.holdingUnsaved()) return false;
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

  /** Sends a server API call to a room; it must be active. With `signal`, an abort stops waiting for the answer and rejects; an aborted one sends nothing. */
  api(project: string, id: string, call: unknown, signal?: AbortSignal): Promise<{ ok: boolean; result: unknown }> {
    const r = this.rooms.get(`${project}/${id}`);
    if (!r || r.status !== "active") return Promise.reject(new Error(`room ${project}/${id} isn't active`));
    if (signal?.aborted) return Promise.reject(new Error(`the call to room ${project}/${id} was given up`));
    const request = this.nextApi++;
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.apiCalls.delete(request);
        reject(new Error(`the call to room ${project}/${id} was given up`));
      };
      this.apiCalls.set(request, ({ ok, result }) => {
        signal?.removeEventListener("abort", abort);
        resolve({ ok, result: JSON.parse(result) });
      });
      signal?.addEventListener("abort", abort, { once: true });
      this.host.handle({ type: "api", room: address(r), request, call: JSON.stringify(call) });
    });
  }

  /**
   * Replaces the room host as if it crashed: its rooms restart in a new one from the room state
   * held here, and their connections close with 4008 so clients reconnect at once.
   */
  restartHost(): void {
    this.host.close();
    this.profiles.clear();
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
   * Hibernates every room, as draining a room host does, and resolves once each has hibernated.
   * Connections close with 1001 and new ones are refused, so clients reconnect with backoff to
   * whatever serves the rooms next. Rooms still starting or waking stop without saving. A room
   * whose state the disk refused keeps it in memory, which `close` tries to save once more.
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
    for (const u of [...this.unsaved.values()]) {
      const base = u.base;
      if (base) this.save(u, () => this.opts.storage.writeBase(u.project, u.id, base), base);
    }
    if (this.unsaved.size > 0) {
      const lost = [...this.unsaved.keys()].join(", ");
      console.error(JSON.stringify({ level: "error", msg: `the disk refused these rooms' latest state, which is lost as the room host closes: ${lost}` }));
    }
    this.clock.clearTimeout(this.saveRetry);
    this.saveRetry = undefined;
    this.unsaved.clear();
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
    c.allowance = Math.min(MAX_RATE, c.allowance + ((now - c.allowanceAt) * MAX_RATE) / 1000);
    c.allowanceAt = now;
    if (c.allowance < 1) return this.closeClient(c, CloseCode.LimitExceeded, "too many messages");
    c.allowance--;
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
    // As the router does: the client's type, or default, or for a client given several schemas
    // any of their types, must be the room's and one of the build's.
    let wanted = m.roomType ?? DEFAULT_ROOM_TYPE;
    let clientHash = m.schemaHash;
    c.several = !!m.also?.length;
    const running = this.rooms.get(k);
    const record = running ? undefined : this.opts.storage.record(m.project, m.room);
    const roomType = running?.type ?? (record && (record.type ?? DEFAULT_ROOM_TYPE));
    const also = roomType === undefined ? undefined : m.also?.find((a) => (a.roomType || DEFAULT_ROOM_TYPE) === roomType);
    if (also) {
      wanted = roomType!;
      clientHash = also.schemaHash;
    }
    const type = this.types.get(wanted);
    const list = [...this.types.keys()].join(", ");
    if (roomType !== undefined && roomType !== wanted) {
      return this.closeClient(c, CloseCode.RoomTypeMismatch, `room ${m.room} is of room type ${roomType}, not ${[wanted, ...(m.also ?? []).map((a) => a.roomType)].join(" or ")}`);
    }
    if (!type) {
      const why = m.roomType ? `the build has no room type ${m.roomType}; its types are ${list}` : `the build has no default room type; connect with one of its types: ${list}`;
      return this.closeClient(c, CloseCode.RoomTypeMismatch, why);
    }
    const schema = this.schemaOf(wanted);
    if (clientHash !== schema.hash) return this.closeClient(c, CloseCode.SchemaMismatch, schemaMismatch(clientHash, schema));
    const verified = m.token === "" ? undefined : this.verify(m.token, m.project);
    const bound = verified?.room;
    const seat = verified ? this.handedOff.get(k)?.get(String(verified.sub)) : undefined;
    const seated = seat !== undefined && seat.until > this.clock.now();
    const claims =
      verified && (bound === undefined || bound === m.room || (seated && seat.from === bound) || this.handedOffFrom(m.project, m.room, String(verified.sub), bound)) ? verified : undefined;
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
    if (this.networkBanned(k, c.network)) return this.closeClient(c, CloseCode.RoomBanned, NETWORK_BANNED);
    if (!this.rooms.has(k) && this.settings.players.createRooms !== true && !this.opts.storage.record(m.project, m.room)) {
      // The router learns that a room is missing only from the wake, so its client sees `waking` first.
      c.socket.send(encodeServer({ type: "status", status: "waking" }));
      return this.closeClient(c, CloseCode.RoomNotFound, `room ${m.room} doesn't exist, and the project doesn't let clients create rooms by connecting`);
    }
    // The player's held connection gives way to the new one, which wakes the room.
    for (const other of [...(this.asleep.get(k) ?? []), ...(this.rooms.get(k)?.slept ?? [])]) {
      if (other.player === c.player) this.closeClient(other, CloseCode.Superseded, "the player connected again");
    }
    let r: RunningRoom;
    try {
      r = this.rooms.get(k) ?? (this.asleep.has(k) ? this.startOrWake(m.project, m.room, "connect") : this.startRoom(m.project, m.room, { player: c.player, type: wanted }));
    } catch (e) {
      if (!(e instanceof LocalError)) throw e;
      return this.closeClient(c, TRY_AGAIN, e.message);
    }
    c.room = r;
    this.held.get(k)?.shift();
    const arrival = this.handedOff.get(k)?.get(c.player);
    if (arrival && arrival.until > this.clock.now()) c.arrival = { from: arrival.from, data: arrival.data, id: arrival.id };
    if (r.status === "active") {
      this.open(r, c);
      return;
    }
    c.socket.send(encodeServer({ type: "status", status: "waking" }));
    this.holdUntilStarted(r, c);
  }

  /** Holds `c` until `r` starts. A room whose hook threw at once ended before it could be held, so `c` closes as its connections did. */
  private holdUntilStarted(r: RunningRoom, c: Client): void {
    if (r.ended) this.closeClient(c, r.ended.code, r.ended.reason);
    else r.held.push(c);
  }

  /** Starts a room, creating its record for `connecting`, the client whose hello creates it. */
  private startRoom(project: string, id: string, connecting?: { player: string; type: string }, reason: WakeReason = "connect", type?: string): RunningRoom {
    const storage = this.opts.storage;
    const existing = storage.record(project, id);
    const record: RoomRecord = existing ?? {
      created: this.clock.wall(),
      generation: 0,
      public: false,
      meta: null,
      creator: connecting?.player ?? null,
      joinCode: null,
      ...this.fromType(connecting?.type ?? type ?? DEFAULT_ROOM_TYPE, undefined),
      ...this.previous(project, id),
    };
    const k = `${project}/${id}`;
    record.generation = Math.max(record.generation, this.generations.get(k) ?? 0) + 1;
    // A room that exists still starts when its generation can't be saved, since `generations`
    // keeps counting from it.
    if (!existing) this.creating(project, id, () => storage.writeRecord(project, id, record));
    else if (this.onDisk({ project, id }, "generation", "the room's generation wasn't saved", () => storage.writeRecord(project, id, record)) === undefined) this.generations.set(k, record.generation);
    else this.generations.delete(k);
    this.expired.delete(k);
    if (!existing) this.created(project, id, record);
    this.stops.delete(`${project}/${id}`);
    this.cancelExpiry(project, id);
    this.cancelAlarm(project, id);
    const r: RunningRoom = {
      project,
      id,
      type: record.type ?? DEFAULT_ROOM_TYPE,
      generation: record.generation,
      incarnation: record.created,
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
      stateBytes: { base: 0, log: 0, batches: 0 },
      overLimit: [],
      baseRequested: false,
      warnedSize: false,
    };
    this.rooms.set(`${project}/${id}`, r);
    // A room woken from a base the disk refused keeps it until a later one is written, should the
    // wake fail, and the retry asks the room for one.
    const { base, log } = this.stored(project, id);
    r.stateBytes = { base: base.length, log: log.reduce((n, b) => n + b.length, 0), batches: log.length };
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
      previous: record.previous ? JSON.stringify(record.previous) : null,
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
    // As the router does: the slot a handoff held is used once its person is in the room.
    this.handedOff.get(`${r.project}/${r.id}`)?.delete(c.player);
    this.clock.clearTimeout(r.idle);
    r.idle = undefined;
    this.welcome(r, c);
    this.emit("player.joined", r.project, r.id, { player: c.player, connection: c.connection });
    this.host.handle({
      type: "open",
      room: address(r),
      connection: c.connection,
      player: c.player,
      meta: c.meta,
      schemaHash: this.schemaOf(r.type).hash,
      client: { protocol: c.protocol, resume: c.resume },
      ...(c.arrival ? { handoff: c.arrival } : {}),
      network: c.network,
    });
  }

  /**
   * Bans the networks of the player's connections to the room until `until`, or lifts the
   * player's network ban with 0, as the router does with the control server's help. With no
   * connections of the player, it moves the end of their network ban, if they have one, to at
   * most MAX_NETWORK_BAN after it was made.
   */
  private networkBan(r: RunningRoom, player: string, until: number): void {
    const k = `${r.project}/${r.id}`;
    const bans = this.networkBans.get(k) ?? new Map<string, { networks: Set<string>; until: number; since: number }>();
    const now = this.clock.wall();
    for (const [p, ban] of bans) if (ban.until <= now) bans.delete(p);
    const networks = new Set([...r.clients.values()].filter((c) => c.player === player).map((c) => c.network));
    const held = bans.get(player);
    if (until === 0) bans.delete(player);
    else if (until > now && networks.size > 0) bans.set(player, { networks, until: Math.min(until, now + MAX_NETWORK_BAN), since: now });
    else if (until > now && held) held.until = Math.min(until, held.since + MAX_NETWORK_BAN);
    if (bans.size > 0) this.networkBans.set(k, bans);
    else this.networkBans.delete(k);
  }

  /** Whether a network ban of the room, `project/id`, holds the network now. */
  private networkBanned(k: string, network: string | undefined): boolean {
    const now = this.clock.wall();
    return network !== undefined && [...(this.networkBans.get(k)?.values() ?? [])].some((b) => b.until > now && b.networks.has(network));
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
        ...(c.protocol >= WELCOME_TIME_PROTOCOL && { serverTime: this.clock.wall() }),
        ...(c.several && { roomType: r.type === DEFAULT_ROOM_TYPE ? "" : r.type }),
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
      // With no one left the room stays asleep, and its next wake runs onLeave for everyone it
      // saved. One with retention "none" wakes now instead, so it's deleted once idle.
      const left = asleep.filter((h) => h !== c);
      if (left.length === 0) {
        this.asleep.delete(k);
        if (this.retention(this.opts.storage.record(r.project, r.id)) === "none") this.startOrWake(r.project, r.id, "message");
      } else {
        this.asleep.set(k, left);
        this.heldWakes(r);
      }
      return;
    }
    // A connection closing while the room goes to sleep wakes it once asleep so onLeave runs,
    // even the last one, as a host daemon does.
    if (r.sleeping && r.clients.get(c.connection) === c) {
      r.clients.delete(c.connection);
      r.wakeAfterSleep = true;
      return;
    }
    if (!c.welcomed || r.clients.get(c.connection) !== c) return;
    r.clients.delete(c.connection);
    this.emit("player.left", r.project, r.id, { player: c.player, connection: c.connection, code });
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
    else if (this.holdingUnsaved()) this.armIdle(r);
    else this.hibernate(r.project, r.id);
  }

  /**
   * Keeps a room's connections as it goes to sleep, telling those that read it. Something that
   * came for it meanwhile, or a connection that arrived, wakes it again at once.
   */
  private slept(r: RunningRoom): void {
    const k = `${r.project}/${r.id}`;
    this.expireAfter(r.project, r.id, this.keptFor(r));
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
      this.holdUntilStarted(next, c);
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
      this.host.handle({ type: "open", room: address(r), connection: c.connection, player: c.player, meta: c.meta, schemaHash: hash, client: { protocol: c.protocol, resume: c.resume }, slept: true, network: c.network });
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
   * How long a room that just hibernated is kept unless it wakes. A room with retention "none" is
   * deleted when it empties, so one that hibernates was moved, drained, put to sleep or asked to
   * with players still connected; it's kept for NONE_KEPT so they can come back to it, as the
   * retention sweeper keeps it when deployed.
   */
  private keptFor(r: RunningRoom): number {
    const retention = this.retention(this.opts.storage.record(r.project, r.id));
    const keep = retention === "none" ? NONE_KEPT : (retentionMs(retention) ?? Infinity);
    // A pending alarm counts as activity, so retention runs from it when it's later.
    return keep + Math.max(0, (r.alarm ?? 0) - this.clock.wall());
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
          this.expire(project, id);
        }, Math.min(Math.max(0, at - this.clock.now()), MAX_TIMEOUT)),
      );
    };
    arm();
  }

  /**
   * Deletes a hibernated room for its retention, as the retention sweeper does, so the next room
   * created with its ID gets `previous`. Returns false, deleting nothing, for a room that runs,
   * sleeps or doesn't exist.
   */
  expire(project: string, id: string): boolean {
    const k = `${project}/${id}`;
    if (this.rooms.has(k) || this.asleep.has(k) || !this.opts.storage.record(project, id)) return false;
    this.cancelExpiry(project, id);
    this.cancelAlarm(project, id);
    this.forget(project, id);
    const now = this.clock.wall();
    for (const [other, at] of this.expired) if (now - at >= PREVIOUS_KEPT) this.expired.delete(other);
    this.expired.set(k, now);
    this.emit("room.deleted", project, id, { reason: "expired" });
    return true;
  }

  /** Stops a room without saving and deletes its room state, as retention "none" does on idle. */
  private deleteRoom(r: RunningRoom): void {
    this.host.handle({ type: "stop-room", room: address(r), save: false });
    this.rooms.delete(`${r.project}/${r.id}`);
    this.cancelExpiry(r.project, r.id);
    this.cancelAlarm(r.project, r.id);
    this.forget(r.project, r.id);
    this.emit("room.deleted", r.project, r.id, { reason: "retention" });
  }

  private forget(project: string, id: string): void {
    this.onDisk({ project, id }, "delete", "the room wasn't deleted", () => {
      this.opts.storage.delete(project, id);
      this.data.forgetRoom(project, id);
    });
    this.profiles.forget(project, id);
    this.unsaved.delete(`${project}/${id}`);
    this.generations.delete(`${project}/${id}`);
    this.diskLoggedAt.delete(`unsaved ${project}/${id}`);
  }

  // A full disk fails a save, not the room, as a host daemon keeps a room whose flush failed and
  // flushes it again. A log can't skip a batch, so batches are dropped until a base is written.
  // A hibernated room's base, or a newer one of a room woken from it, is kept to write again.
  private save(room: { project: string; id: string }, write: () => void, base: Uint8Array | undefined): void {
    const k = `${room.project}/${room.id}`;
    const unsaved = this.unsaved.get(k);
    if (unsaved && !base) return;
    try {
      write();
    } catch (e) {
      const fault = diskFault(e);
      if (!fault) throw e;
      this.saveRefused = true;
      const now = this.clock.now();
      const next: Unsaved = unsaved ?? { project: room.project, id: room.id, fault, loggedAt: now, announced: false };
      // A disk that comes and goes says so a minute apart at most, not on every retry.
      if (!unsaved && this.rarely(`unsaved ${k}`)) {
        logRoom(room, "error", `room state wasn't saved: ${fault}; the room keeps it in memory and saves it once the disk has space`);
        next.announced = true;
      } else if (unsaved && now - next.loggedAt >= UNSAVED_RELOG) {
        logRoom(room, "error", `room state still isn't saved: ${fault}`);
        next.loggedAt = now;
        next.announced = true;
      }
      next.fault = fault;
      if (base && (next.base || !this.rooms.has(k))) next.base = base;
      this.unsaved.set(k, next);
      this.armSaveRetry();
      return;
    }
    if (!unsaved) return;
    this.unsaved.delete(k);
    if (unsaved.announced) logRoom(room, "info", "room state saved again");
  }

  private armSaveRetry(): void {
    if (this.saveRetry !== undefined || this.unsaved.size === 0) return;
    this.saveRetry = this.clock.setTimeout(() => {
      this.saveRetry = undefined;
      this.retrySaves();
      this.armSaveRetry();
    }, SAVE_RETRY);
  }

  // One pass over the rooms whose state the disk refused, which stops at the first it refuses
  // again. A running room is asked for a base, which it saves as it would any other.
  private retrySaves(): void {
    this.saveRefused = false;
    for (const [k, u] of [...this.unsaved]) {
      if (this.saveRefused) return;
      const r = this.rooms.get(k);
      const base = u.base;
      if (r?.status === "active") this.host.handle({ type: "request-base", room: address(r) });
      else if (!r && base) this.save(u, () => this.opts.storage.writeBase(u.project, u.id, base), base);
      else if (!r) this.unsaved.delete(k);
    }
  }

  /** Whether the bases the disk refused fill MAX_UNSAVED_BYTES, so no room hibernates. Logs it a minute apart at most. */
  private holdingUnsaved(): boolean {
    if (this.draining) return false;
    let bytes = 0;
    for (const u of this.unsaved.values()) bytes += u.base?.length ?? 0;
    if (bytes < this.unsavedCap) return false;
    if (this.rarely("holding")) {
      console.error(JSON.stringify({ level: "error", msg: `rooms keep running rather than hibernate: ${bytes >> 20} MB of state the disk refused is held in memory, the most kept` }));
    }
    return true;
  }

  /** Runs a write that creates a room, which a refusing disk fails with a 503 rather than the room host. */
  private creating<T>(project: string, id: string, write: () => T): T {
    try {
      return write();
    } catch (e) {
      const fault = diskFault(e);
      if (!fault) throw e;
      if (this.rarely("create")) logRoom({ project, id }, "error", `room wasn't created: ${fault}`);
      throw new LocalError(503, "unavailable", `room ${id} wasn't created: ${fault}`);
    }
  }

  /**
   * Runs a write to the data directory. One the disk refuses, as `diskFault` tells, gives
   * undefined and is logged for the room as `failed` with what the disk said, a line a minute of
   * each `kind` at most; any other error is thrown.
   */
  private onDisk<T>(room: { project: string; id: string }, kind: string, failed: string, write: () => T): T | undefined {
    try {
      return write();
    } catch (e) {
      const fault = diskFault(e);
      if (!fault) throw e;
      if (this.rarely(kind)) logRoom(room, "error", `${failed}: ${fault}`);
      return undefined;
    }
  }

  // Whether a line of `kind` wasn't logged in the last minute; if so, it counts as logged now.
  private rarely(kind: string): boolean {
    const now = this.clock.now();
    if (now - (this.diskLoggedAt.get(kind) ?? -Infinity) < MINUTE) return false;
    this.diskLoggedAt.set(kind, now);
    return true;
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
          const caller: DataCaller = { kind: "room", room: r.id, generation: r.generation, incarnation: r.incarnation };
          const op: unknown = JSON.parse(f.json);
          const name = typeof op === "object" && op !== null ? (op as { op?: unknown }).op : undefined;
          // A file op goes to the file endpoint, built from only its fields, as the host daemon sends it.
          if (typeof name === "string" && name.startsWith("file.")) {
            const built = fileOperation(op);
            this.configure(r.project);
            reply = built.ok ? this.data.file(r.project, caller, built.result) : built;
          } else {
            reply = this.query(r.project, caller, op);
          }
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
        this.emit("room.active", r.project, r.id, { generation: r.generation });
        this.reopen(r);
        const held = r.held;
        r.held = [];
        for (const c of held) this.open(r, c);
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
      case "network-ban":
        this.networkBan(r, f.player, f.until);
        break;
      case "public": {
        const record = storage.record(r.project, r.id);
        if (record && record.public !== f.public) this.onDisk(r, "public", "the room's public setting wasn't saved", () => storage.writeRecord(r.project, r.id, { ...record, public: f.public }));
        break;
      }
      case "store-base": {
        const limit = ROOM_STATE_LIMITS[this.sizeOf(r.type)];
        if (f.base.length > overLimitCeiling(limit)) {
          this.stopForSize(r, `room state is ${(f.base.length / MB).toFixed(1)} MB; the limit is ${limit / MB} MB`);
          break;
        }
        this.save(r, () => storage.writeBase(r.project, r.id, f.base), f.base);
        r.stateBytes = { base: f.base.length, log: 0, batches: 0 };
        r.overLimit = [];
        r.baseRequested = false;
        if (f.base.length <= (limit / 4) * 3) r.warnedSize = false;
        else if (!r.warnedSize) {
          r.warnedSize = true;
          console.error(JSON.stringify({ level: "warn", project: r.project, room: r.id, msg: `room state is ${(f.base.length / MB).toFixed(1)} MB of its ${limit / MB} MB limit` }));
        }
        break;
      }
      case "store-append": {
        // For parity with hosting: the limit is the base's, so base and log may pass it while a new
        // base is on its way, and only maxStoredState stops the room before that base comes.
        const limit = ROOM_STATE_LIMITS[this.sizeOf(r.type)];
        const ceiling = overLimitCeiling(limit);
        const held = r.stateBytes.base + r.stateBytes.log + f.batch.length;
        const stored = maxStoredState(limit);
        if (held > stored) {
          this.stopForSize(r, `its room state and changes since its last save reached ${(held / MB).toFixed(1)} MB, past its size's ${stored / MB} MB cap`);
          break;
        }
        // Rooms of SDK 5.5.1 and earlier stop themselves at a base over the limit, so only a base
        // already past it, from a runtime that allows the ceiling, may wake past it.
        const good = r.stateBytes.base > limit ? ceiling : limit;
        if (held <= good && r.overLimit.length === 0) this.save(r, () => storage.append(r.project, r.id, f.batch), undefined);
        else r.overLimit.push(f.batch);
        r.stateBytes.log += f.batch.length;
        r.stateBytes.batches++;
        const log = r.stateBytes.log;
        // A log that isn't kept asks for a base to fold it in: at once past a 32nd of the limit, or
        // an eighth of what's left above the bound to the cap, which is only 2 MB past an
        // extra-large room's ceiling, and otherwise a little later, so a base near its bound
        // doesn't send one every tick.
        const unkept = Math.min(limit / 32, (stored - good) / 8);
        if (!r.baseRequested && (log > LOG_BYTES_BEFORE_BASE || r.stateBytes.batches > LOG_BATCHES_BEFORE_BASE || (held > limit && log > limit / 8) || (held > good && log > unkept))) {
          r.baseRequested = true;
          this.host.handle({ type: "request-base", room: address(r) });
        } else if (!r.baseRequested && held > good && !r.unkeptTimer) {
          r.unkeptTimer = this.clock.setTimeout(() => {
            r.unkeptTimer = undefined;
            if (this.rooms.get(`${r.project}/${r.id}`) !== r || r.baseRequested || r.overLimit.length === 0) return;
            r.baseRequested = true;
            this.host.handle({ type: "request-base", room: address(r) });
          }, UNKEPT_BEFORE_BASE);
        }
        break;
      }
      case "room-hibernated": {
        this.rooms.delete(`${r.project}/${r.id}`);
        this.save(r, () => storage.writeBase(r.project, r.id, f.base), f.base);
        this.clock.clearTimeout(r.idle);
        if (r.sleeping) {
          this.emit("room.hibernated", r.project, r.id, { generation: r.generation });
          this.slept(r);
          break;
        }
        this.expireAfter(r.project, r.id, this.keptFor(r));
        if (r.alarm !== undefined) this.alarmAt(r.project, r.id, r.alarm);
        for (const c of [...r.clients.values()]) this.closeClient(c, CloseCode.RoomHibernated, "room hibernated");
        this.emit("room.hibernated", r.project, r.id, { generation: r.generation });
        this.settle();
        // Connections that arrived while it hibernated wake it again.
        const held = r.held;
        if (held.length > 0) {
          const next = this.startRoom(r.project, r.id);
          for (const c of held) {
            c.room = next;
            this.holdUntilStarted(next, c);
          }
        }
        break;
      }
      case "room-stopped": {
        this.rooms.delete(`${r.project}/${r.id}`);
        this.clock.clearTimeout(r.idle);
        // Without a base the disk refused, it wakes from what storage holds, so there's nothing left to save.
        if (!this.unsaved.get(`${r.project}/${r.id}`)?.base) this.unsaved.delete(`${r.project}/${r.id}`);
        const reason = r.stopReason ?? f.reason;
        if (reason !== "stopped") {
          this.stops.set(`${r.project}/${r.id}`, { reason, tick: this.host.room(r.project, r.id)?.tick ?? 0 });
        }
        r.ended = { code: CloseCode.RoomStopped, reason: r.stopReason ?? (f.runtime ? f.reason : "room stopped") };
        for (const c of [...r.clients.values(), ...r.held]) this.closeClient(c, r.ended.code, r.ended.reason);
        this.settle();
        break;
      }
      // As the host daemon does, the room's record goes too, so the ID can be created again.
      case "room-refused":
        this.rooms.delete(`${r.project}/${r.id}`);
        this.clock.clearTimeout(r.idle);
        this.forget(r.project, r.id);
        r.ended = { code: CloseCode.RoomNotFound, reason: f.reason };
        for (const c of [...r.clients.values(), ...r.held]) this.closeClient(c, r.ended.code, r.ended.reason);
        this.settle();
        break;
      case "hibernate-request":
        if (!f.idle) this.hibernate(r.project, r.id);
        else if (r.clients.size === 0 && r.held.length === 0) this.idleOut(r);
        break;
      // Dropped, as a host daemon drops it, when the room is hibernating, and for an empty room
      // with retention "none", which is deleted once idle.
      case "sleep-request":
        if (r.clients.size > 0 || r.held.length > 0 || this.retention(storage.record(r.project, r.id)) !== "none") this.sleep(r.project, r.id);
        break;
      case "alarm":
        r.alarm = f.at > 0 ? f.at : undefined;
        break;
      case "replay-start": {
        const started = ID.test(f.id) && this.onDisk(r, "replay", `replay ${f.id} wasn't recorded`, () => storage.appendReplay(r.project, r.id, "replays", f.id, encodeReplayFileHead(0, f.header), true));
        r.recording = started ? f.id : null;
        if (started === false) console.error(JSON.stringify({ level: "error", project: r.project, room: r.id, msg: `replay ${f.id} wasn't recorded: the room has a replay with that ID` }));
        else if (started) this.onDisk(r, "replay", `replay ${f.id}'s build wasn't saved`, () => storage.writeReplayInfo?.(r.project, r.id, f.id, { generation: r.generation, build: this.build }));
        break;
      }
      case "replay-chunk": {
        const id = r.recording;
        // A replay missing a chunk can't be played on from it, so it stops there.
        if (id && this.onDisk(r, "replay", `replay ${id} stopped recording`, () => storage.appendReplay(r.project, r.id, "replays", id, encodeStoredChunk(f.flags, f.tick, f.records))) === undefined) r.recording = null;
        break;
      }
      case "replay-end":
        r.recording = undefined;
        break;
      case "clip": {
        const replay = r.recording;
        if (replay) this.onDisk(r, "clip", `clip ${f.id} wasn't kept`, () => this.clip(r, replay, f.id, f.seconds, f.share ?? false));
        break;
      }
      case "api-reply":
        this.apiCalls.get(f.request)?.(f);
        this.apiCalls.delete(f.request);
        break;
    }
  }
}

/** The refusal of a client API a project setting turns off, worded as the router's. */
function settingOff(setting: string): LocalError {
  return new LocalError(403, "forbidden", `the project's ${setting} setting is off; turn it on in irt.config.ts settings or the dashboard`);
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

/** `value` as JSON with each object's keys sorted, as the router's re-serializing leaves them. */
function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    isObject(v) && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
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

/**
 * The signing key in `dir`, generated on first use as the base64 text of 32 random bytes, so a
 * backend signs player tokens with the file's text as `playerToken()`'s `key`.
 */
export function localSigningKey(dir: string): { key: string; path: string } {
  const path = join(dir, "signing-key");
  mkdirSync(dir, { recursive: true });
  if (!existsSync(path)) {
    // Written whole or not at all: an empty file would verify tokens anyone can sign.
    const temp = `${path}.${process.pid}`;
    writeFileSync(temp, randomBytes(32).toString("base64"), { mode: 0o600 });
    renameSync(temp, path);
  }
  const key = readFileSync(path, "utf8").trim();
  if (key.length < 32) throw new Error(`${path} holds a signing key of ${key.length} characters; it must be at least 32, so delete the file to generate another, or set IRT_SIGNING_KEYS`);
  return { key, path };
}

/** Reads the guest key from `dir`, creating it on first use, so guest tokens survive restarts. */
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
