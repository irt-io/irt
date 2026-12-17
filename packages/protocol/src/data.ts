import { brand } from "./brand.js";
import { isBot } from "./entity.js";

/** The data service's error codes, as every caller of it sees them. */
export type DataErrorCode = "E_INVALID" | "E_FORBIDDEN" | "E_UNKNOWN" | "E_NOT_FOUND" | "E_VERSION" | "E_TYPE" | "E_QUOTA" | "E_LIMIT" | "E_SPENDING" | "E_UNAVAILABLE";

/** The web's error names DataError uses, so a game can branch on `e.name` as it would for IrtError. */
export type DataErrorName = "DataError" | "NotAllowedError" | "NotFoundError" | "VersionError" | "QuotaExceededError" | "NetworkError" | "AbortError" | "TimeoutError";

const DATA_ERROR_NAMES: Record<DataErrorCode, DataErrorName> = {
  E_INVALID: "DataError",
  E_FORBIDDEN: "NotAllowedError",
  E_UNKNOWN: "NotFoundError",
  E_NOT_FOUND: "NotFoundError",
  E_VERSION: "VersionError",
  E_TYPE: "DataError",
  E_QUOTA: "QuotaExceededError",
  E_LIMIT: "QuotaExceededError",
  E_SPENDING: "QuotaExceededError",
  E_UNAVAILABLE: "NetworkError",
};

/**
 * A player data, collection or leaderboard call that failed. After E_UNAVAILABLE a write may or
 * may not have happened, so retry it with `version`. `name` is one of the web's error names for
 * `code`, or AbortError or TimeoutError for a client's request its signal aborted.
 */
export class DataError extends Error {
  declare readonly name: DataErrorName;

  constructor(
    readonly code: DataErrorCode,
    message: string,
    options?: ErrorOptions & { name?: DataErrorName },
  ) {
    super(`${code}: ${message}`, options);
    Object.defineProperty(this, "name", { value: options?.name ?? DATA_ERROR_NAMES[code], configurable: true, writable: true });
  }
}
brand(DataError, "irt.data-error");

/** The reply to an operation, as the data service and every caller of it give it. */
export type DataReply = { ok: true; result: unknown } | { ok: false; error: { code: DataErrorCode; message: string } };

/** An operation: its `op` and arguments, as in the data service's contract. */
export type DataOp = { op: string } & Record<string, unknown>;

/** Sends an operation and resolves with its result, or rejects with a DataError; a client's request stops when `signal` aborts. */
export type DataQuery = (op: DataOp, signal?: AbortSignal) => Promise<unknown>;

/** What every data call takes. */
export interface RequestOptions {
  /**
   * Aborts a client's request, rejecting with a DataError named AbortError, or TimeoutError for
   * `AbortSignal.timeout`; a write may or may not have happened. Room code's calls ignore it.
   */
  signal?: AbortSignal;
}

export const MAX_DATA_VALUE = 64 * 1024;
export const MAX_PLAYER_KEYS = 256;
export const MAX_PLAYER_BYTES = 1024 * 1024;
export const MAX_ENTRY_META = 1024;
export const MAX_COLLECTION_ENTRIES = 1_000_000;
export const MAX_DATA_REQUEST = 128 * 1024;
export const MAX_PAGE = 100;
/** The largest file an entry's file field takes: 32 MiB. */
export const MAX_FILE = 32 * 1024 * 1024;
/** How long the room SDK waits for the data bucket to take or give one file. */
export const FILE_TIMEOUT = 60_000;
/** How long the room SDK answers a get from what the room last read or wrote of that key or entry. */
export const DATA_CACHE_MS = 5000;

/** A value as player data and entries hold it: JSON, or bytes. */
export type DataValue = unknown;

/** A stored player data value with its version, which goes up on every write. */
export interface Versioned<T = DataValue> {
  value: T;
  version: number;
}

/** A file of an entry, as stored: its key in the data bucket, its size in bytes and its SHA-256 in lowercase hex. */
export interface FileInfo {
  readonly key: string;
  readonly size: number;
  readonly sha256: string;
  /**
   * Where anyone can read the file without the room, for as long as the entry keeps it, when
   * its file field is `public`; absent otherwise.
   */
  readonly publicUrl?: string;
}

/** A signed URL that reads a file from the data bucket, with what the file must be. */
export interface FileUrl {
  /** Anyone holding it can read the file until `expiresAt`: a bearer link. */
  readonly url: string;
  readonly size: number;
  readonly sha256: string;
  /** When the URL stops working, in milliseconds since the epoch. */
  readonly expiresAt: number;
}

/** A file of an entry as room code reads it. */
export interface EntryFile extends FileInfo {
  /**
   * Reads the file, checked against its size and SHA-256. Rejects with E_NOT_FOUND when the
   * entry has replaced or dropped it over an hour ago.
   */
  bytes(): Promise<Uint8Array>;
  /**
   * A URL that reads the file straight from the data bucket for `expiresIn` seconds, 60 by
   * default and at most 600, to hand to players. One data call.
   */
  url(opts?: { expiresIn?: number }): Promise<FileUrl>;
}

/** An entry of a collection without its value, as lists give it. */
export interface EntrySummary<F extends FileInfo = FileInfo> {
  id: string;
  meta: Record<string, string | number | boolean>;
  score: number | null;
  owner: string | null;
  version: number;
  /** Wall-clock milliseconds since the epoch, set by the data service. */
  created: number;
  updated: number;
  /** Its files, by file field; absent when it has none. */
  files?: Record<string, F>;
}

export interface Entry<T = DataValue, F extends FileInfo = FileInfo> extends EntrySummary<F> {
  value: T;
}

export interface Page<T> {
  entries: T[];
  /** Pass as `after` for the next page; null when there is none. */
  next: string | null;
}

export interface RankedEntry {
  rank: number;
  player: string;
  score: number;
  meta: Record<string, string | number | boolean>;
  updated: number;
}

export type EntryOrder = "score" | "-score" | "created" | "-created" | "updated" | "-updated";

export interface ListOptions extends RequestOptions {
  /** `meta` keys and values every entry listed has. */
  where?: Record<string, string | number | boolean>;
  /** Only this player's entries, in a global collection. Under `clientRead: "own"` a client lists its own whether or not it passes this, and any other player is E_FORBIDDEN. */
  owner?: string;
  /** Default "-created", newest first. */
  order?: EntryOrder;
  /** 1 to 100, default 20. */
  limit?: number;
  after?: string | null;
}

export interface PutOptions<T = DataValue> {
  /** 1 to 64 characters of A-Z, a-z, 0-9, _, ., : and -; generated when left out. */
  id?: string;
  value: T;
  meta?: Record<string, string | number | boolean>;
  score?: number | null;
  /** The player who owns the entry, in a global collection; a player-scoped entry's is its player, and a room-scoped one has none. */
  owner?: string | null;
  /** The version the entry must have; 0 means it must not exist. */
  version?: number;
  /** See {@link WriteOptions.once}. */
  once?: string;
  /**
   * The entry's files, room code only, by file field: bytes to put a new file, or a file the
   * entry has in that field to keep it. A field left out has no file after the put. Without
   * `files`, a put keeps the entry's files as they are.
   */
  files?: Record<string, Uint8Array | FileInfo>;
}

export interface WriteOptions extends RequestOptions {
  /** The version the key or entry must have; 0 means it must have none. */
  version?: number;
  /**
   * Makes the write safe to repeat: 1 to 64 characters of A-Z, a-z, 0-9, _, ., : and -. A write
   * with a key the project used in the last day doesn't run again and resolves as the first
   * did; one with the same key but different arguments fails with E_INVALID. Derive it from
   * what happened, such as `reward:${matchId}:${player}`. Rooms and the server API only;
   * clients get E_INVALID.
   */
  once?: string;
}

/**
 * Moves files' bytes for room code: `put` stores a new file for a field, `get` reads one by its
 * key and `url` signs a URL that reads it.
 */
export interface FileTransport {
  put(collection: string, field: string, player: string | undefined, bytes: Uint8Array): Promise<FileInfo>;
  get(collection: string, key: string): Promise<Uint8Array>;
  url(collection: string, key: string, expiresIn?: number): Promise<FileUrl>;
  /** Gives up an upload no write took; never rejects. */
  abort(collection: string, key: string): Promise<void>;
}

/** The part of `fetch` that files use, so a local data bucket can stand in for it. */
export type BucketFetch = (
  url: string,
  init: { method: "GET" | "PUT"; headers?: Record<string, string>; body?: Uint8Array; signal?: AbortSignal },
) => Promise<{ status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

/**
 * Files moved straight to and from the data bucket: each op is a data call for a signed URL,
 * and the bytes go by `fetch`. A put whose bytes the bucket refuses gives up its upload.
 */
export function bucketFiles(query: DataQuery, fetch: BucketFetch): FileTransport {
  const send = async (url: string, init: Parameters<BucketFetch>[1]): Promise<{ status: number; arrayBuffer(): Promise<ArrayBuffer> } | undefined> => {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(FILE_TIMEOUT) });
    } catch {
      return undefined;
    }
  };
  const abort = async (collection: string, key: string): Promise<void> => {
    await query({ op: "file.abort", collection, key }).catch(() => undefined);
  };
  return {
    abort,
    async put(collection, field, player, bytes) {
      const sha256 = await sha256Hex(bytes);
      const named = (await query({ op: "file.put", collection, field, ...(player !== undefined && { player }), bytes: bytes.length, sha256 })) as { key: string; url: string; headers: Record<string, string> };
      // The request sets content-length from its body; the bucket checks it against the signed one.
      const { "content-length": _, ...headers } = named.headers;
      const res = await send(named.url, { method: "PUT", headers, body: bytes });
      if (!res || res.status < 200 || res.status > 299) {
        await abort(collection, named.key);
        throw new DataError("E_UNAVAILABLE", res ? `the data bucket refused the file with status ${res.status}` : "the file didn't reach the data bucket");
      }
      return { key: named.key, size: bytes.length, sha256 };
    },
    async get(collection, key) {
      const signed = (await query({ op: "file.get", collection, key })) as { url: string };
      const res = await send(signed.url, { method: "GET" });
      if (res?.status === 404) throw new DataError("E_NOT_FOUND", `file ${key} was replaced or deleted over an hour ago`);
      if (!res || res.status < 200 || res.status > 299) throw new DataError("E_UNAVAILABLE", res ? `the data bucket answered a read with status ${res.status}` : "the file didn't come from the data bucket");
      try {
        return new Uint8Array(await res.arrayBuffer());
      } catch {
        throw new DataError("E_UNAVAILABLE", "the file didn't come from the data bucket");
      }
    },
    async url(collection, key, expiresIn) {
      const signed = (await query({ op: "file.get", collection, key, ...(expiresIn !== undefined && { expiresIn }) })) as { url: string; bytes: number; sha256: string; expiresAt: number };
      return { url: signed.url, size: signed.bytes, sha256: signed.sha256, expiresAt: signed.expiresAt };
    },
  };
}

/** A period argument: "all", "day", "week" or "month" for the current one, or a full name such as "week:2026-W45". */
export type PeriodArg = string;

function toBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** A value as operations carry it: `{value}` for JSON, `{bytes}` in base64 for bytes. */
export function encodeDataValue(v: DataValue): { value: unknown } | { bytes: string } {
  return v instanceof Uint8Array ? { bytes: toBase64(v) } : { value: v === undefined ? null : v };
}

/** The value of a reply's `{value}` or `{bytes}`. */
export function decodeDataValue(o: { value?: unknown; bytes?: string }): DataValue {
  return typeof o.bytes === "string" ? fromBase64(o.bytes) : o.value;
}

/** Throws the DataError a reply carries, or returns its result. */
export function replyResult(reply: DataReply): unknown {
  if (reply.ok) return reply.result;
  throw new DataError(reply.error.code, reply.error.message);
}

interface Cached {
  /** Undefined for a key or entry known not to exist. */
  value: unknown;
  at: number;
}

/** The most keys a room's cache holds before it drops expired ones, and all of them if none expired. */
const CACHE_KEYS = 1024;

/**
 * What a room read and wrote of player data and entries, so a get within DATA_CACHE_MS of the
 * last read or write of the same key or entry needs no call. Each room has its own. It holds
 * at most CACHE_KEYS values, plus a record per key with calls in flight.
 */
export class DataCache {
  private readonly held = new Map<string, Cached>();
  /** Keys with calls in flight: how many, and a count bumped by each write, so a read that began before a write doesn't cache what it read. */
  private readonly flight = new Map<string, { calls: number; writes: number }>();

  constructor(private readonly now: () => number) {}

  get(k: string): { value: unknown } | undefined {
    const c = this.held.get(k);
    if (!c) return undefined;
    if (this.now() - c.at < DATA_CACHE_MS) return { value: c.value };
    this.held.delete(k);
    return undefined;
  }

  /**
   * Runs a call on key `k`. A write forgets what's held of the key until it answers. With
   * `kept`, what it returns for the result is held, undefined meaning the key is known not to
   * exist, unless a write began meanwhile. A write that fails leaves nothing held.
   */
  async track<T>(k: string, write: boolean, call: () => Promise<T>, kept?: (result: T) => unknown): Promise<T> {
    let f = this.flight.get(k);
    if (!f) this.flight.set(k, (f = { calls: 0, writes: 0 }));
    f.calls++;
    if (write) {
      f.writes++;
      this.held.delete(k);
    }
    const mark = f.writes;
    try {
      const r = await call();
      if (kept && f.writes === mark) this.keep(k, kept(r));
      return r;
    } catch (e) {
      if (write) this.drop(k);
      throw e;
    } finally {
      if (--f.calls === 0) this.flight.delete(k);
    }
  }

  private keep(k: string, value: unknown): void {
    if (this.held.size >= CACHE_KEYS && !this.held.has(k)) this.prune();
    this.held.set(k, { value, at: this.now() });
  }

  /** Forgets a key, and keeps reads of it in flight from holding what they read. */
  drop(k: string): void {
    this.held.delete(k);
    const f = this.flight.get(k);
    if (f) f.writes++;
  }

  dropPrefix(prefix: string): void {
    for (const k of [...this.held.keys(), ...this.flight.keys()]) if (k.startsWith(prefix)) this.drop(k);
  }

  /** How many keys it holds values or in-flight records for. */
  get size(): number {
    return new Set([...this.held.keys(), ...this.flight.keys()]).size;
  }

  private prune(): void {
    const now = this.now();
    for (const [k, c] of this.held) if (now - c.at >= DATA_CACHE_MS) this.held.delete(k);
    if (this.held.size >= CACHE_KEYS) this.held.clear();
  }
}

/** Runs a call through the cache when there is one. */
function tracked<T>(cache: DataCache | undefined, k: string, write: boolean, call: () => Promise<T>, kept?: (result: T) => unknown): Promise<T> {
  return cache ? cache.track(k, write, call, kept) : call();
}

/** A write's reply, `replayed` when its `once` key had been used. */
type Replayed = { replayed?: boolean };

function versioned(r: unknown): Versioned | undefined {
  if (r === null) return undefined;
  const o = r as { value?: unknown; bytes?: string; version: number };
  return { value: decodeDataValue(o), version: o.version };
}

/** A reply's entry, its files as FileInfo. */
function entry(r: unknown): Entry | undefined {
  if (r === null) return undefined;
  const { bytes: _, ...rest } = r as Entry & { bytes?: string };
  return { ...summary(rest), value: decodeDataValue(r as { value?: unknown; bytes?: string }) };
}

/** A reply's entry, its files as FileInfo: the wire gives each file's size as `bytes`. */
function summary<E extends EntrySummary>(e: E): E {
  const files = e.files as Record<string, { key: string; bytes: number; sha256: string; publicUrl?: string }> | undefined;
  if (!files) return e;
  return {
    ...e,
    files: Object.fromEntries(Object.entries(files).map(([f, p]) => [f, { key: p.key, size: p.bytes, sha256: p.sha256, ...(p.publicUrl !== undefined && { publicUrl: p.publicUrl }) }])),
  };
}

/** The SHA-256 of `bytes` in lowercase hex. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Downloads a file from a URL room code handed out with `url()`, straight from the data bucket,
 * and checks it against the size and SHA-256 sent with it, such as the whole FileUrl. Rejects
 * with a DataError: E_NOT_FOUND once the file is gone, and E_UNAVAILABLE when the download fails,
 * the URL has expired, which needs a fresh one from the room, or the bytes don't match.
 */
export async function fetchFile(url: string | URL, file: { size: number; sha256: string }, opts: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
  let res: Response;
  try {
    res = await globalThis.fetch(url, { signal: opts.signal });
  } catch {
    throw new DataError("E_UNAVAILABLE", "the file didn't come from the data bucket");
  }
  if (res.status === 404) throw new DataError("E_NOT_FOUND", "the file was replaced or deleted over an hour ago");
  if (!res.ok) throw new DataError("E_UNAVAILABLE", `the file's URL answered ${res.status}; it may have expired, so ask the room for a fresh one`);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch {
    throw new DataError("E_UNAVAILABLE", "the file didn't come from the data bucket");
  }
  if (bytes.length !== file.size || (await sha256Hex(bytes)) !== file.sha256) {
    throw new DataError("E_UNAVAILABLE", `the file read back as ${bytes.length} bytes that don't match its size and SHA-256; try again`);
  }
  return bytes;
}

// Wrong bytes, from a fault anywhere between the bucket and the room, are never handed on.
async function checked(info: FileInfo, bytes: Uint8Array): Promise<Uint8Array> {
  const sha256 = await sha256Hex(bytes);
  if (bytes.length !== info.size || sha256 !== info.sha256) {
    throw new DataError("E_UNAVAILABLE", `file ${info.key} read back as ${bytes.length} bytes that don't match its size and SHA-256; try again`);
  }
  return bytes;
}

function copy<T>(v: T): T {
  return v instanceof Uint8Array ? (v.slice() as T) : v === undefined ? v : structuredClone(v);
}

/** One player's data: keys with JSON or bytes values, each with a version. */
export class PlayerData {
  /** @internal */
  constructor(
    private readonly query: DataQuery,
    private readonly player: () => string | Promise<string>,
    private readonly cache?: DataCache,
  ) {}

  private async k(key: string): Promise<{ player: string; ck: string }> {
    const player = await this.player();
    return { player, ck: `p\0${player}\0${key}` };
  }

  /** The value and its version, or undefined when the key has none. */
  async get<T = DataValue>(key: string, opts: RequestOptions = {}): Promise<Versioned<T> | undefined> {
    const { player, ck } = await this.k(key);
    const hit = this.cache?.get(ck);
    if (hit) return copy(hit.value) as Versioned<T> | undefined;
    const got = await tracked(this.cache, ck, false, async () => versioned(await this.query({ op: "player.get", player, key }, opts.signal)), copy);
    return got as Versioned<T> | undefined;
  }

  /**
   * Writes a value, at most 64 KB as JSON or bytes; undefined is stored as null. With `version`,
   * fails with E_VERSION unless the key has that version; 0 means it must have none. Resolves
   * with the new version.
   */
  async set(key: string, value: DataValue, opts: WriteOptions = {}): Promise<{ version: number }> {
    const { player, ck } = await this.k(key);
    const stored = value === undefined ? null : copy(value);
    const r = await tracked(
      this.cache,
      ck,
      true,
      async () => (await this.query({ op: "player.set", player, key, ...encodeDataValue(value), version: opts.version, once: opts.once }, opts.signal)) as { version: number } & Replayed,
      (r) => ({ value: copy(stored), version: r.version }),
    );
    this.forgetReplayed(r, ck);
    return { version: r.version };
  }

  /**
   * Adds `by` to a number, creating it at 0, and resolves with the new number. Fails with E_TYPE
   * on a value that isn't one. A repeat with `once` resolves with the number the first write
   * made, which may have changed since.
   */
  async increment(key: string, by = 1, opts: Pick<WriteOptions, "once" | "signal"> = {}): Promise<number> {
    const { player, ck } = await this.k(key);
    const r = await tracked(
      this.cache,
      ck,
      true,
      async () => (await this.query({ op: "player.increment", player, key, by, once: opts.once }, opts.signal)) as { value: number; version: number } & Replayed,
      (r) => ({ value: r.value, version: r.version }),
    );
    this.forgetReplayed(r, ck);
    return r.value;
  }

  /** Deletes a key; resolves with whether it existed. `version` works as for set. */
  async delete(key: string, opts: WriteOptions = {}): Promise<boolean> {
    const { player, ck } = await this.k(key);
    const r = await tracked(
      this.cache,
      ck,
      true,
      async () => (await this.query({ op: "player.delete", player, key, version: opts.version, once: opts.once }, opts.signal)) as { deleted: boolean } & Replayed,
      () => undefined,
    );
    this.forgetReplayed(r, ck);
    return r.deleted;
  }

  /** Every key with its value and version, sorted by key. Never cached. */
  async list(opts: RequestOptions = {}): Promise<({ key: string } & Versioned)[]> {
    const player = await this.player();
    const r = (await this.query({ op: "player.list", player }, opts.signal)) as { keys: { key: string; value?: unknown; bytes?: string; version: number }[] };
    return r.keys.map((k) => ({ key: k.key, value: decodeDataValue(k), version: k.version }));
  }

  /** A repeated write's reply is the first write's, which may be out of date, so it isn't held. */
  private forgetReplayed(r: Replayed, ck: string): void {
    if (r.replayed) this.cache?.drop(ck);
  }

  /** Forgets what the room holds of this player's data, so the next get reads it again. */
  async refresh(): Promise<void> {
    this.cache?.dropPrefix(`p\0${await this.player()}\0`);
  }
}

/**
 * A collection of entries, declared in irt.config.ts. In a player-scoped collection it's one
 * player's entries: a client's own, or the player `of` names; in a room-scoped one, the room's.
 */
export class Collection<F extends FileInfo = FileInfo> {
  /** @internal */
  constructor(
    private readonly query: DataQuery,
    readonly name: string,
    private readonly cache?: DataCache,
    /** The player whose entries of a player-scoped collection this reaches. */
    readonly player?: string,
    /** How room code moves files; without it, `files` in a put is refused. */
    private readonly files?: FileTransport,
  ) {}

  /**
   * The same collection for `player`'s entries, in a player-scoped collection. Rooms and the
   * server API name a player for every call to one; a client reaches its own without this, and
   * another player's only with `clientRead: true`. Throws a DataError for a bot, which has no
   * entries. The SDK doesn't know a collection's scope, so on any other collection this
   * returns a handle whose calls reject with E_INVALID.
   */
  of(player: string): Collection<F> {
    if (isBot(player)) throw new DataError("E_INVALID", `${player} is a bot, and bots have no entries`);
    return new Collection<F>(this.query, this.name, this.cache, player, this.files);
  }

  /** The entry with each file able to read its bytes, when room code reads it. */
  private readable<E extends EntrySummary>(e: E): E {
    const files = this.files;
    if (!files || !e.files) return e;
    const name = this.name;
    const out: Record<string, EntryFile> = {};
    for (const [f, info] of Object.entries(e.files)) {
      out[f] = { ...info, bytes: async () => checked(info, await files.get(name, info.key)), url: (opts) => files.url(name, info.key, opts?.expiresIn) };
    }
    return { ...e, files: out };
  }

  /** The prefix of the cache keys of this handle's entries, the player's for one from `of`. */
  private get prefix(): string {
    return `e\0${this.name}\0${this.player ?? ""}\0`;
  }

  private ck(id: string): string {
    return this.prefix + id;
  }

  /** The entry with its value, or undefined. */
  async get<T = DataValue>(id: string, opts: RequestOptions = {}): Promise<Entry<T, F> | undefined> {
    const ck = this.ck(id);
    const hit = this.cache?.get(ck);
    const got = hit
      ? (copy(hit.value) as Entry | undefined)
      : await tracked(this.cache, ck, false, async () => entry(await this.query({ op: "entry.get", collection: this.name, player: this.player, id }, opts.signal)), copy);
    return (got && this.readable(got)) as Entry<T, F> | undefined;
  }

  /**
   * Creates or replaces an entry: its value, `meta`, `score` and `owner`, each left out becoming
   * empty. With `version`, fails with E_VERSION unless the entry has it; 0 means it must not
   * exist. The data service sets the entry's times, so the room's next get of it reads it again.
   */
  async put(entry: PutOptions, opts: RequestOptions = {}): Promise<{ id: string; version: number }> {
    const { value, files, ...rest } = entry;
    const uploaded: string[] = [];
    let named: Record<string, { key: string }> | undefined;
    const call = async () =>
      (await this.query({ op: "entry.put", collection: this.name, player: this.player, ...rest, ...encodeDataValue(value), ...(named && { files: named }) }, opts.signal)) as {
        id: string;
        version: number;
      };
    try {
      named = files === undefined ? undefined : await this.upload(files, uploaded);
      // A new entry's generated ID isn't known until it answers, and nothing is held for it.
      return await (entry.id === undefined ? call() : tracked(this.cache, this.ck(entry.id), true, call));
    } catch (e) {
      // An upload the write took, as when it timed out after committing, is no longer one, and
      // the data service answers its abort with nothing to give up.
      await Promise.all(uploaded.map((key) => this.files?.abort(this.name, key)));
      throw e;
    }
  }

  /**
   * Puts each new file of a put, one at a time, adding each new key to `uploaded`, and names
   * every file the put keeps by its key.
   */
  private async upload(files: Record<string, Uint8Array | FileInfo>, uploaded: string[]): Promise<Record<string, { key: string }>> {
    if (!this.files) throw new DataError("E_FORBIDDEN", "only room code writes files; leave files out to keep the entry's");
    if (typeof files !== "object" || files === null) throw new DataError("E_INVALID", "files must be an object of file fields");
    const named: Record<string, { key: string }> = {};
    for (const [field, f] of Object.entries(files)) {
      if (f instanceof Uint8Array) {
        if (f.length > MAX_FILE) throw new DataError("E_INVALID", `files.${field} is ${f.length} bytes; a file is at most 32 MiB`);
        const key = (await this.files.put(this.name, field, this.player, f)).key;
        uploaded.push(key);
        named[field] = { key };
      } else if (typeof f === "object" && f !== null && typeof f.key === "string") {
        named[field] = { key: f.key };
      } else {
        throw new DataError("E_INVALID", `files.${field} must be a Uint8Array, or a file of the entry's to keep`);
      }
    }
    return named;
  }

  /** Entries without their values, at most 100 a page. Never cached. */
  async list(opts: ListOptions = {}): Promise<Page<EntrySummary<F>>> {
    const { signal, ...rest } = opts;
    const page = (await this.query({ op: "entry.list", collection: this.name, player: this.player, ...rest }, signal)) as Page<EntrySummary>;
    return { ...page, entries: page.entries.map((e) => this.readable(summary(e)) as EntrySummary<F>) };
  }

  /** Deletes an entry; resolves with whether it existed. `version` works as for put. */
  async delete(id: string, opts: WriteOptions = {}): Promise<boolean> {
    const r = await tracked(
      this.cache,
      this.ck(id),
      true,
      async () => (await this.query({ op: "entry.delete", collection: this.name, player: this.player, id, version: opts.version, once: opts.once }, opts.signal)) as { deleted: boolean } & Replayed,
      () => undefined,
    );
    // A repeated delete's reply is the first's; the entry may exist again since.
    if (r.replayed) this.cache?.drop(this.ck(id));
    return r.deleted;
  }

  /** Forgets what the room holds of this collection's entries: every player's, or the player's for one from `of`. */
  refresh(): void {
    this.cache?.dropPrefix(this.player === undefined ? `e\0${this.name}\0` : this.prefix);
  }
}

/** A leaderboard: a collection of players' scores per period, written by submit. */
export class Leaderboard {
  /** @internal */
  constructor(
    private readonly query: DataQuery,
    readonly name: string,
  ) {}

  /** Applies the board's `keep` rule to the player's entry in every period, and resolves with what each keeps. */
  async submit(player: string, score: number, opts: { meta?: Record<string, string | number | boolean>; once?: string } & RequestOptions = {}): Promise<{ period: string; score: number }[]> {
    const r = (await this.query({ op: "board.submit", collection: this.name, player, score, meta: opts.meta, once: opts.once }, opts.signal)) as { periods: { period: string; score: number }[] };
    return r.periods;
  }

  /** The best entries of a period, default "all", at most 100 a page. Never cached. */
  async top(opts: { period?: PeriodArg; limit?: number; after?: string | null } & RequestOptions = {}): Promise<Page<RankedEntry>> {
    const { signal, ...rest } = opts;
    return (await this.query({ op: "board.top", collection: this.name, ...rest }, signal)) as Page<RankedEntry>;
  }

  /** The player's rank and up to `count` entries either side, default 2, or undefined when the player has no entry. Never cached. */
  async around(player: string, opts: { period?: PeriodArg; count?: number } & RequestOptions = {}): Promise<{ rank: number; entries: RankedEntry[] } | undefined> {
    const { signal, ...rest } = opts;
    const r = await this.query({ op: "board.around", collection: this.name, player, ...rest }, signal);
    return (r ?? undefined) as { rank: number; entries: RankedEntry[] } | undefined;
  }

  /** Deletes the player's entry in every period, and resolves with whether it had one. */
  async delete(player: string, opts: { once?: string } & RequestOptions = {}): Promise<boolean> {
    const r = (await this.query({ op: "entry.delete", collection: this.name, id: player, once: opts.once }, opts.signal)) as { deleted: boolean };
    return r.deleted;
  }

  /** Leaderboard reads aren't cached, so there's nothing to forget; here so every data handle has it. */
  refresh(): void {}
}
