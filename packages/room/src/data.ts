import { randomBytes } from "node:crypto";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import {
  isBot,
  type BoardPeriod,
  DATA_KEY,
  type DataErrorCode,
  type DataOp,
  type DataReply,
  type DataSettings,
  MAX_COLLECTION_ENTRIES,
  MAX_DATA_REQUEST,
  MAX_DATA_VALUE,
  MAX_ENTRY_META,
  MAX_PAGE,
  MAX_PLAYER_BYTES,
  MAX_PLAYER_KEYS,
  type ResolvedCollection,
  type ResolvedData,
  resolveData,
} from "@irtio/protocol";

/**
 * Who sends an operation, which decides what it may do. A client without a player has no token,
 * which the router allows only for leaderboard reads, with `players.readLeaderboardsWithoutToken`.
 */
export type DataCaller = { kind: "room"; room: string } | { kind: "client"; player: string } | { kind: "client"; player?: undefined } | { kind: "server" };

/** What a client with no token may do. */
const TOKENLESS_OPS = ["board.top", "board.around"];

/** Whether an operation is one the router forwards with no token, when the project allows it. */
export function readsWithoutToken(op: unknown): boolean {
  return typeof op === "object" && op !== null && TOKENLESS_OPS.includes((op as { op?: unknown }).op as string);
}

function tokenless(caller: DataCaller): boolean {
  return caller.kind === "client" && caller.player === undefined;
}

export interface LocalDataOptions {
  /** An SQLite file, created if missing; default ":memory:". */
  path?: string;
  /** Wall-clock milliseconds since the epoch, which sets entries' times and leaderboard periods. */
  now?: () => number;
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
const WRITES = ["player.set", "player.increment", "player.delete", "player.purge", "entry.put", "entry.delete", "board.submit"];
const ONCE_KEY = /^[A-Za-z0-9_.:-]{1,64}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

interface Project {
  data: ResolvedData;
  refused: boolean;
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
}

type Meta = Record<string, string | number | boolean>;

/**
 * The data service's operations on SQLite, for `irt dev`, self-hosted room hosts and
 * `@irtio/testing`. Runs the same conformance cases as the managed data service, without its rate
 * limits or metering.
 */
export class LocalData {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly projects = new Map<string, Project>();
  private readonly statements = new Map<string, StatementSync>();
  private sweepAt = 0;

  constructor(opts: LocalDataOptions = {}) {
    this.db = new DatabaseSync(opts.path ?? ":memory:");
    this.now = opts.now ?? Date.now;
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
    `);
  }

  /** Sets a project's `data` settings, as its live build declares them. `refused` answers every call with E_SPENDING. */
  configure(project: string, data: DataSettings | undefined, refused = false): void {
    this.projects.set(project, { data: resolveData(data), refused });
  }

  close(): void {
    this.db.close();
  }

  /** Runs one operation, as the data service's `POST /internal/query` does. */
  query(project: string, caller: DataCaller, op: unknown): DataReply {
    try {
      return { ok: true, result: this.run(project, caller, op) };
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      if (e instanceof Fail) return { ok: false, error: { code: e.code, message: e.message } };
      throw e;
    }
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

  private write<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    const out = fn();
    this.db.exec("COMMIT");
    return out;
  }

  private run(project: string, caller: DataCaller, raw: unknown): unknown {
    const p = this.projects.get(project) ?? { data: resolveData(undefined), refused: false };
    if (p.refused) fail("E_SPENDING", "the project is over its spending limit, or its account is out of credit");
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("E_INVALID", "an operation is a JSON object with op");
    const op = withoutNulls(raw as DataOp);
    if (Buffer.byteLength(JSON.stringify(op)) > MAX_DATA_REQUEST) fail("E_INVALID", `the operation is over ${MAX_DATA_REQUEST / 1024} KB`);
    if (tokenless(caller) && !TOKENLESS_OPS.includes(op.op)) fail("E_FORBIDDEN", "this operation needs a player token");
    const now = this.now();
    if (now >= this.sweepAt) {
      this.sweep(now);
      this.sweepAt = now + HOUR;
    }
    if (op.once !== undefined) return this.once(project, p, caller, op, now);
    return this.dispatch(project, p, caller, op, now);
  }

  /**
   * A write with a `once` key: answered with the reply of the write that used the key in the
   * last day, marked `replayed`, or run and its reply kept. Local writes run synchronously, so
   * nothing runs between a write and keeping its key.
   */
  private once(project: string, p: Project, caller: DataCaller, op: DataOp, now: number): unknown {
    const key = op.once;
    if (typeof key !== "string" || !ONCE_KEY.test(key)) fail("E_INVALID", "once must be 1 to 64 of A-Z, a-z, 0-9 and _ . : -");
    if (!WRITES.includes(op.op)) fail("E_INVALID", `${op.op} doesn't take once`);
    if (caller.kind === "client") fail("E_INVALID", "clients can't use once");
    const { once: _, ...written } = op;
    const hash = canonical(written);
    const kept = this.get<{ hash: string; result: string }>("SELECT hash, result FROM once_keys WHERE project = ? AND key = ? AND at > ?", project, key, now - DAY);
    if (kept) {
      if (kept.hash !== hash) fail("E_INVALID", `once key ${key} was used for a different write`);
      return { ...(JSON.parse(kept.result) as object), replayed: true };
    }
    const result = this.dispatch(project, p, caller, op, now);
    this.exec("INSERT OR REPLACE INTO once_keys (project, key, hash, result, at) VALUES (?, ?, ?, ?, ?)", project, key, hash, JSON.stringify(result), now);
    return result;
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
      default:
        return fail("E_INVALID", `op ${JSON.stringify(op.op)} isn't an operation; see the data service's operations`);
    }
  }

  private player(project: string, p: Project, caller: DataCaller, op: DataOp, now: number): unknown {
    if (tokenless(caller)) fail("E_FORBIDDEN", "this operation needs a player token");
    const player = playerArg(op, "player");
    if (op.op === "player.purge") {
      if (caller.kind !== "server") fail("E_FORBIDDEN", "only the server API may purge a player");
      return this.write(() => ({
        keys: this.exec("DELETE FROM player_data WHERE project = ? AND player = ?", project, player),
        entries: this.exec("DELETE FROM entries WHERE project = ? AND owner = ?", project, player),
      }));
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
    // Under clientRead "own" a client reads only the entries it owns.
    const only = client !== undefined && c.clientRead === "own" ? client : undefined;
    if (client !== undefined) {
      if ((op.op === "entry.get" || op.op === "entry.list") && c.clientRead !== true && c.clientRead !== "own") fail("E_FORBIDDEN", `clients can't read ${name}; set clientRead to let them`);
      if ((op.op === "entry.put" || op.op === "entry.delete") && c.clientWrite !== "own") fail("E_FORBIDDEN", `clients can't write ${name}; set clientWrite: "own" to let them`);
    }
    if (op.op === "entry.delete" && !DATA_KEY.test(args.id!)) fail("E_INVALID", "id must be 1 to 64 characters of A-Z, a-z, 0-9, _, ., : and -");
    if (op.op === "entry.list") {
      if (only !== undefined && args.owner !== undefined && args.owner !== only) fail("E_FORBIDDEN", `a client may only list its own entries of ${name}`);
      return this.list(project, name, only === undefined ? args : { ...args, owner: only });
    }
    const row =
      args.id === undefined
        ? undefined
        : this.get<EntryRow>("SELECT * FROM entries WHERE project = ? AND collection = ? AND period = '' AND id = ?", project, name, args.id);
    if (op.op === "entry.get") return row && (only === undefined || row.owner === only) ? entryOf(row, true) : null;
    if (client !== undefined && row && row.owner !== client) fail("E_FORBIDDEN", `entry ${row.id} of ${name} isn't owned by player ${client}`);
    checkVersion(args.version, row?.version, `entry ${args.id}`);
    if (op.op === "entry.delete") {
      if (row) this.exec("DELETE FROM entries WHERE project = ? AND collection = ? AND period = '' AND id = ?", project, name, row.id);
      return { deleted: row !== undefined };
    }
    const owner = client ?? args.owner ?? null;
    return this.write(() => {
      if (!row) {
        const total = this.get<{ n: number }>("SELECT count(*) AS n FROM entries WHERE project = ? AND collection = ?", project, name)!.n;
        if (total >= MAX_COLLECTION_ENTRIES) fail("E_QUOTA", `${name} has ${MAX_COLLECTION_ENTRIES} entries, the most a collection has`);
        if (client !== undefined) {
          const owned = this.get<{ n: number }>("SELECT count(*) AS n FROM entries WHERE project = ? AND collection = ? AND period = '' AND owner = ?", project, name, client)!.n;
          if (owned >= c.maxOwn) fail("E_QUOTA", `player ${client} owns ${c.maxOwn} entries of ${name}, its maxOwn`);
        }
      }
      const id = args.id ?? randomBytes(12).toString("base64url");
      const version = (row?.version ?? 0) + 1;
      this.exec(
        `INSERT INTO entries (project, collection, period, id, value, bytes, meta, score, owner, version, created, updated) VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (project, collection, period, id) DO UPDATE SET value = excluded.value, bytes = excluded.bytes, meta = excluded.meta,
           score = excluded.score, owner = excluded.owner, version = excluded.version, updated = excluded.updated`,
        project,
        name,
        id,
        args.value!.json,
        args.value!.bytes,
        JSON.stringify(args.meta ?? {}),
        args.score ?? null,
        owner,
        version,
        now,
        now,
      );
      return { id, version };
    });
  }

  private list(project: string, name: string, args: EntryArgs): unknown {
    const order = args.order ?? "-created";
    const field = order.replace("-", "");
    const desc = order.startsWith("-");
    const where = ["project = ?", "collection = ?", "period = ''"];
    const params: SQLInputValue[] = [project, name];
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
      `SELECT * FROM entries WHERE ${where.join(" AND ")} ORDER BY ${nulls}${field} ${desc ? "DESC" : "ASC"}, id ASC LIMIT ?`,
      ...params,
      limit + 1,
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const next = rows.length > limit && last ? encodeCursor({ o: order, v: last[field as "score" | "created" | "updated"], i: last.id }) : null;
    return { entries: page.map((r) => entryOf(r, false)), next };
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

  /** Deletes leaderboard periods older than the three kept before the current one, and guests' player data unwritten for 90 days. */
  private sweep(now: number): void {
    this.exec("DELETE FROM once_keys WHERE at <= ?", now - DAY);
    for (const [project, p] of this.projects) {
      for (const [name, c] of Object.entries(p.data.collections)) {
        if (!c.leaderboard) continue;
        const kept = c.leaderboard.periods.flatMap((kind) => keptPeriods(kind, now));
        this.exec(`DELETE FROM entries WHERE project = ? AND collection = ? AND period != '' AND period NOT IN (${kept.map(() => "?").join(", ")})`, project, name, ...kept);
      }
    }
    this.exec(
      `DELETE FROM player_data WHERE player LIKE 'guest:%' AND (project, player) IN (
         SELECT project, player FROM player_data WHERE player LIKE 'guest:%' GROUP BY project, player HAVING max(updated) <= ?)`,
      now - GUEST_RETENTION,
    );
  }
}

interface EntryArgs {
  id?: string;
  value?: Value;
  meta?: Meta;
  score?: number | null;
  owner?: string | null;
  version?: number;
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

function checkVersion(want: number | undefined, have: number | undefined, what: string): void {
  if (want === undefined) return;
  if (want === 0 ? have === undefined : have === want) return;
  fail("E_VERSION", `${what} ${have === undefined ? "doesn't exist" : `has version ${have}`}, not ${want === 0 ? "none" : want}`);
}

function valueOf(r: { value: string | null; bytes: Uint8Array | null }): { value: unknown } | { bytes: string } {
  return r.bytes ? { bytes: Buffer.from(r.bytes).toString("base64") } : { value: JSON.parse(r.value!) };
}

function entryOf(r: EntryRow, withValue: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: r.id,
    meta: JSON.parse(r.meta),
    score: r.score,
    owner: r.owner,
    version: r.version,
    created: r.created,
    updated: r.updated,
  };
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
