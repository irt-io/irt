import { brand } from "./brand.js";

/** The data service's error codes, as every caller of it sees them. */
export type DataErrorCode = "E_INVALID" | "E_FORBIDDEN" | "E_UNKNOWN" | "E_VERSION" | "E_TYPE" | "E_QUOTA" | "E_LIMIT" | "E_SPENDING" | "E_UNAVAILABLE";

/** The web's error names DataError uses, so a game can branch on `e.name` as it would for IrtError. */
export type DataErrorName = "DataError" | "NotAllowedError" | "NotFoundError" | "VersionError" | "QuotaExceededError" | "NetworkError" | "AbortError" | "TimeoutError";

const DATA_ERROR_NAMES: Record<DataErrorCode, DataErrorName> = {
  E_INVALID: "DataError",
  E_FORBIDDEN: "NotAllowedError",
  E_UNKNOWN: "NotFoundError",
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
/** How long the room SDK answers a get from what the room last read or wrote of that key or entry. */
export const DATA_CACHE_MS = 5000;

/** A value as player data and entries hold it: JSON, or bytes. */
export type DataValue = unknown;

/** A stored player data value with its version, which goes up on every write. */
export interface Versioned<T = DataValue> {
  value: T;
  version: number;
}

/** An entry of a collection without its value, as lists give it. */
export interface EntrySummary {
  id: string;
  meta: Record<string, string | number | boolean>;
  score: number | null;
  owner: string | null;
  version: number;
  /** Wall-clock milliseconds since the epoch, set by the data service. */
  created: number;
  updated: number;
}

export interface Entry<T = DataValue> extends EntrySummary {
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
  /** Only this player's entries. Under `clientRead: "own"` a client lists its own whether or not it passes this, and any other player is E_FORBIDDEN. */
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
  owner?: string | null;
  /** The version the entry must have; 0 means it must not exist. */
  version?: number;
  /** See {@link WriteOptions.once}. */
  once?: string;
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

function entry(r: unknown): Entry | undefined {
  if (r === null) return undefined;
  const { bytes: _, ...rest } = r as Entry & { bytes?: string };
  return { ...rest, value: decodeDataValue(r as { value?: unknown; bytes?: string }) };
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

/** A collection of entries, declared in irt.config.ts. */
export class Collection {
  /** @internal */
  constructor(
    private readonly query: DataQuery,
    readonly name: string,
    private readonly cache?: DataCache,
  ) {}

  private ck(id: string): string {
    return `e\0${this.name}\0${id}`;
  }

  /** The entry with its value, or undefined. */
  async get<T = DataValue>(id: string, opts: RequestOptions = {}): Promise<Entry<T> | undefined> {
    const ck = this.ck(id);
    const hit = this.cache?.get(ck);
    if (hit) return copy(hit.value) as Entry<T> | undefined;
    const got = await tracked(this.cache, ck, false, async () => entry(await this.query({ op: "entry.get", collection: this.name, id }, opts.signal)), copy);
    return got as Entry<T> | undefined;
  }

  /**
   * Creates or replaces an entry: its value, `meta`, `score` and `owner`, each left out becoming
   * empty. With `version`, fails with E_VERSION unless the entry has it; 0 means it must not
   * exist. The data service sets the entry's times, so the room's next get of it reads it again.
   */
  async put(entry: PutOptions, opts: RequestOptions = {}): Promise<{ id: string; version: number }> {
    const { value, ...rest } = entry;
    const call = async () => (await this.query({ op: "entry.put", collection: this.name, ...rest, ...encodeDataValue(value) }, opts.signal)) as { id: string; version: number };
    // A new entry's generated ID isn't known until it answers, and nothing is held for it.
    return entry.id === undefined ? call() : tracked(this.cache, this.ck(entry.id), true, call);
  }

  /** Entries without their values, at most 100 a page. Never cached. */
  async list(opts: ListOptions = {}): Promise<Page<EntrySummary>> {
    const { signal, ...rest } = opts;
    return (await this.query({ op: "entry.list", collection: this.name, ...rest }, signal)) as Page<EntrySummary>;
  }

  /** Deletes an entry; resolves with whether it existed. `version` works as for put. */
  async delete(id: string, opts: WriteOptions = {}): Promise<boolean> {
    const r = await tracked(
      this.cache,
      this.ck(id),
      true,
      async () => (await this.query({ op: "entry.delete", collection: this.name, id, version: opts.version, once: opts.once }, opts.signal)) as { deleted: boolean } & Replayed,
      () => undefined,
    );
    // A repeated delete's reply is the first's; the entry may exist again since.
    if (r.replayed) this.cache?.drop(this.ck(id));
    return r.deleted;
  }

  /** Forgets what the room holds of this collection's entries. */
  refresh(): void {
    this.cache?.dropPrefix(`e\0${this.name}\0`);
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

  /** Leaderboard reads aren't cached, so there's nothing to forget; here so every data handle has it. */
  refresh(): void {}
}
