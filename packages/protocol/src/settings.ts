import { brand } from "./brand.js";
import type { ResolvedLobby } from "./lobby.js";
import type { KindRules } from "./rules.js";

/** A room size, which sets its connection limit, memory, CPU and price. */
export type RoomSize = "standard" | "large" | "extra-large";

/**
 * How long a room is kept after it hibernates: "none" deletes it when it empties, a number of
 * hours or days ("12h", "7d", at most 365 days), or "forever".
 */
export type Retention = "none" | "forever" | `${number}h` | `${number}d`;

/**
 * A project's settings as code declares them, in the API's shape and names. A setting left out
 * keeps its current value. `limits` and `webhookUrl` never come from code.
 */
export interface ProjectSettings {
  players?: {
    /** Clients may join with no token. Default true. */
    guests?: boolean;
    /** Clients may create rooms and use join codes. Default true. */
    createRooms?: boolean;
    /** Clients may list active public rooms. Default true. */
    listPublic?: boolean;
    /** Clients may join any public room with space, or a new one. Default false. */
    quickJoin?: boolean;
    /** Anyone may list public rooms without a token, even with guests off. Default false. */
    listPublicWithoutToken?: boolean;
    /** Anyone may read leaderboards with `clientRead: true` without a token, even with guests off. Default false. */
    readLeaderboardsWithoutToken?: boolean;
  };
  voice?: {
    /** Connections get a voice token. Default false. */
    enabled?: boolean;
    /** The project's cap on speakers per listener, 1 to 64. Default 8. */
    maxSpeakers?: number;
  };
  rooms?: {
    /** Default "standard". */
    size?: RoomSize;
    /** Default "7d". */
    retention?: Retention;
    /** How running rooms move to a new build. Default "hibernate". */
    buildUpdate?: "restart" | "hibernate";
    /**
     * Make the build before a newly live build live again when the new one crash-loops, once per
     * build. Default true.
     */
    rollbackOnCrashLoop?: boolean;
    /** How long a replay is kept after it ends: hours or days up to "30d". Default "7d". Clips are kept until deleted. */
    replayRetention?: `${number}h` | `${number}d`;
  };
  /** Player data and the project's collections and leaderboards. */
  data?: DataSettings;
}

/** A leaderboard period: all time, or the current UTC day, ISO week or month. */
export type BoardPeriod = "all" | "day" | "week" | "month";

export interface DataSettings {
  player?: {
    /** The player data keys a client may write for its own player. Default none. */
    clientWrite?: string[];
  };
  /** Collections by name: 1 to 32 characters of a-z, 0-9, _ and -, starting with a letter. At most 32. */
  collections?: Record<string, CollectionSettings>;
}

export interface CollectionSettings {
  /**
   * true lets any client get and list entries, or read the leaderboard. "own" lets a client get
   * and list only the entries it owns; it isn't allowed on a leaderboard. Default false.
   */
  clientRead?: boolean | "own";
  /**
   * "own" lets a client create entries and change and delete the ones it owns, or submit its
   * own score to a leaderboard, which any player can fake. Default none.
   */
  clientWrite?: "own";
  /** The most entries one player may own through client writes, 1 to 10,000. Default 100. */
  maxOwn?: number;
  /** Makes the collection a leaderboard, written only by `submit`. */
  leaderboard?: {
    /** Default "desc"; it also decides what best means. Can't change once a live build declared it. */
    order?: "desc" | "asc";
    /** Default "best". Can't change once a live build declared it. */
    keep?: "best" | "latest" | "sum";
    /** Default ["all"]. */
    periods?: BoardPeriod[];
  };
}

/** A collection's settings with every default filled in; `leaderboard` is null for a plain collection. */
export interface ResolvedCollection {
  clientRead: boolean | "own";
  clientWrite: "own" | null;
  maxOwn: number;
  leaderboard: { order: "desc" | "asc"; keep: "best" | "latest" | "sum"; periods: BoardPeriod[] } | null;
}

export interface ResolvedData {
  player: { clientWrite: string[] };
  collections: Record<string, ResolvedCollection>;
}

/** Every setting, with the defaults a new project has. */
export const DEFAULT_SETTINGS = {
  players: { guests: true, createRooms: true, listPublic: true, quickJoin: false, listPublicWithoutToken: false, readLeaderboardsWithoutToken: false },
  voice: { enabled: false, maxSpeakers: 64 },
  rooms: {
    size: "standard" as RoomSize,
    retention: "7d" as Retention,
    buildUpdate: "hibernate" as "restart" | "hibernate",
    rollbackOnCrashLoop: true,
    replayRetention: "7d" as `${number}h` | `${number}d`,
  },
};

export type ResolvedSettings = typeof DEFAULT_SETTINGS;

/** Settings that failed validation; the message names the field and what it allows. */
export class SettingsError extends Error {}
brand(SettingsError, "irt.settings-error");

const SIZES = ["standard", "large", "extra-large"];
const BUILD_UPDATES = ["restart", "hibernate"];
export const MAX_RETENTION_DAYS = 365;
export const MAX_SPEAKERS_SETTING = 64;
export const MAX_REPLAY_RETENTION_DAYS = 30;
export const MAX_COLLECTIONS = 32;
export const MAX_OWN_SETTING = 10_000;
export const DEFAULT_MAX_OWN = 100;
/** Player data keys and entry IDs: 1 to 64 characters of A-Z, a-z, 0-9, _, ., : and -. */
export const DATA_KEY = /^[A-Za-z0-9_.:-]{1,64}$/;
const COLLECTION_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const PERIODS = ["all", "day", "week", "month"];
const RETENTION = /^([1-9][0-9]{0,4})(h|d)$/;

/** The retention in milliseconds; 0 for "none" and Infinity for "forever". Undefined when invalid. */
export function retentionMs(r: string): number | undefined {
  if (r === "none") return 0;
  if (r === "forever") return Infinity;
  const m = RETENTION.exec(r);
  if (!m) return undefined;
  const hours = Number(m[1]) * (m[2] === "d" ? 24 : 1);
  return hours <= MAX_RETENTION_DAYS * 24 ? hours * 3600_000 : undefined;
}

function object(v: unknown, at: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new SettingsError(`${at} must be an object`);
  for (const k of Object.keys(v)) {
    if (!keys.includes(k)) throw new SettingsError(`${at}.${k} isn't a setting; ${at} has ${keys.join(", ")}`);
  }
  return v as Record<string, unknown>;
}

function bool(o: Record<string, unknown>, key: string, at: string): void {
  if (o[key] !== undefined && typeof o[key] !== "boolean") throw new SettingsError(`${at}.${key} must be true or false`);
}

function oneOf(o: Record<string, unknown>, key: string, at: string, allowed: string[]): void {
  if (o[key] !== undefined && !allowed.includes(o[key] as string)) {
    throw new SettingsError(`${at}.${key} is ${JSON.stringify(o[key])}; it must be ${allowed.map((a) => JSON.stringify(a)).join(", ")}`);
  }
}

/** Checks declared settings, throwing SettingsError naming the first bad field. */
export function validateSettings(v: unknown, at = "settings"): ProjectSettings {
  const top = object(v, at, ["players", "voice", "rooms", "data", "limits", "webhookUrl"]);
  for (const k of ["limits", "webhookUrl"]) {
    if (top[k] !== undefined) throw new SettingsError(`${at}.${k} can't be set from code; the account owner sets it in the dashboard`);
  }
  if (top.players !== undefined) {
    const keys = ["guests", "createRooms", "listPublic", "quickJoin", "listPublicWithoutToken", "readLeaderboardsWithoutToken"];
    const p = object(top.players, `${at}.players`, keys);
    for (const k of keys) bool(p, k, `${at}.players`);
  }
  if (top.voice !== undefined) {
    const vo = object(top.voice, `${at}.voice`, ["enabled", "maxSpeakers"]);
    bool(vo, "enabled", `${at}.voice`);
    const n = vo.maxSpeakers;
    if (n !== undefined && (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_SPEAKERS_SETTING)) {
      throw new SettingsError(`${at}.voice.maxSpeakers is ${JSON.stringify(n)}; it must be an integer from 1 to ${MAX_SPEAKERS_SETTING}`);
    }
  }
  if (top.rooms !== undefined) {
    const r = object(top.rooms, `${at}.rooms`, ["size", "retention", "buildUpdate", "rollbackOnCrashLoop", "replayRetention"]);
    oneOf(r, "size", `${at}.rooms`, SIZES);
    bool(r, "rollbackOnCrashLoop", `${at}.rooms`);
    oneOf(r, "buildUpdate", `${at}.rooms`, BUILD_UPDATES);
    if (r.retention !== undefined && (typeof r.retention !== "string" || retentionMs(r.retention) === undefined)) {
      throw new SettingsError(
        `${at}.rooms.retention is ${JSON.stringify(r.retention)}; it must be "none", a number of hours or days such as "12h" or "7d" up to ${MAX_RETENTION_DAYS} days, or "forever"`,
      );
    }
    const replay = r.replayRetention;
    const ms = typeof replay === "string" && replay !== "none" && replay !== "forever" ? retentionMs(replay) : undefined;
    if (replay !== undefined && (ms === undefined || ms > MAX_REPLAY_RETENTION_DAYS * 24 * 3600_000)) {
      throw new SettingsError(
        `${at}.rooms.replayRetention is ${JSON.stringify(replay)}; it must be a number of hours or days such as "12h" or "7d" up to ${MAX_REPLAY_RETENTION_DAYS} days`,
      );
    }
  }
  if (top.data !== undefined) validateData(top.data, `${at}.data`);
  return top as ProjectSettings;
}

function validateData(v: unknown, at: string): void {
  const d = object(v, at, ["player", "collections"]);
  if (d.player !== undefined) {
    const p = object(d.player, `${at}.player`, ["clientWrite"]);
    const keys = p.clientWrite;
    if (keys !== undefined) {
      if (!Array.isArray(keys)) throw new SettingsError(`${at}.player.clientWrite must be an array of player data keys, such as ["settings"]`);
      for (const k of keys) {
        if (typeof k !== "string" || !DATA_KEY.test(k)) {
          throw new SettingsError(`${at}.player.clientWrite has ${JSON.stringify(k)}; a key is 1 to 64 characters of A-Z, a-z, 0-9, _, ., : and -`);
        }
      }
    }
  }
  if (d.collections === undefined) return;
  const cs = d.collections;
  if (typeof cs !== "object" || cs === null || Array.isArray(cs)) throw new SettingsError(`${at}.collections must be an object of collections by name`);
  const names = Object.keys(cs);
  if (names.length > MAX_COLLECTIONS) throw new SettingsError(`${at}.collections has ${names.length} collections; a project has at most ${MAX_COLLECTIONS}`);
  for (const name of names) {
    const cat = `${at}.collections.${name}`;
    if (!COLLECTION_NAME.test(name)) {
      throw new SettingsError(`${at}.collections has ${JSON.stringify(name)}; a collection name is 1 to 32 characters of a-z, 0-9, _ and -, starting with a letter`);
    }
    const c = object((cs as Record<string, unknown>)[name], cat, ["clientRead", "clientWrite", "maxOwn", "leaderboard"]);
    if (c.clientRead !== undefined && typeof c.clientRead !== "boolean" && c.clientRead !== "own") throw new SettingsError(`${cat}.clientRead must be true, false or "own"`);
    if (c.clientWrite !== undefined && c.clientWrite !== "own") {
      throw new SettingsError(`${cat}.clientWrite is ${JSON.stringify(c.clientWrite)}; it must be "own", or left out so clients can't write`);
    }
    const n = c.maxOwn;
    if (n !== undefined && (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_OWN_SETTING)) {
      throw new SettingsError(`${cat}.maxOwn is ${JSON.stringify(n)}; it must be an integer from 1 to ${MAX_OWN_SETTING}`);
    }
    if (c.leaderboard === undefined) continue;
    if (c.clientRead === "own") throw new SettingsError(`${cat}.clientRead is "own"; a leaderboard's clientRead must be true or false`);
    const b = object(c.leaderboard, `${cat}.leaderboard`, ["order", "keep", "periods"]);
    oneOf(b, "order", `${cat}.leaderboard`, ["desc", "asc"]);
    oneOf(b, "keep", `${cat}.leaderboard`, ["best", "latest", "sum"]);
    const periods = b.periods;
    if (periods === undefined) continue;
    const bad = () => new SettingsError(`${cat}.leaderboard.periods is ${JSON.stringify(periods)}; it must be a non-empty array of distinct "all", "day", "week" and "month"`);
    if (!Array.isArray(periods) || periods.length === 0 || new Set(periods).size !== periods.length) throw bad();
    if (periods.some((p) => !PERIODS.includes(p as string))) throw bad();
  }
}

/** Declared data settings over the defaults. */
export function resolveData(d: DataSettings | undefined): ResolvedData {
  const collections: Record<string, ResolvedCollection> = {};
  for (const [name, c] of Object.entries(d?.collections ?? {})) {
    collections[name] = {
      clientRead: c.clientRead ?? false,
      clientWrite: c.clientWrite ?? null,
      maxOwn: c.maxOwn ?? DEFAULT_MAX_OWN,
      leaderboard: c.leaderboard ? { order: c.leaderboard.order ?? "desc", keep: c.leaderboard.keep ?? "best", periods: c.leaderboard.periods ?? ["all"] } : null,
    };
  }
  return { player: { clientWrite: d?.player?.clientWrite ?? [] }, collections };
}

/** Declared settings over the defaults. */
export function resolveSettings(s: ProjectSettings | undefined): ResolvedSettings {
  return {
    players: { ...DEFAULT_SETTINGS.players, ...s?.players },
    voice: { ...DEFAULT_SETTINGS.voice, ...s?.voice },
    rooms: { ...DEFAULT_SETTINGS.rooms, ...s?.rooms },
  };
}

/** The type a room gets when its create, quick join or `hello` names none, if the build has one by this name. */
export const DEFAULT_ROOM_TYPE = "default";
/** The most room types a build declares. */
export const MAX_ROOM_TYPES = 32;
/** Each room size's connection limit, the most `maxPlayers` can be. */
export const CONNECTION_LIMITS: Record<RoomSize | "small", number> = { small: 64, standard: 64, large: 256, "extra-large": 1024 };

/** Whether `name` is a room type name: 1 to 32 characters of a-z, 0-9 and -, starting with a letter. */
export function isRoomTypeName(name: string): boolean {
  return /^[a-z][a-z0-9-]{0,31}$/.test(name);
}

/** A room type's own size, connection cap and retention, over the project's `rooms.size`, none and `rooms.retention`. */
export interface RoomTypeSettings {
  /** `small` only for a native type until small has a price. */
  size?: RoomSize | "small";
  maxPlayers?: number;
  retention?: Retention;
}

/** A kind in a manifest's `schema`: its fields and, in a native type, its rules. */
export interface ManifestKind {
  name: string;
  /** `initial` is a json field's initial value as JSON text, when it has one; `max` a string field's bound from string(max). */
  fields: { name: string; type: string; writable: boolean; ownerOnly: boolean; initial?: string; max?: number }[];
  rules?: KindRules;
}

/**
 * A room type as irt-build.json declares it: a standard type's entry inside room/, or a native
 * type's schema, the empty schema's kinds when it has none.
 */
export type ManifestRoomType = RoomTypeSettings & { schemaHash: string } & (
    | { entry: string; schema: ManifestKind[]; stateVersion: number; native?: undefined }
    | { native: true; schema: ManifestKind[]; stateVersion: 1; tickRate: number; lobby?: ResolvedLobby; entry?: undefined }
  );

/** irt-build.json in format 2, as `irt build` writes it. */
export interface BuildManifest {
  format: 2;
  sdk: string;
  site: { crossOriginIsolated: boolean };
  settings?: ProjectSettings;
  types: Record<string, ManifestRoomType>;
}

/**
 * Checks a room type's name and its size, `maxPlayers` and retention, throwing SettingsError
 * naming `at`. Other fields are the caller's to check.
 */
export function validateRoomType(name: string, t: RoomTypeSettings, native: boolean, at: string): void {
  if (!isRoomTypeName(name)) {
    throw new SettingsError(`${at} is a room type named ${JSON.stringify(name)}; a type name is 1 to 32 characters of a-z, 0-9 and -, starting with a letter`);
  }
  const sizes = native ? ["small", ...SIZES] : SIZES;
  if (t.size !== undefined && !sizes.includes(t.size)) {
    const small = t.size === "small" ? "; small is only for native types until it has a price" : "";
    throw new SettingsError(`${at}.size is ${JSON.stringify(t.size)}; it must be ${sizes.map((s) => JSON.stringify(s)).join(", ")}${small}`);
  }
  const limit = CONNECTION_LIMITS[t.size ?? "extra-large"];
  const n = t.maxPlayers;
  if (n !== undefined && (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > limit)) {
    throw new SettingsError(`${at}.maxPlayers is ${JSON.stringify(n)}; it must be an integer from 1 to ${limit}, ${t.size ? `the ${t.size} size's` : "the largest size's"} connection limit`);
  }
  if (t.retention !== undefined && (typeof t.retention !== "string" || retentionMs(t.retention) === undefined)) {
    throw new SettingsError(`${at}.retention is ${JSON.stringify(t.retention)}; it must be "none", a number of hours or days such as "12h" or "7d" up to ${MAX_RETENTION_DAYS} days, or "forever"`);
  }
}
