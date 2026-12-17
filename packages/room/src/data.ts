import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import {
  isBot,
  type BoardPeriod,
  DATA_KEY,
  FILE_FIELD,
  type DataErrorCode,
  type DataOp,
  type DataReply,
  type DataSettings,
  MAX_COLLECTION_ENTRIES,
  MAX_DATA_REQUEST,
  MAX_DATA_VALUE,
  MAX_ENTRY_META,
  MAX_FILE,
  MAX_FILE_FIELDS,
  MAX_PAGE,
  MAX_PLAYER_BYTES,
  MAX_PLAYER_KEYS,
  type ResolvedCollection,
  type ResolvedData,
  resolveData,
} from "@irtio/protocol";

/**
 * Who sends an operation, which decides what it may do. A client without a player has no token,
 * which the router allows only for leaderboard reads, with guests on or
 * `players.readLeaderboardsWithoutToken`. A room's generation and incarnation, its record's
 * `created`, place and fence its room-scoped entries.
 */
export type DataCaller =
  | { kind: "room"; room: string; generation?: number; incarnation?: number }
  | { kind: "client"; player: string }
  | { kind: "client"; player?: undefined }
  | { kind: "server" };

/** What a client with no token may do. */
const TOKENLESS_OPS = ["board.top", "board.around"];

/** Whether an operation is one the router forwards with no token, when the project allows it. */
export function readsWithoutToken(op: unknown): boolean {
  return typeof op === "object" && op !== null && TOKENLESS_OPS.includes((op as { op?: unknown }).op as string);
}

// A failing or read-only disk isn't among them: it still fails as any other error does.
const FULL_ERRNOS = new Set(["ENOSPC", "EDQUOT", "EFBIG"]);
// SQLite's primary result code for a full disk; extended codes keep it in the low byte.
const SQLITE_FULL = 13;

/**
 * What the disk said when `e` is a write it refused for want of space, such as `ENOSPC` or
 * SQLite's "database or disk is full", which fails that write and not the room host; undefined
 * for any other error.
 */
export function diskFault(e: unknown): string | undefined {
  if (!(e instanceof Error)) return undefined;
  const { code, errcode, errstr } = e as Error & { code?: unknown; errcode?: unknown; errstr?: unknown };
  if (typeof code === "string" && FULL_ERRNOS.has(code)) return code;
  if (code === "ERR_SQLITE_ERROR" && typeof errcode === "number" && (errcode & 0xff) === SQLITE_FULL) return String(errstr);
  return undefined;
}

/** Writes a file under a temporary name and renames it into place, so a write the disk cuts short leaves the file as it was. */
export function atomicWrite(path: string, data: string | Uint8Array): void {
  try {
    writeFileSync(`${path}.tmp`, data);
    renameSync(`${path}.tmp`, path);
  } catch (e) {
    rmSync(`${path}.tmp`, { force: true });
    throw e;
  }
}

function tokenless(caller: DataCaller): boolean {
  return caller.kind === "client" && caller.player === undefined;
}

export interface LocalDataOptions {
  /** An SQLite file, created if missing; default ":memory:". */
  path?: string;
  /** Wall-clock milliseconds since the epoch, which sets entries' times and leaderboard periods. */
  now?: () => number;
  /** A directory that keeps files' bytes, created if missing; by default they're kept in memory. */
  files?: string;
  /**
   * Where public files are served, which each one's ULID follows in its `publicUrl`; by
   * default `http://bucket.irt.localhost/_irt/files/`, which only `bucket` answers.
   */
  publicFiles?: () => string;
}

class Fail extends Error {
  constructor(
    readonly code: DataErrorCode,
    message: string,
  ) {
    super(message);
  }
}

function fail(code: DataErrorCode, message: string): never {
  throw new Fail(code, message);
}

const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** Guests' player data is deleted this long after it was last written. */
const GUEST_RETENTION = 90 * DAY;
/** Periods kept before the current one of each kind. */
const KEPT_PERIODS = 3;
const MAX_AROUND = 10;
const DEFAULT_LIMIT = 20;
const ORDERS = ["score", "-score", "created", "-created", "updated", "-updated"];
/** The writes that take `once`. `player.purge` doesn't: a repeat would answer `done: false` for ever. */
const WRITES = ["player.set", "player.increment", "player.delete", "entry.put", "entry.delete", "board.submit"];
const ONCE_KEY = /^[A-Za-z0-9_.:-]{1,64}$/;
const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
// How long an object stays once no entry points to it, so a reader holding the entry still finds its file.
const UNREFERENCED_MS = HOUR;
// How long an upload can be taken by a write of its entry.
const UPLOAD_TAKEN_MS = HOUR;
// How long after `file.put` the sweep deletes an upload no write took.
const UPLOAD_KEPT_MS = 75 * 60_000;
// How long after `file.put` the sweep deletes an upload given up, once no write through its URL
// can still land.
const GIVEN_UP_MS = 5 * 60_000;
// The most bytes of files a project keeps, as in one region's data bucket.
const MAX_PROJECT_FILES = 20 * 1024 ** 3;
// The content type every object is written with.
const CONTENT_TYPE = "application/octet-stream";
const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Crockford's base32, which ULIDs are written in.
const ULID_CHARS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const SHA256 = /^[0-9a-f]{64}$/;
// Where the URLs LocalData signs point, which only its `bucket` answers.
const BUCKET_ORIGIN = "http://bucket.irt.localhost";
// The path of public files, on a site deployed and on the bucket here.
const PUBLIC_FILES = "/_irt/files/";
// A public file is served as an image only when its bytes start as one does, as the sites
// Worker serves it.
const IMAGES: [string, (b: Uint8Array) => boolean][] = [
  ["image/png", (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ["image/jpeg", (b) => startsWith(b, [0xff, 0xd8, 0xff])],
  ["image/gif", (b) => asciiAt(b, 0, "GIF87a") || asciiAt(b, 0, "GIF89a")],
  ["image/webp", (b) => asciiAt(b, 0, "RIFF") && asciiAt(b, 8, "WEBP")],
  ["image/avif", (b) => asciiAt(b, 4, "ftypavif") || asciiAt(b, 4, "ftypavis")],
  ["image/x-icon", (b) => startsWith(b, [0x00, 0x00, 0x01, 0x00])],
];
// How long a URL it signs lasts, unless a read asks for longer, up to the most.
const URL_FOR_MS = 60_000;
const MAX_READ_URL_FOR_MS = 600_000;

interface Project {
  data: ResolvedData;
  refused: boolean;
  // The project's ID, under which its files' keys are.
  id: string;
}

interface Value {
  json: string | null;
  bytes: Uint8Array | null;
  size: number;
}

interface PlayerRow {
  value: string | null;
  bytes: Uint8Array | null;
  size: number;
  version: number;
}

interface EntryRow {
  id: string;
  value: string | null;
  bytes: Uint8Array | null;
  meta: string;
  score: number | null;
  owner: string | null;
  version: number;
  created: number;
  updated: number;
  files: string | null;
}

// An entry's file as entries keep it.
interface Pointer {
  key: string;
  bytes: number;
  sha256: string;
}

type Files = Record<string, Pointer>;

type Meta = Record<string, string | number | boolean>;

/**
 * The data service's operations on SQLite, for `irt dev`, self-hosted room hosts and
 * `@irtio/testing`. Runs the same conformance cases as the managed data service, without its rate
 * limits or metering.
 */
/** A row of player data or a collection entry, as the inspector shows it. */
export type DataRow = Record<string, unknown>;

export class LocalData {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly projects = new Map<string, Project>();
  private readonly statements = new Map<string, StatementSync>();
  private sweepAt = 0;
  // Files' bytes by key, unless a directory keeps them.
  private readonly objects = new Map<string, Uint8Array>();
  private readonly dir: string | undefined;
  // Signs the URLs `bucket` answers.
  private readonly secret = randomBytes(32);
  private readonly publicFiles: () => string;
  // When a write the disk refused was last logged, so a full disk logs a line a minute at most.
  private faultLoggedAt = -Infinity;

  constructor(opts: LocalDataOptions = {}) {
    this.db = new DatabaseSync(opts.path ?? ":memory:");
    this.now = opts.now ?? Date.now;
    this.dir = opts.files;
    this.publicFiles = opts.publicFiles ?? (() => `${BUCKET_ORIGIN}${PUBLIC_FILES}`);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS player_data (
        project TEXT NOT NULL, player TEXT NOT NULL, key TEXT NOT NULL,
        value TEXT, bytes BLOB, size INTEGER NOT NULL, version INTEGER NOT NULL, updated INTEGER NOT NULL,
        PRIMARY KEY (project, player, key)
      );
      CREATE TABLE IF NOT EXISTS entries (
        project TEXT NOT NULL, collection TEXT NOT NULL, period TEXT NOT NULL, id TEXT NOT NULL,
        value TEXT, bytes BLOB, meta TEXT NOT NULL, score REAL, owner TEXT,
        version INTEGER NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
        PRIMARY KEY (project, collection, period, id)
      );
      CREATE TABLE IF NOT EXISTS once_keys (
        project TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, result TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (project, key)
      );
      CREATE INDEX IF NOT EXISTS entries_owner ON entries (project, collection, owner);
      CREATE INDEX IF NOT EXISTS entries_score ON entries (project, collection, period, score);
      CREATE TABLE IF NOT EXISTS scoped_entries (
        project TEXT NOT NULL, collection TEXT NOT NULL, part TEXT NOT NULL, id TEXT NOT NULL,
        value TEXT, bytes BLOB, meta TEXT NOT NULL, score REAL, owner TEXT,
        version INTEGER NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
        PRIMARY KEY (project, collection, part, id)
      );
      CREATE INDEX IF NOT EXISTS scoped_entries_part ON scoped_entries (project, part);
      CREATE TABLE IF NOT EXISTS fences (
        project TEXT NOT NULL, room TEXT NOT NULL, incarnation INTEGER NOT NULL, generation INTEGER NOT NULL,
        PRIMARY KEY (project, room, incarnation)
      );
      CREATE TABLE IF NOT EXISTS file_uploads (
        project TEXT NOT NULL, key TEXT NOT NULL, collection TEXT NOT NULL, field TEXT NOT NULL, part TEXT NOT NULL,
        bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, created INTEGER NOT NULL,
        PRIMARY KEY (project, key)
      );
      CREATE TABLE IF NOT EXISTS file_unreferenced (
        project TEXT NOT NULL, key TEXT NOT NULL, bytes INTEGER NOT NULL, due INTEGER NOT NULL,
        PRIMARY KEY (project, key)
      );
      CREATE INDEX IF NOT EXISTS file_uploads_age ON file_uploads (created);
      CREATE INDEX IF NOT EXISTS file_unreferenced_due ON file_unreferenced (due);
    `);
    // A data file from before files has entries without the column.
    for (const table of ["entries", "scoped_entries"]) {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!columns.some((c) => c.name === "files")) this.db.exec(`ALTER TABLE ${table} ADD COLUMN files TEXT`);
    }
  }

  /**
   * Sets a project's `data` settings, as its live build declares them. `refused` answers every
   * call with E_SPENDING. `id` is the project's ID, a lowercase UUID, which its files' keys are
   * under; by default one made from `project`, the same each time.
   */
  configure(project: string, data: DataSettings | undefined, refused = false, id = projectId(project)): void {
    if (!PROJECT_ID.test(id)) throw new Error(`project ID ${JSON.stringify(id)} isn't a lowercase UUID`);
    this.projects.set(project, { data: resolveData(data), refused, id });
  }

  close(): void {
    this.db.close();
  }

  /**
   * Deletes a deleted room's room-scoped entries, fences and once keys. A room created again in
   * the same millisecond has the same incarnation, so they'd otherwise be its. Room IDs have no
   * GLOB wildcards.
   */
  forgetRoom(project: string, room: string): void {
    this.write(() => {
      this.unreference(project, this.all<{ files: string | null }>("DELETE FROM scoped_entries WHERE project = ? AND part GLOB ? RETURNING files", project, `room:*:${room}`), this.now());
      this.exec("DELETE FROM fences WHERE project = ? AND room = ?", project, room);
      this.exec("DELETE FROM once_keys WHERE project = ? AND key GLOB ?", project, `${room}/*`);
    });
  }

  /** The projects with player data or collection entries, for the `irt dev` inspector. */
  projectsWithData(): string[] {
    const rows = this.all<{ project: string }>(
      "SELECT project FROM player_data UNION SELECT project FROM entries UNION SELECT project FROM scoped_entries ORDER BY project",
    );
    return rows.map((r) => r.project);
  }

  /**
   * A project's player data and collection entries, most recently updated first, at most `limit`
   * of each, for the `irt dev` inspector. A bytes value is its length, as `"<n bytes>"`.
   */
  inspect(project: string, limit = 500): { players: DataRow[]; entries: DataRow[] } {
    type Row = { value: string | null; bytes: Uint8Array | null; meta?: string } & Record<string, unknown>;
    const shown = ({ value, bytes, meta, ...rest }: Row): DataRow => ({
      ...rest,
      value: bytes ? `<${bytes.length} bytes>` : value === null ? null : (JSON.parse(value) as unknown),
      ...(meta !== undefined && { meta: JSON.parse(meta) as unknown }),
    });
    const players = this.all<Row>(
      "SELECT player, key, value, bytes, version, updated FROM player_data WHERE project = ? ORDER BY updated DESC LIMIT ?",
      project,
      limit,
    );
    const entries = this.all<Row>(
      `SELECT collection, period AS part, id, value, bytes, meta, score, owner, version, updated FROM entries WHERE project = ?
       UNION ALL SELECT collection, part, id, value, bytes, meta, score, owner, version, updated FROM scoped_entries WHERE project = ?
       ORDER BY updated DESC LIMIT ?`,
      project,
      project,
      limit,
    );
    return { players: players.map(shown), entries: entries.map(shown) };
  }

  /** Runs one operation, as the data service's `POST /internal/query` does. */
  query(project: string, caller: DataCaller, op: unknown): DataReply {
    return this.answer(project, caller, op, false);
  }

  /**
   * Runs `file.put`, `file.get` or `file.abort`, as the data service's `POST /internal/files`
   * does. The URLs it signs are this LocalData's own, which `bucket` answers.
   */
  file(project: string, caller: DataCaller, op: unknown): DataReply {
    return this.answer(project, caller, op, true);
  }

  /**
   * Answers a request to a URL `file.put` or `file.get` signed, as the data bucket does: a PUT
   * must send exactly the bytes the URL was signed for, with the headers `file.put` named, and
   * only once; a URL lasts as long as it was signed for. It refuses any header the URL didn't
   * sign, which the data bucket would store with the object.
   */
  bucket(url: string, init: { method?: string; headers?: Record<string, string>; body?: Uint8Array } = {}): { status: number; body: Uint8Array } {
    const none = new Uint8Array();
    const method = (init.method ?? "GET").toUpperCase();
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { status: 400, body: none };
    }
    const key = decodeURIComponent(parsed.pathname.slice(1));
    const expires = Number(parsed.searchParams.get("expires"));
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const body = init.body ?? none;
    const names = method === "PUT" ? ["content-type", "if-none-match", "x-amz-checksum-sha256"] : [];
    const signed = method === "PUT" ? [String(body.length), ...names.map((n) => headers[n] ?? "")] : [];
    const unsigned = Object.entries(headers).some(([n, v]) => !names.includes(n) && !(n === "content-length" && v === String(body.length)));
    if (parsed.origin === BUCKET_ORIGIN && parsed.pathname.startsWith(PUBLIC_FILES) && method === "GET") {
      const file = this.publicFile(parsed.pathname.slice(PUBLIC_FILES.length));
      return file ? { status: 200, body: file.body } : { status: 404, body: none };
    }
    if (parsed.origin !== BUCKET_ORIGIN || !keyOk(key) || unsigned || parsed.searchParams.get("signature") !== this.signature(method, key, expires, signed) || this.now() > expires) {
      return { status: 403, body: none };
    }
    if (method === "GET") {
      const file = this.readObject(key);
      return file ? { status: 200, body: file } : { status: 404, body: none };
    }
    if (method !== "PUT") return { status: 405, body: none };
    if (createHash("sha256").update(body).digest("base64") !== headers["x-amz-checksum-sha256"]) return { status: 400, body: none };
    if (this.readObject(key)) return { status: 412, body: none };
    try {
      this.writeObject(key, body);
    } catch (e) {
      const fault = diskFault(e);
      if (!fault) throw e;
      const project = [...this.projects].find(([, p]) => key.startsWith(`data/${p.id}/`))?.[0] ?? "";
      this.logFault(project, `a file wasn't stored: ${fault}`);
      return { status: 503, body: none };
    }
    return { status: 200, body: none };
  }

  /**
   * A public file by the ULID its `publicUrl` ends with, and the type the sites Worker serves it
   * as: an image's when its bytes start as one, else `application/octet-stream`, a download.
   * Undefined unless an entry names it now in a field its collection declares public.
   */
  publicFile(name: string): { type: string; download: boolean; body: Uint8Array } | undefined {
    for (const [project, p] of this.projects) {
      const key = `data/${p.id}/${name}`;
      if (!keyOk(key) || !this.publicPointer(project, p, key)) continue;
      const body = this.readObject(key);
      if (!body) return undefined;
      const type = IMAGES.find(([, is]) => is(body))?.[0];
      return { type: type ?? CONTENT_TYPE, download: type === undefined, body };
    }
    return undefined;
  }

  // The file an entry names now under `key` in a field its collection declares public.
  private publicPointer(project: string, p: Project, key: string): Pointer | undefined {
    const rows = this.all<{ collection: string; field: string; file: string }>(
      `SELECT collection, f.key AS field, f.value AS file FROM entries, json_each(entries.files) AS f
         WHERE project = ?1 AND files IS NOT NULL AND json_extract(f.value, '$.key') = ?2
       UNION ALL SELECT collection, f.key, f.value FROM scoped_entries, json_each(scoped_entries.files) AS f
         WHERE project = ?1 AND files IS NOT NULL AND json_extract(f.value, '$.key') = ?2`,
      project,
      key,
    );
    for (const r of rows) {
      const c = Object.hasOwn(p.data.collections, r.collection) ? p.data.collections[r.collection] : undefined;
      if (c && Object.hasOwn(c.files, r.field) && c.files[r.field]!.public) return JSON.parse(r.file) as Pointer;
    }
    return undefined;
  }

  // A URL for `bucket`, which it checks with the same `method`, `key` and `signed` header values.
  private signedUrl(method: string, key: string, expiresIn: number, signed: string[], at = this.now()): string {
    const expires = at + expiresIn;
    return `${BUCKET_ORIGIN}/${key}?expires=${expires}&signature=${this.signature(method, key, expires, signed)}`;
  }

  private signature(method: string, key: string, expires: number, signed: string[]): string {
    return createHmac("sha256", this.secret).update([method, key, String(expires), ...signed].join("\n")).digest("hex");
  }

  private writeObject(key: string, file: Uint8Array): void {
    // Copied in and out, so neither the writer nor a reader changes what's stored.
    if (this.dir === undefined) {
      this.objects.set(key, file.slice());
      return;
    }
    const path = join(this.dir, key);
    mkdirSync(dirname(path), { recursive: true });
    atomicWrite(path, file);
  }

  private readObject(key: string): Uint8Array | undefined {
    if (this.dir === undefined) return this.objects.get(key)?.slice();
    try {
      return new Uint8Array(readFileSync(join(this.dir, key)));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
  }

  private deleteObject(key: string): void {
    if (this.dir === undefined) this.objects.delete(key);
    else rmSync(join(this.dir, key), { force: true });
  }

  private answer(project: string, caller: DataCaller, op: unknown, fileEndpoint: boolean): DataReply {
    try {
      return { ok: true, result: this.run(project, caller, op, fileEndpoint) };
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      if (e instanceof Fail) return { ok: false, error: { code: e.code, message: e.message } };
      const fault = diskFault(e);
      if (!fault) throw e;
      this.logFault(project, `a data call failed with E_UNAVAILABLE: the data file couldn't be written: ${fault}`);
      return { ok: false, error: { code: "E_UNAVAILABLE", message: `the data file couldn't be written: ${fault}` } };
    }
  }

  private logFault(project: string, msg: string): void {
    if (this.now() - this.faultLoggedAt < 60_000) return;
    this.faultLoggedAt = this.now();
    console.error(JSON.stringify({ level: "error", project, msg }));
  }

  private sql(text: string): StatementSync {
    let s = this.statements.get(text);
    if (!s) this.statements.set(text, (s = this.db.prepare(text)));
    return s;
  }

  private get<T>(text: string, ...params: SQLInputValue[]): T | undefined {
    return this.sql(text).get(...params) as T | undefined;
  }

  private all<T>(text: string, ...params: SQLInputValue[]): T[] {
    return this.sql(text).all(...params) as T[];
  }

  private exec(text: string, ...params: SQLInputValue[]): number {
    return Number(this.sql(text).run(...params).changes);
  }

  /** Runs `fn` in a transaction, or in the one already open. `query` rolls back on a throw. */
  private write<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    const out = fn();
    this.db.exec("COMMIT");
    return out;
  }

  private run(project: string, caller: DataCaller, raw: unknown, fileEndpoint: boolean): unknown {
    const p = this.projects.get(project) ?? { data: resolveData(undefined), refused: false, id: projectId(project) };
    if (p.refused) fail("E_SPENDING", "the project is over its spending limit, or its account is out of credit");
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("E_INVALID", "an operation is a JSON object with op");
    const op = withoutNulls(raw as DataOp);
    if (Buffer.byteLength(JSON.stringify(op)) > MAX_DATA_REQUEST) fail("E_INVALID", `the operation is over ${MAX_DATA_REQUEST / 1024} KB`);
    if (tokenless(caller) && !TOKENLESS_OPS.includes(op.op) && op.op !== "file.public") fail("E_FORBIDDEN", "this operation needs a player token");
    const now = this.now();
    // A disk too full for the sweep's deletes fails only writes; the sweep runs again on the next call.
    try {
      if (now >= this.sweepAt) {
        this.sweep(now);
        this.sweepAt = now + HOUR;
      }
      this.sweepFiles(now);
    } catch (e) {
      if (!diskFault(e)) throw e;
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
    const fileOp = op.op === "file.put" || op.op === "file.get" || op.op === "file.abort" || op.op === "file.public";
    if (fileEndpoint !== fileOp) fail("E_INVALID", fileEndpoint ? "/internal/files takes only file.put, file.get, file.abort and file.public" : `op ${JSON.stringify(op.op)} isn't an operation; see the data service's operations`);
    if (op.once !== undefined) return this.once(project, p, caller, op, now);
    return this.dispatch(project, p, caller, op, now);
  }

  /**
   * A write with a `once` key: answered with the reply of the write that used the key in the
   * last day, marked `replayed`, or run and its reply kept in the write's transaction, so a crash
   * can't keep the write without its key.
   */
  private once(project: string, p: Project, caller: DataCaller, op: DataOp, now: number): unknown {
    const key = op.once;
    if (typeof key !== "string" || !ONCE_KEY.test(key)) fail("E_INVALID", "once must be 1 to 64 of A-Z, a-z, 0-9 and _ . : -");
    if (!WRITES.includes(op.op)) fail("E_INVALID", `${op.op} doesn't take once`);
    if (caller.kind === "client") fail("E_INVALID", "clients can't use once");
    const { once: _, ...written } = op;
    const hash = canonical(written);
    // A room-scoped write's key is its room's own; `/` is never in one a caller gives.
    const c = typeof op.collection === "string" && Object.hasOwn(p.data.collections, op.collection) ? p.data.collections[op.collection] : undefined;
    let stored = key;
    if (caller.kind === "room" && c?.scope === "room" && (op.op === "entry.put" || op.op === "entry.delete")) {
      if (caller.incarnation === undefined) fail("E_UNAVAILABLE", "the room's host sent no incarnation");
      stored = `${caller.room}/${caller.incarnation}/${key}`;
    }
    // Looked up under the write lock, so another connection to the same file that wrote with the
    // key meanwhile is replayed, not run again.
    return this.write(() => {
      const kept = this.get<{ hash: string; result: string }>("SELECT hash, result FROM once_keys WHERE project = ? AND key = ? AND at > ?", project, stored, now - DAY);
      if (kept) {
        if (kept.hash !== hash) fail("E_INVALID", `once key ${key} was used for a different write`);
        return { ...(JSON.parse(kept.result) as object), replayed: true };
      }
      const result = this.dispatch(project, p, caller, op, now);
      this.exec("INSERT OR REPLACE INTO once_keys (project, key, hash, result, at) VALUES (?, ?, ?, ?, ?)", project, stored, hash, JSON.stringify(result), now);
      return result;
    });
  }

  private dispatch(project: string, p: Project, caller: DataCaller, op: DataOp, now: number): unknown {
    switch (op.op) {
      case "player.get":
      case "player.list":
      case "player.set":
      case "player.increment":
      case "player.delete":
      case "player.purge":
        return this.player(project, p, caller, op, now);
      case "entry.get":
      case "entry.list":
      case "entry.put":
      case "entry.delete":
        return this.entry(project, p, caller, op, now);
      case "board.submit":
      case "board.top":
      case "board.around":
        return this.board(project, p, caller, op, now);
      case "file.put":
        return this.filePut(project, p, caller, op, now);
      case "file.get":
        return this.fileGet(project, p, caller, op);
      case "file.abort":
        return this.fileAbort(project, p, caller, op, now);
      case "file.public":
        return this.filePublic(project, p, caller, op);
      default:
        return fail("E_INVALID", `op ${JSON.stringify(op.op)} isn't an operation; see the data service's operations`);
    }
  }

  private player(project: string, p: Project, caller: DataCaller, op: DataOp, now: number): unknown {
    if (tokenless(caller)) fail("E_FORBIDDEN", "this operation needs a player token");
    const player = playerArg(op, "player");
    if (op.op === "player.purge") {
      if (caller.kind !== "server") fail("E_FORBIDDEN", "only the server API may purge a player");
      // The data service deletes 1,000 rows a call; here one call deletes them all.
      return this.write(() => {
        const keys = this.exec("DELETE FROM player_data WHERE project = ? AND player = ?", project, player);
        const gone = [
          ...this.all<{ files: string | null }>("DELETE FROM entries WHERE project = ? AND owner = ? RETURNING files", project, player),
          ...this.all<{ files: string | null }>("DELETE FROM scoped_entries WHERE project = ? AND part = ? RETURNING files", project, `player:${player}`),
        ];
        this.unreference(project, gone, now);
        return { keys, entries: gone.length, done: true };
      });
    }
    if (op.op === "player.list") {
      if (caller.kind === "client" && caller.player !== player) fail("E_FORBIDDEN", "a client reads only its own player's data");
      const rows = this.all<PlayerRow & { key: string }>("SELECT key, value, bytes, size, version FROM player_data WHERE project = ? AND player = ? ORDER BY key", project, player);
      return { keys: rows.map((r) => ({ key: r.key, ...valueOf(r), version: r.version })) };
    }
    const key = keyArg(op, "key");
    let value: Value | undefined;
    let by = 0;
    if (op.op === "player.set") value = valueArg(op);
    if (op.op === "player.increment") {
      if (typeof op.by !== "number" || !Number.isFinite(op.by)) fail("E_INVALID", "by must be a finite number");
      by = op.by;
    }
    const version = op.op === "player.set" || op.op === "player.delete" ? versionArg(op) : undefined;
    if (caller.kind === "client") {
      if (caller.player !== player) fail("E_FORBIDDEN", "a client reads and writes only its own player's data");
      if (op.op !== "player.get" && !p.data.player.clientWrite.includes(key)) {
        fail("E_FORBIDDEN", `clients can't write player data key ${key}; list it in data.player.clientWrite to let them`);
      }
    }
    const row = this.get<PlayerRow>("SELECT value, bytes, size, version FROM player_data WHERE project = ? AND player = ? AND key = ?", project, player, key);
    if (op.op === "player.get") return row ? { ...valueOf(row), version: row.version } : null;
    if (op.op === "player.delete") {
      checkVersion(version, row?.version, `key ${key}`);
      if (row) this.exec("DELETE FROM player_data WHERE project = ? AND player = ? AND key = ?", project, player, key);
      return { deleted: row !== undefined };
    }
    let next: Value;
    let result: unknown;
    if (op.op === "player.increment") {
      let n = 0;
      if (row) {
        const old = row.value === null ? undefined : (JSON.parse(row.value) as unknown);
        if (typeof old !== "number") fail("E_TYPE", `key ${key} holds ${row.bytes ? "bytes" : "JSON that isn't a number"}, so it can't be incremented`);
        n = old;
      }
      const sum = n + by;
      if (!Number.isFinite(sum)) fail("E_INVALID", `incrementing key ${key} by ${by} gives a number that isn't finite`);
      const json = JSON.stringify(sum);
      next = { json, bytes: null, size: Buffer.byteLength(json) };
      result = { value: sum, version: (row?.version ?? 0) + 1 };
    } else {
      checkVersion(version, row?.version, `key ${key}`);
      next = value!;
      result = { version: (row?.version ?? 0) + 1 };
    }
    const totals = this.get<{ n: number; size: number | null }>("SELECT count(*) AS n, sum(size) AS size FROM player_data WHERE project = ? AND player = ?", project, player)!;
    if (!row && totals.n >= MAX_PLAYER_KEYS) fail("E_QUOTA", `player ${player} has ${MAX_PLAYER_KEYS} keys, the most a player has`);
    if ((totals.size ?? 0) - (row?.size ?? 0) + next.size > MAX_PLAYER_BYTES) fail("E_QUOTA", `player ${player}'s data would be over ${MAX_PLAYER_BYTES / 1024 / 1024} MB`);
    this.exec(
      `INSERT INTO player_data (project, player, key, value, bytes, size, version, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project, player, key) DO UPDATE SET value = excluded.value, bytes = excluded.bytes, size = excluded.size, version = excluded.version, updated = excluded.updated`,
      project,
      player,
      key,
      next.json,
      next.bytes,
      next.size,
      (row?.version ?? 0) + 1,
      now,
    );
    return result;
  }

  private collection(p: Project, op: DataOp): { name: string; c: ResolvedCollection } {
    const name = op.collection;
    if (typeof name !== "string") fail("E_INVALID", "collection must be a collection's name");
    const c = Object.hasOwn(p.data.collections, name) ? p.data.collections[name] : undefined;
    if (!c) fail("E_UNKNOWN", `collection ${JSON.stringify(name)} isn't declared in this project's settings.data.collections`);
    return { name, c };
  }

  private entry(project: string, p: Project, caller: DataCaller, op: DataOp, now: number): unknown {
    if (tokenless(caller)) fail("E_FORBIDDEN", "this operation needs a player token");
    // Arguments are checked before the collection, as every E_INVALID comes before E_UNKNOWN.
    const args = entryArgs(op);
    const { name, c } = this.collection(p, op);
    const client = caller.kind === "client" ? caller.player : undefined;
    if (c.leaderboard) {
      if (op.op !== "entry.delete") fail("E_UNKNOWN", `${name} is a leaderboard; use board.submit, board.top and board.around`);
      if (args.version !== undefined) fail("E_INVALID", "deleting a leaderboard entry takes no version");
      if (client !== undefined && (c.clientWrite !== "own" || client !== args.id)) fail("E_FORBIDDEN", `a client deletes only its own score from ${name}, with clientWrite "own"`);
      return { deleted: this.exec("DELETE FROM entries WHERE project = ? AND collection = ? AND period != '' AND id = ?", project, name, args.id!) > 0 };
    }
    const write = op.op === "entry.put" || op.op === "entry.delete";
    if (op.op === "entry.delete" && !DATA_KEY.test(args.id!)) fail("E_INVALID", "id must be 1 to 64 characters of A-Z, a-z, 0-9, _, ., : and -");
    const place = placeOf(name, c, caller, op, write);
    const undeclared = Object.keys(args.files ?? {}).find((f) => !Object.hasOwn(c.files, f));
    if (undeclared !== undefined) fail("E_INVALID", `collection ${name} has no file field ${undeclared}`);
    // Under clientRead "own" a client reads only the entries it owns.
    const only = client !== undefined && c.clientRead === "own" ? client : undefined;
    if (client !== undefined) {
      if ((op.op === "entry.get" || op.op === "entry.list") && c.clientRead !== true && c.clientRead !== "own") fail("E_FORBIDDEN", `clients can't read ${name}; set clientRead to let them`);
      if (write && c.clientWrite !== "own") fail("E_FORBIDDEN", `clients can't write ${name}; set clientWrite: "own" to let them`);
    }
    if (args.files && caller.kind !== "room") fail("E_FORBIDDEN", "only room code writes files; an entry.put without files keeps the entry's");
    if (op.op === "entry.list") {
      if (only !== undefined && args.owner !== undefined && args.owner !== only) fail("E_FORBIDDEN", `a client may only list its own entries of ${name}`);
      return this.list(project, name, c, place, only === undefined ? args : { ...args, owner: only });
    }
    const { table, column, part } = place;
    const read = () => (args.id === undefined ? undefined : this.get<EntryRow>(`SELECT * FROM ${table} WHERE project = ? AND collection = ? AND ${column} = ? AND id = ?`, project, name, part, args.id));
    if (op.op === "entry.get") {
      const row = read();
      return row && (only === undefined || row.owner === only) ? entryOf(row, true, c, this.publicFiles()) : null;
    }
    const unwritten = args.files ? this.unwrittenUploads(project, Object.values(args.files), now) : new Set<string>();
    // Fenced, checked and written in one transaction, so a refused write leaves the fence as it was.
    return this.write(() => {
      if (place.fence) this.fence(project, place.fence);
      const row = read();
      if (client !== undefined && row && row.owner !== client) fail("E_FORBIDDEN", `entry ${row.id} of ${name} isn't owned by player ${client}`);
      checkVersion(args.version, row?.version, `entry ${args.id}`);
      if (op.op === "entry.delete") {
        if (row) {
          this.exec(`DELETE FROM ${table} WHERE project = ? AND collection = ? AND ${column} = ? AND id = ?`, project, name, part, row.id);
          this.unreference(project, [row], now);
        }
        return { deleted: row !== undefined };
      }
      const owner = table === "scoped_entries" ? (place.player ?? null) : (client ?? args.owner ?? null);
      if (!row) {
        const total =
          table === "scoped_entries"
            ? this.get<{ n: number }>("SELECT count(*) AS n FROM scoped_entries WHERE project = ? AND collection = ? AND part = ?", project, name, part)!.n
            : this.get<{ n: number }>("SELECT count(*) AS n FROM entries WHERE project = ? AND collection = ?", project, name)!.n;
        if (total >= MAX_COLLECTION_ENTRIES) fail("E_QUOTA", `${name} has ${MAX_COLLECTION_ENTRIES} entries${table === "scoped_entries" ? ` for ${c.scope === "player" ? "the player" : "the room"}` : ""}, the most a collection has`);
        // A player-scoped collection has no maxOwn: its entry limit is per player.
        if (client !== undefined && table === "entries") {
          const owned = this.get<{ n: number }>("SELECT count(*) AS n FROM entries WHERE project = ? AND collection = ? AND period = '' AND owner = ?", project, name, client)!.n;
          if (owned >= c.maxOwn) fail("E_QUOTA", `player ${client} owns ${c.maxOwn} entries of ${name}, its maxOwn`);
        }
      }
      // A put without files keeps the entry's; one with files names them all.
      const old = row?.files ? (JSON.parse(row.files) as Files) : undefined;
      let files = old;
      if (args.files) {
        files = this.takeFiles(project, name, part, args.files, old, now, unwritten);
        const kept = Object.values(files ?? {}).map((f) => f.key);
        this.unreferenceFiles(
          project,
          Object.values(old ?? {}).filter((f) => !kept.includes(f.key)),
          now,
        );
      }
      const id = args.id ?? randomBytes(12).toString("base64url");
      const version = (row?.version ?? 0) + 1;
      this.exec(
        `INSERT INTO ${table} (project, collection, ${column}, id, value, bytes, meta, score, owner, version, created, updated, files) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (project, collection, ${column}, id) DO UPDATE SET value = excluded.value, bytes = excluded.bytes, meta = excluded.meta,
           score = excluded.score, owner = excluded.owner, version = excluded.version, updated = excluded.updated, files = excluded.files`,
        project,
        name,
        part,
        id,
        args.value!.json,
        args.value!.bytes,
        JSON.stringify(args.meta ?? {}),
        args.score ?? null,
        owner,
        version,
        now,
        now,
        files ? JSON.stringify(files) : null,
      );
      return { id, version };
    });
  }

  /** Refuses a write from an older generation of the room than one that has written, and raises the fence to the writer's. */
  private fence(project: string, f: Fence): void {
    const held = this.get<{ generation: number }>("SELECT generation FROM fences WHERE project = ? AND room = ? AND incarnation = ?", project, f.room, f.incarnation);
    if (held && held.generation > f.generation) fail("E_FORBIDDEN", `generation ${held.generation} of room ${f.room} has written, so generation ${f.generation} may not`);
    if (!held || held.generation < f.generation) {
      this.exec(
        "INSERT INTO fences (project, room, incarnation, generation) VALUES (?, ?, ?, ?) ON CONFLICT (project, room, incarnation) DO UPDATE SET generation = excluded.generation",
        project,
        f.room,
        f.incarnation,
        f.generation,
      );
    }
  }

  /**
   * The entry's files after a write naming `named`: each the entry's own file of that field, or
   * an upload of that collection, field and partition from the last hour, which this takes.
   * Undefined when it names none.
   */
  private takeFiles(project: string, collection: string, part: string, named: Record<string, string>, current: Files | undefined, now: number, unwritten: Set<string>): Files | undefined {
    const files: Files = {};
    for (const [field, key] of Object.entries(named).sort(([a], [b]) => (a < b ? -1 : 1))) {
      const own = current?.[field];
      if (own?.key === key) {
        files[field] = own;
        continue;
      }
      if (unwritten.has(key)) fail("E_INVALID", `files.${field}: the file wasn't uploaded, or the bucket holds other bytes than its file.put declared; put it again`);
      const upload = this.get<{ bytes: number; sha256: string }>(
        "DELETE FROM file_uploads WHERE project = ? AND key = ? AND collection = ? AND field = ? AND part = ? AND created > ? RETURNING bytes, sha256",
        project,
        key,
        collection,
        field,
        part,
        now - UPLOAD_TAKEN_MS,
      );
      if (!upload) fail("E_INVALID", `files.${field} is neither the entry's own file of ${field} nor an upload of it in the last hour; pass the file's bytes to upload it again`);
      files[field] = { key, bytes: upload.bytes, sha256: upload.sha256 };
    }
    return Object.keys(files).length > 0 ? files : undefined;
  }

  // The keys of uploads whose object isn't stored with the declared bytes, as the data service
  // asks the bucket before a write takes them. Other bytes are given up at once.
  private unwrittenUploads(project: string, keys: string[], now: number): Set<string> {
    const unwritten = new Set<string>();
    for (const key of keys) {
      const upload = this.get<{ bytes: number; sha256: string }>("SELECT bytes, sha256 FROM file_uploads WHERE project = ? AND key = ?", project, key);
      if (!upload) continue;
      const file = this.readObject(key);
      if (file && file.length === upload.bytes && createHash("sha256").update(file).digest("hex") === upload.sha256) continue;
      if (file) this.write(() => this.giveUp(project, key, undefined, now));
      unwritten.add(key);
    }
    return unwritten;
  }

  // Marks the files of deleted entries for the sweep to delete an hour later.
  private unreference(project: string, rows: { files: string | null }[], now: number): void {
    this.unreferenceFiles(
      project,
      rows.flatMap((r) => (r.files ? Object.values(JSON.parse(r.files) as Files) : [])),
      now,
    );
  }

  private unreferenceFiles(project: string, files: Pointer[], now: number): void {
    for (const f of files) this.exec("INSERT OR IGNORE INTO file_unreferenced (project, key, bytes, due) VALUES (?, ?, ?, ?)", project, f.key, f.bytes, now + UNREFERENCED_MS);
  }

  // Gives up an upload no write took, of `collection` when it names one, for the sweep to delete
  // once no write through its URL can still land; whether there was one.
  private giveUp(project: string, key: string, collection: string | undefined, now: number): boolean {
    const gone = this.get<{ bytes: number; created: number }>(
      "DELETE FROM file_uploads WHERE project = ? AND key = ? AND collection = coalesce(?, collection) RETURNING bytes, created",
      project,
      key,
      collection ?? null,
    );
    if (gone) this.exec("INSERT OR IGNORE INTO file_unreferenced (project, key, bytes, due) VALUES (?, ?, ?, ?)", project, key, gone.bytes, Math.max(now, gone.created + GIVEN_UP_MS));
    return gone !== undefined;
  }

  // The bytes of the project's files the data service counts: entries', uploads' and those due
  // for the sweep.
  private fileBytes(project: string): number {
    const row = this.get<{ n: number }>(
      `SELECT (SELECT coalesce(sum(bytes), 0) FROM file_uploads WHERE project = ?1)
            + (SELECT coalesce(sum(bytes), 0) FROM file_unreferenced WHERE project = ?1)
            + (SELECT coalesce(sum(json_extract(f.value, '$.bytes')), 0) FROM entries, json_each(entries.files) AS f WHERE project = ?1 AND files IS NOT NULL)
            + (SELECT coalesce(sum(json_extract(f.value, '$.bytes')), 0) FROM scoped_entries, json_each(scoped_entries.files) AS f WHERE project = ?1 AND files IS NOT NULL) AS n`,
      project,
    );
    return row?.n ?? 0;
  }

  // When the sweep may delete the key's object, `Infinity` for an entry's file it doesn't, or
  // undefined when the data service doesn't count the key, so `file.get` may not sign it. The
  // sweep deletes by an upload's or unreferenced row alone, whether or not an entry holds the key.
  private sweptAt(project: string, key: string): number | undefined {
    const row = this.get<{ due: number | null; kept: number | null; referenced: number }>(
      `SELECT (SELECT due FROM file_unreferenced WHERE project = ?1 AND key = ?2) AS due,
              (SELECT created + ?3 FROM file_uploads WHERE project = ?1 AND key = ?2) AS kept,
              EXISTS (SELECT 1 FROM entries, json_each(entries.files) AS f WHERE project = ?1 AND files IS NOT NULL AND json_extract(f.value, '$.key') = ?2)
              OR EXISTS (SELECT 1 FROM scoped_entries, json_each(scoped_entries.files) AS f WHERE project = ?1 AND files IS NOT NULL AND json_extract(f.value, '$.key') = ?2) AS referenced`,
      project,
      key,
      UPLOAD_KEPT_MS,
    );
    const at = Math.min(row?.due ?? Infinity, row?.kept ?? Infinity);
    return at < Infinity || row?.referenced ? at : undefined;
  }

  // Names an object for a room's file and signs the URL the room writes it to, recording the
  // upload for the entry write that takes it.
  private filePut(project: string, p: Project, caller: DataCaller, op: DataOp, now: number): unknown {
    const field = op.field;
    if (typeof field !== "string" || !FILE_FIELD.test(field)) fail("E_INVALID", "field must be a file field's name: a letter, then up to 31 letters, digits and _");
    const size = op.bytes;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > MAX_FILE) {
      fail("E_INVALID", `bytes must be the file's size, a whole number up to ${MAX_FILE}: a file is at most 32 MiB`);
    }
    const sha256 = op.sha256;
    if (typeof sha256 !== "string" || !SHA256.test(sha256)) fail("E_INVALID", "sha256 must be the file's SHA-256 in lowercase hex");
    const { name, c } = this.collection(p, op);
    const place = placeOf(name, c, caller, op, false);
    const spec = Object.hasOwn(c.files, field) ? c.files[field] : undefined;
    if (!spec) fail("E_INVALID", `collection ${name} has no file field ${field}`);
    if (size > spec.maxBytes) fail("E_INVALID", `file field ${field} of collection ${name} takes files of at most ${spec.maxBytes} bytes`);
    if (caller.kind !== "room") fail("E_FORBIDDEN", "only room code puts files");
    if (size > 0 && this.fileBytes(project) + size > MAX_PROJECT_FILES) fail("E_QUOTA", "a project's files in a region are at most 20 GB");
    const key = newKey(p.id, now);
    this.exec(
      "INSERT INTO file_uploads (project, key, collection, field, part, bytes, sha256, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      project,
      key,
      name,
      field,
      place.part,
      size,
      sha256,
      now,
    );
    const headers = { "content-length": String(size), "content-type": CONTENT_TYPE, "if-none-match": "*", "x-amz-checksum-sha256": Buffer.from(sha256, "hex").toString("base64") };
    return { key, url: this.signedUrl("PUT", key, URL_FOR_MS, Object.values(headers)), headers };
  }

  // Signs the URL a room reads a file of the project's from, with the file's size and SHA-256,
  // for a key the data service still counts.
  private fileGet(project: string, p: Project, caller: DataCaller, op: DataOp): unknown {
    const key = op.key;
    if (typeof key !== "string" || !keyOk(key)) fail("E_INVALID", "key must be a file's key, as an entry's files give it");
    const seconds = op.expiresIn ?? URL_FOR_MS / 1000;
    if (typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds * 1000 < URL_FOR_MS || seconds * 1000 > MAX_READ_URL_FOR_MS) {
      fail("E_INVALID", "expiresIn must be a URL's lifetime in seconds, from 60 to 600");
    }
    const { name, c } = this.collection(p, op);
    if (Object.keys(c.files).length === 0) fail("E_INVALID", `collection ${name} has no file fields`);
    if (caller.kind !== "room") fail("E_FORBIDDEN", "only room code reads files");
    if (!key.startsWith(`data/${p.id}/`)) fail("E_FORBIDDEN", "the key is another project's file");
    // A URL lasts only until the sweep may delete its object, in whole seconds.
    const sweptAt = this.sweptAt(project, key);
    const file = sweptAt !== undefined && sweptAt - this.now() >= 1000 ? this.readObject(key) : undefined;
    const sha256 = file && createHash("sha256").update(file).digest("hex");
    const now = this.now();
    const expiresIn = sweptAt === undefined ? 0 : Math.min(seconds, Math.floor((sweptAt - now) / 1000)) * 1000;
    if (!file || expiresIn <= 0) fail("E_NOT_FOUND", "the file was replaced or deleted over an hour ago, or never written");
    return { key, url: this.signedUrl("GET", key, expiresIn, [], now), bytes: file.length, sha256, expiresAt: now + expiresIn };
  }

  // Signs a minute's read of a file an entry names now in a public field, for the router, which
  // the sites Worker asks when Cloudflare's cache doesn't hold the file.
  private filePublic(project: string, p: Project, caller: DataCaller, op: DataOp): unknown {
    const key = op.key;
    if (typeof key !== "string" || !keyOk(key)) fail("E_INVALID", "key must be a file's key, as an entry's files give it");
    if (!tokenless(caller)) fail("E_FORBIDDEN", "only the router reads public files");
    if (!key.startsWith(`data/${p.id}/`)) fail("E_FORBIDDEN", "the key is another project's file");
    const file = this.publicPointer(project, p, key);
    if (!file) fail("E_NOT_FOUND", "no entry has a public file of that name");
    return { url: this.signedUrl("GET", key, URL_FOR_MS, []), bytes: file.bytes, sha256: file.sha256 };
  }

  // Gives up an upload no write has taken, its object due for the sweep 5 minutes after file.put.
  private fileAbort(project: string, p: Project, caller: DataCaller, op: DataOp, now: number): unknown {
    const key = op.key;
    if (typeof key !== "string" || !keyOk(key)) fail("E_INVALID", "key must be the key file.put named");
    const { name, c } = this.collection(p, op);
    if (Object.keys(c.files).length === 0) fail("E_INVALID", `collection ${name} has no file fields`);
    if (caller.kind !== "room") fail("E_FORBIDDEN", "only room code aborts uploads");
    if (!key.startsWith(`data/${p.id}/`)) fail("E_FORBIDDEN", "the key is another project's file");
    return this.write(() => ({ aborted: this.giveUp(project, key, name, now) }));
  }

  private list(project: string, name: string, c: ResolvedCollection, place: Place, args: EntryArgs): unknown {
    const order = args.order ?? "-created";
    const field = order.replace("-", "");
    const desc = order.startsWith("-");
    const where = ["project = ?", "collection = ?", `${place.column} = ?`];
    const params: SQLInputValue[] = [project, name, place.part];
    if (args.owner !== undefined) {
      where.push("owner = ?");
      params.push(args.owner);
    }
    for (const [k, v] of Object.entries(args.where ?? {})) {
      const path = `$."${k}"`;
      if (typeof v === "boolean") {
        where.push("json_type(meta, ?) = ?");
        params.push(path, v ? "true" : "false");
      } else {
        where.push(`json_type(meta, ?) IN (${typeof v === "string" ? "'text'" : "'integer', 'real'"}) AND json_extract(meta, ?) = ?`);
        params.push(path, path, v);
      }
    }
    if (args.after) {
      const at = decodeCursor(args.after) as { o?: unknown; v?: unknown; i?: unknown };
      const nullable = field === "score" && at.v === null;
      if (at.o !== order || typeof at.i !== "string" || (!nullable && typeof at.v !== "number")) fail("E_INVALID", "after isn't a cursor of this list's order");
      const cmp = desc ? "<" : ">";
      if (field !== "score") {
        where.push(`(${field} ${cmp} ? OR (${field} = ? AND id > ?))`);
        params.push(at.v as number, at.v as number, at.i);
      } else if (at.v === null) {
        where.push("(score IS NULL AND id > ?)");
        params.push(at.i);
      } else {
        where.push(`(score IS NULL OR score ${cmp} ? OR (score = ? AND id > ?))`);
        params.push(at.v as number, at.v as number, at.i);
      }
    }
    const limit = args.limit ?? DEFAULT_LIMIT;
    const nulls = field === "score" ? "score IS NULL, " : "";
    const rows = this.all<EntryRow>(
      `SELECT * FROM ${place.table} WHERE ${where.join(" AND ")} ORDER BY ${nulls}${field} ${desc ? "DESC" : "ASC"}, id ASC LIMIT ?`,
      ...params,
      limit + 1,
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const next = rows.length > limit && last ? encodeCursor({ o: order, v: last[field as "score" | "created" | "updated"], i: last.id }) : null;
    return { entries: page.map((r) => entryOf(r, false, c, this.publicFiles())), next };
  }

  private board(project: string, p: Project, caller: DataCaller, op: DataOp, now: number): unknown {
    const player = op.op === "board.top" ? undefined : playerArg(op, "player");
    let score = 0;
    let meta: Meta | undefined;
    let limit = DEFAULT_LIMIT;
    let count = 2;
    if (op.op === "board.submit") {
      if (typeof op.score !== "number" || !Number.isFinite(op.score)) fail("E_INVALID", "score must be a finite number");
      score = op.score;
      meta = metaArg(op);
    }
    if (op.op === "board.top") limit = limitArg(op);
    if (op.op === "board.around" && op.count !== undefined) {
      if (typeof op.count !== "number" || !Number.isInteger(op.count) || op.count < 0 || op.count > MAX_AROUND) fail("E_INVALID", `count must be an integer from 0 to ${MAX_AROUND}`);
      count = op.count;
    }
    if (op.op === "board.top" && op.after !== undefined && typeof op.after !== "string") fail("E_INVALID", "after must be a cursor from next");
    if (op.op !== "board.submit" && op.period !== undefined && typeof op.period !== "string") fail("E_INVALID", "period must be all, day, week, month or a period's full name");
    const { name, c } = this.collection(p, op);
    const board = c.leaderboard;
    if (!board) fail("E_UNKNOWN", `${name} has no leaderboard settings`);
    const period = op.op === "board.submit" ? "" : resolvePeriod((op.period as string | undefined) ?? "all", board.periods, now);
    if (caller.kind === "client") {
      if (op.op === "board.submit" && (c.clientWrite !== "own" || caller.player === undefined || caller.player !== player)) fail("E_FORBIDDEN", `a client submits only its own score to ${name}, with clientWrite "own"`);
      if (op.op !== "board.submit" && c.clientRead !== true) fail("E_FORBIDDEN", `clients can't read ${name}; set clientRead to let them`);
    }
    const better = board.order === "desc" ? ">" : "<";
    const worse = board.order === "desc" ? "<" : ">";
    const dir = board.order === "desc" ? "DESC" : "ASC";
    if (op.op === "board.submit") {
      return this.write(() => {
        const names = board.periods.map((kind) => periodName(kind, now));
        const have = this.get<{ n: number }>(
          `SELECT count(*) AS n FROM entries WHERE project = ? AND collection = ? AND id = ? AND period IN (${names.map(() => "?").join(", ")})`,
          project,
          name,
          player!,
          ...names,
        )!.n;
        const total = this.get<{ n: number }>("SELECT count(*) AS n FROM entries WHERE project = ? AND collection = ?", project, name)!.n;
        if (total + names.length - have > MAX_COLLECTION_ENTRIES) fail("E_QUOTA", `${name} has ${MAX_COLLECTION_ENTRIES} entries, the most a collection has`);
        const periods: { period: string; score: number }[] = [];
        for (const kind of board.periods) {
          const pn = periodName(kind, now);
          const row = this.get<EntryRow>("SELECT * FROM entries WHERE project = ? AND collection = ? AND period = ? AND id = ?", project, name, pn, player!);
          let kept = score;
          if (row) {
            const old = row.score!;
            if (board.keep === "sum") kept = old + score;
            const changes = board.keep !== "best" || (board.order === "desc" ? score > old : score < old);
            if (!changes) kept = old;
            else {
              this.exec(
                "UPDATE entries SET score = ?, meta = ?, version = version + 1, updated = ? WHERE project = ? AND collection = ? AND period = ? AND id = ?",
                kept,
                meta === undefined ? row.meta : JSON.stringify(meta),
                now,
                project,
                name,
                pn,
                player!,
              );
            }
          } else {
            this.exec(
              "INSERT INTO entries (project, collection, period, id, value, bytes, meta, score, owner, version, created, updated) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?, 1, ?, ?)",
              project,
              name,
              pn,
              player!,
              JSON.stringify(meta ?? {}),
              score,
              player!,
              now,
              now,
            );
          }
          periods.push({ period: pn, score: kept });
        }
        return { periods };
      });
    }
    const base = "project = ? AND collection = ? AND period = ?";
    const keys: SQLInputValue[] = [project, name, period];
    const ahead = `(score ${better} ? OR (score = ? AND (updated < ? OR (updated = ? AND id < ?))))`;
    const behind = `(score ${worse} ? OR (score = ? AND (updated > ? OR (updated = ? AND id > ?))))`;
    const at = (r: EntryRow): SQLInputValue[] => [r.score, r.score, r.updated, r.updated, r.id];
    const rankOf = (r: EntryRow) => this.get<{ n: number }>(`SELECT count(*) AS n FROM entries WHERE ${base} AND ${ahead}`, ...keys, ...at(r))!.n + 1;
    const ranked = (r: EntryRow, rank: number) => ({ rank, player: r.id, score: r.score!, meta: JSON.parse(r.meta) as Meta, updated: r.updated });
    const order = `score ${dir}, updated ASC, id ASC`;
    if (op.op === "board.top") {
      let rows: EntryRow[];
      if (typeof op.after === "string") {
        const cur = decodeCursor(op.after) as { p?: unknown; s?: unknown; u?: unknown; i?: unknown };
        if (cur.p !== period || typeof cur.s !== "number" || typeof cur.u !== "number" || typeof cur.i !== "string") fail("E_INVALID", "after isn't a cursor of this period's top");
        const from = { score: cur.s, updated: cur.u, id: cur.i } as EntryRow;
        rows = this.all<EntryRow>(`SELECT * FROM entries WHERE ${base} AND ${behind} ORDER BY ${order} LIMIT ?`, ...keys, ...at(from), limit + 1);
      } else {
        rows = this.all<EntryRow>(`SELECT * FROM entries WHERE ${base} ORDER BY ${order} LIMIT ?`, ...keys, limit + 1);
      }
      const page = rows.slice(0, limit);
      const first = page[0] ? rankOf(page[0]) : 0;
      const last = page.at(-1);
      const next = rows.length > limit && last ? encodeCursor({ p: period, s: last.score, u: last.updated, i: last.id }) : null;
      return { entries: page.map((r, i) => ranked(r, first + i)), next };
    }
    const own = this.get<EntryRow>(`SELECT * FROM entries WHERE ${base} AND id = ?`, ...keys, player!);
    if (!own) return null;
    const rank = rankOf(own);
    const reverse = `score ${dir === "DESC" ? "ASC" : "DESC"}, updated DESC, id DESC`;
    const above = this.all<EntryRow>(`SELECT * FROM entries WHERE ${base} AND ${ahead} ORDER BY ${reverse} LIMIT ?`, ...keys, ...at(own), count).reverse();
    const below = this.all<EntryRow>(`SELECT * FROM entries WHERE ${base} AND ${behind} ORDER BY ${order} LIMIT ?`, ...keys, ...at(own), count);
    return {
      rank,
      entries: [...above.map((r, i) => ranked(r, rank - above.length + i)), ranked(own, rank), ...below.map((r, i) => ranked(r, rank + 1 + i))],
    };
  }

  /**
   * Deletes leaderboard periods older than the three kept before the current one, and guests'
   * player data and player-scoped entries when neither has been written for 90 days.
   */
  private sweep(now: number): void {
    this.exec("DELETE FROM once_keys WHERE at <= ?", now - DAY);
    for (const [project, p] of this.projects) {
      for (const [name, c] of Object.entries(p.data.collections)) {
        if (!c.leaderboard) continue;
        const kept = c.leaderboard.periods.flatMap((kind) => keptPeriods(kind, now));
        this.exec(`DELETE FROM entries WHERE project = ? AND collection = ? AND period != '' AND period NOT IN (${kept.map(() => "?").join(", ")})`, project, name, ...kept);
      }
    }
    const idle = `SELECT project, player FROM (
         SELECT project, player, updated FROM player_data WHERE player LIKE 'guest:%'
         UNION ALL
         SELECT project, substr(part, 8), updated FROM scoped_entries WHERE part LIKE 'player:guest:%'
       ) GROUP BY project, player HAVING max(updated) <= ?`;
    this.write(() => {
      const gone = this.all<{ project: string; files: string | null }>(
        `DELETE FROM scoped_entries WHERE part LIKE 'player:guest:%' AND (project, substr(part, 8)) IN (${idle}) RETURNING project, files`,
        now - GUEST_RETENTION,
      );
      for (const g of gone) this.unreference(g.project, [g], now);
      this.exec(`DELETE FROM player_data WHERE player LIKE 'guest:%' AND (project, player) IN (${idle})`, now - GUEST_RETENTION);
    });
  }

  /**
   * Deletes the objects due for the sweep, which the data service does each minute: those no
   * entry points to for an hour, uploads given up, and uploads no write took, which can't be
   * taken now.
   */
  private sweepFiles(now: number): void {
    const any = this.get("SELECT 1 FROM file_unreferenced WHERE due <= ?1 UNION ALL SELECT 1 FROM file_uploads WHERE created <= ?2 LIMIT 1", now, now - UPLOAD_KEPT_MS);
    if (!any) return;
    const due = this.write(() => [
      ...this.all<{ key: string }>("DELETE FROM file_unreferenced WHERE due <= ? RETURNING key", now),
      ...this.all<{ key: string }>("DELETE FROM file_uploads WHERE created <= ? RETURNING key", now - UPLOAD_KEPT_MS),
    ]);
    for (const { key } of due) this.deleteObject(key);
  }
}

/** Where an entry operation's entries are: a global collection's in `entries`, or one partition of a scoped collection's. */
interface Place {
  table: "entries" | "scoped_entries";
  column: "period" | "part";
  /** "" for a global collection; `player:{player}` or `room:{incarnation}:{room}` for a scoped one. */
  part: string;
  /** The player who owns a player-scoped partition's entries. */
  player?: string;
  fence?: Fence;
}

interface Fence {
  room: string;
  incarnation: number;
  generation: number;
}

/**
 * The partition a collection's scope puts an operation in: a player-scoped collection's `player`
 * argument, a client's own player by default, or a room-scoped one's room, the caller's own or,
 * for the server API's reads, the `room` and `incarnation` arguments.
 */
function placeOf(name: string, c: ResolvedCollection, caller: DataCaller, op: DataOp, write: boolean): Place {
  if (c.scope !== "player" && op.player !== undefined) fail("E_INVALID", `${name} isn't player-scoped, so it takes no player: only player-scoped collections take .of`);
  if (c.scope !== "global" && op.owner !== undefined) fail("E_INVALID", `${name} is ${c.scope}-scoped, so its entries take no owner`);
  if (c.scope === "global") return { table: "entries", column: "period", part: "" };
  if (c.scope === "player") {
    const named = op.player === undefined ? undefined : playerArg(op, "player");
    let player: string;
    if (caller.kind === "client") {
      player = named ?? caller.player!;
      if (player !== caller.player) {
        if (write) fail("E_FORBIDDEN", `a client writes only its own player's entries of ${name}`);
        if (c.clientRead !== true) fail("E_FORBIDDEN", `a client reads only its own player's entries of ${name}; set clientRead to true to let it read others'`);
      }
    } else {
      if (named === undefined) fail("E_INVALID", `player is needed: ${name} is player-scoped`);
      player = named;
    }
    return { table: "scoped_entries", column: "part", part: `player:${player}`, player };
  }
  if (caller.kind === "room") {
    if (caller.incarnation === undefined || (write && caller.generation === undefined)) fail("E_UNAVAILABLE", "the room's host sent no incarnation");
    const fence = write ? { room: caller.room, incarnation: caller.incarnation, generation: caller.generation! } : undefined;
    return { table: "scoped_entries", column: "part", part: `room:${caller.incarnation}:${caller.room}`, fence };
  }
  if (caller.kind === "server") {
    if (write) fail("E_FORBIDDEN", `only the room itself writes room-scoped ${name}`);
    if (typeof op.room !== "string" || !ROOM_ID.test(op.room)) fail("E_INVALID", `room is needed, a room ID: ${name} is room-scoped`);
    const n = op.incarnation;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) fail("E_INVALID", "incarnation must be a whole number from 0");
    return { table: "scoped_entries", column: "part", part: `room:${n}:${op.room}` };
  }
  return fail("E_FORBIDDEN", `clients can't read or write room-scoped ${name}`);
}

interface EntryArgs {
  id?: string;
  value?: Value;
  meta?: Meta;
  score?: number | null;
  owner?: string | null;
  version?: number;
  // `entry.put`'s files: each field's key.
  files?: Record<string, string>;
  where?: Record<string, string | number | boolean>;
  order?: string;
  limit?: number;
  after?: string | null;
}

function entryArgs(op: DataOp): EntryArgs {
  const a: EntryArgs = {};
  if (op.op !== "entry.list") {
    // A leaderboard entry's ID is a player, so delete takes either until the collection is known.
    if (op.op === "entry.delete") a.id = entryOrPlayerArg(op, "id");
    else if (op.op !== "entry.put" || op.id !== undefined) a.id = keyArg(op, "id");
  }
  if (op.op === "entry.put") {
    a.value = valueArg(op);
    a.meta = metaArg(op);
    if (op.score !== undefined && (typeof op.score !== "number" || !Number.isFinite(op.score))) fail("E_INVALID", "score must be a finite number or null");
    a.score = op.score as number | null | undefined;
    a.owner = op.owner === undefined ? null : playerArg(op, "owner");
  }
  if (op.op === "entry.put" || op.op === "entry.delete") a.version = versionArg(op);
  if (op.op === "entry.put" && op.files !== undefined) a.files = filesArg(op);
  if (op.op === "entry.list") {
    if (op.where !== undefined) {
      if (!isObject(op.where)) fail("E_INVALID", "where must be an object of meta keys and values");
      for (const [k, v] of Object.entries(op.where)) {
        if (!DATA_KEY.test(k)) fail("E_INVALID", `where has ${JSON.stringify(k)}, which isn't a meta key`);
        if (!isScalar(v)) fail("E_INVALID", `where.${k} must be a string, a finite number or a boolean`);
      }
      a.where = op.where as Record<string, string | number | boolean>;
    }
    if (op.owner !== undefined) a.owner = playerArg(op, "owner");
    if (op.order !== undefined && !ORDERS.includes(op.order as string)) fail("E_INVALID", `order must be one of ${ORDERS.join(", ")}`);
    a.order = op.order as string | undefined;
    a.limit = limitArg(op);
    if (op.after !== undefined && typeof op.after !== "string") fail("E_INVALID", "after must be a cursor from next");
    a.after = op.after as string | null | undefined;
  }
  return a;
}

// `entry.put`'s `files`: each field's pointer, of which only `key` is read, since the size and
// hash come from the upload or the entry.
function filesArg(op: DataOp): Record<string, string> {
  const files = op.files;
  if (!isObject(files) || Object.keys(files).length > MAX_FILE_FIELDS) fail("E_INVALID", `files must be an object of at most ${MAX_FILE_FIELDS} file fields, each a file's {key}`);
  const named: Record<string, string> = {};
  for (const [field, pointer] of Object.entries(files)) {
    if (!FILE_FIELD.test(field)) fail("E_INVALID", `files has ${JSON.stringify(field)}; a file field's name is a letter, then up to 31 letters, digits and _`);
    const key = isObject(pointer) ? pointer.key : undefined;
    if (typeof key !== "string" || !keyOk(key)) fail("E_INVALID", `files.${field} must be a file of the entry or a new upload: an object with its key`);
    named[field] = key;
  }
  return named;
}

// Whether `key` is an object key of any project: `data/`, a project ID, `/` and a ULID.
function keyOk(key: string): boolean {
  const [data, id, ulid, ...rest] = key.split("/");
  return data === "data" && id !== undefined && PROJECT_ID.test(id) && ulid !== undefined && ULID.test(ulid) && rest.length === 0;
}

// A new object's key, `data/{project ID}/{ULID}`, unique to the write that names it.
function newKey(projectId: string, now: number): string {
  let value = (BigInt(now) & ((1n << 48n) - 1n)) << 80n;
  value |= BigInt(`0x${randomBytes(10).toString("hex")}`);
  let ulid = "";
  for (let i = 25; i >= 0; i--) ulid += ULID_CHARS[Number((value >> BigInt(5 * i)) & 31n)];
  return `data/${projectId}/${ulid}`;
}

// A project ID made from its name, the same each time, for projects configured without one.
function projectId(project: string): string {
  const h = createHash("sha256").update(project).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const FILE_FIELDS: Record<string, [string, boolean, "string" | "number"][]> = {
  "file.put": [
    ["collection", true, "string"],
    ["field", true, "string"],
    ["player", false, "string"],
    ["bytes", true, "number"],
    ["sha256", true, "string"],
  ],
  "file.get": [
    ["collection", true, "string"],
    ["key", true, "string"],
    ["expiresIn", false, "number"],
  ],
  "file.abort": [
    ["collection", true, "string"],
    ["key", true, "string"],
  ],
};

/**
 * A room's file op as the host daemon builds it for the data service: the operation and only the
 * fields it takes, each of its type, or the refusal. The caller and project are added after.
 */
export function fileOperation(op: unknown): { ok: true; result: DataOp } | { ok: false; error: { code: DataErrorCode; message: string } } {
  const invalid = (message: string) => ({ ok: false as const, error: { code: "E_INVALID" as const, message } });
  if (!isObject(op)) return invalid("the operation must be a JSON object");
  const name = op.op as string;
  const fields = FILE_FIELDS[name];
  if (!fields) return invalid(`op ${JSON.stringify(op.op)} isn't an operation; files take file.put, file.get and file.abort`);
  const built: Record<string, unknown> = { op: name };
  for (const [field, value] of Object.entries(op)) {
    if (field === "op") continue;
    const spec = fields.find(([f]) => f === field);
    if (!spec) return invalid(`${name} has no ${field}`);
    const typed = spec[2] === "number" ? typeof value === "number" && Number.isSafeInteger(value) && value >= 0 : typeof value === "string";
    if (!typed) return invalid(`${field} must be ${spec[2] === "number" ? "a whole number" : "a string"}`);
    built[field] = value;
  }
  const expiresIn = built.expiresIn as number | undefined;
  if (expiresIn !== undefined && (expiresIn * 1000 < URL_FOR_MS || expiresIn * 1000 > MAX_READ_URL_FOR_MS)) return invalid("expiresIn must be a URL's lifetime in seconds, from 60 to 600");
  const missing = fields.find(([f, required]) => required && !(f in built));
  if (missing) return invalid(`${name} needs ${missing[0]}`);
  return { ok: true, result: built as DataOp };
}

/** The operation with its null arguments left out, as null means absent; `value` is kept unless `bytes` is given, as null is a JSON value. */
/** JSON with object keys sorted, so the same write gives the same text whatever its key order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (isObject(v)) {
    const keys = Object.keys(v).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

function withoutNulls(op: DataOp): DataOp {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(op)) if (v !== null || (k === "value" && op.bytes == null)) out[k] = v;
  return out as DataOp;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isScalar(v: unknown): boolean {
  return typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));
}

function playerArg(op: DataOp, name: string): string {
  const v = entryOrPlayerArg(op, name);
  if (isBot(v)) fail("E_INVALID", `${name} is ${v}, a bot, and bots have no player data or entries`);
  return v;
}

function entryOrPlayerArg(op: DataOp, name: string): string {
  const v = op[name];
  if (typeof v !== "string" || v === "" || Buffer.byteLength(v) > 128) fail("E_INVALID", `${name} must be a player ID of 1 to 128 bytes`);
  return v;
}

function keyArg(op: DataOp, name: string): string {
  const v = op[name];
  if (typeof v !== "string" || !DATA_KEY.test(v)) fail("E_INVALID", `${name} must be 1 to 64 characters of A-Z, a-z, 0-9, _, ., : and -`);
  return v;
}

function valueArg(op: DataOp): Value {
  const hasValue = op.value !== undefined;
  const hasBytes = op.bytes !== undefined;
  if (hasValue === hasBytes) fail("E_INVALID", "give exactly one of value, for JSON, and bytes, for base64");
  let v: Value;
  if (hasBytes) {
    if (typeof op.bytes !== "string" || !BASE64.test(op.bytes)) fail("E_INVALID", "bytes must be standard base64 with padding");
    const bytes = new Uint8Array(Buffer.from(op.bytes, "base64"));
    v = { json: null, bytes, size: bytes.length };
  } else {
    const json = JSON.stringify(op.value);
    v = { json, bytes: null, size: Buffer.byteLength(json) };
  }
  if (v.size > MAX_DATA_VALUE) fail("E_INVALID", `the value is ${v.size} bytes; the limit is ${MAX_DATA_VALUE}`);
  return v;
}

function versionArg(op: DataOp): number | undefined {
  const v = op.version;
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) fail("E_INVALID", "version must be an integer from 0");
  return v;
}

function metaArg(op: DataOp): Meta | undefined {
  const m = op.meta;
  if (m === undefined) return undefined;
  if (!isObject(m)) fail("E_INVALID", "meta must be a flat object of strings, numbers and booleans");
  for (const [k, v] of Object.entries(m)) {
    if (!DATA_KEY.test(k)) fail("E_INVALID", `meta has ${JSON.stringify(k)}; a meta key is 1 to 64 characters of A-Z, a-z, 0-9, _, ., : and -`);
    if (!isScalar(v)) fail("E_INVALID", `meta.${k} must be a string, a finite number or a boolean`);
  }
  const size = Buffer.byteLength(JSON.stringify(m));
  if (size > MAX_ENTRY_META) fail("E_INVALID", `meta is ${size} bytes; the limit is ${MAX_ENTRY_META}`);
  return m as Meta;
}

function limitArg(op: DataOp): number {
  const v = op.limit;
  if (v === undefined) return DEFAULT_LIMIT;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > MAX_PAGE) fail("E_INVALID", `limit must be an integer from 1 to ${MAX_PAGE}`);
  return v;
}

function startsWith(bytes: Uint8Array, magic: number[]): boolean {
  return magic.every((b, i) => bytes[i] === b);
}

function asciiAt(bytes: Uint8Array, at: number, magic: string): boolean {
  return [...magic].every((ch, i) => bytes[at + i] === ch.charCodeAt(0));
}

function checkVersion(want: number | undefined, have: number | undefined, what: string): void {
  if (want === undefined) return;
  if (want === 0 ? have === undefined : have === want) return;
  fail("E_VERSION", `${what} ${have === undefined ? "doesn't exist" : `has version ${have}`}, not ${want === 0 ? "none" : want}`);
}

function valueOf(r: { value: string | null; bytes: Uint8Array | null }): { value: unknown } | { bytes: string } {
  return r.bytes ? { bytes: Buffer.from(r.bytes).toString("base64") } : { value: JSON.parse(r.value!) };
}

// An entry as replies give it, with `publicUrl` on each file in a public field of `c`.
function entryOf(r: EntryRow, withValue: boolean, c: ResolvedCollection, publicFiles: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: r.id,
    meta: JSON.parse(r.meta),
    score: r.score,
    owner: r.owner,
    version: r.version,
    created: r.created,
    updated: r.updated,
  };
  if (r.files) {
    const files = JSON.parse(r.files) as Files;
    out.files = Object.fromEntries(
      Object.entries(files).map(([f, file]) => [f, Object.hasOwn(c.files, f) && c.files[f]!.public ? { ...file, publicUrl: publicFiles + file.key.slice(file.key.lastIndexOf("/") + 1) } : file]),
    );
  }
  return withValue ? { ...out, ...valueOf(r) } : out;
}

function encodeCursor(v: unknown): string {
  return Buffer.from(JSON.stringify(v)).toString("base64url");
}

function decodeCursor(s: string): unknown {
  try {
    const v = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
    if (isObject(v)) return v;
  } catch {
    // Reported below.
  }
  return fail("E_INVALID", "after isn't a cursor from next");
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

function isoWeek(at: number): { year: number; week: number } {
  const d = new Date(at);
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  // The ISO week is the one holding the Thursday of this date's Monday-to-Sunday week.
  t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7) + 3);
  const year = t.getUTCFullYear();
  const jan4 = Date.UTC(year, 0, 4);
  const week = 1 + Math.round(((t.getTime() - jan4) / DAY - 3 + ((new Date(jan4).getUTCDay() + 6) % 7)) / 7);
  return { year, week };
}

/** A period's full name at a time, such as "week:2026-W45". */
export function periodName(kind: BoardPeriod, at: number): string {
  const d = new Date(at);
  switch (kind) {
    case "all":
      return "all";
    case "day":
      return `day:${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    case "week": {
      const { year, week } = isoWeek(at);
      return `week:${year}-W${pad(week)}`;
    }
    case "month":
      return `month:${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
  }
}

/** The current period of a kind and the three before it, newest first. */
function keptPeriods(kind: BoardPeriod, now: number): string[] {
  if (kind === "all") return ["all"];
  const out: string[] = [];
  for (let back = 0; back <= KEPT_PERIODS; back++) {
    if (kind === "month") {
      const d = new Date(now);
      out.push(periodName("month", Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1)));
    } else out.push(periodName(kind, now - back * (kind === "day" ? DAY : 7 * DAY)));
  }
  return out;
}

function resolvePeriod(arg: string, declared: BoardPeriod[], now: number): string {
  const kind = arg.split(":")[0] as BoardPeriod;
  if (!declared.includes(kind)) fail("E_INVALID", `period ${JSON.stringify(arg)} isn't one of the board's periods, ${declared.join(", ")}`);
  if (!arg.includes(":")) return periodName(kind, now);
  if (kind === "all" || !keptPeriods(kind, now).includes(arg)) fail("E_INVALID", `period ${JSON.stringify(arg)} isn't the current ${kind} or one of the three before it`);
  return arg;
}
