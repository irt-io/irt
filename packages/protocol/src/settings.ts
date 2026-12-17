import { brand } from "./brand.js";
import { MAX_COLLECTION_ENTRIES, MAX_FILE } from "./data.js";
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
    /**
     * Clients may create rooms and use join codes. `"createRoom"` lets only `createRoom()` make
     * rooms, so connecting to a room that doesn't exist fails as not found. Default true.
     */
    createRooms?: boolean | "createRoom";
    /** Clients may list active public rooms. Default true. */
    listPublic?: boolean;
    /** Clients may join any public room with space, or a new one. Default false. */
    quickJoin?: boolean;
    /** Anyone may list public rooms without a token, even with guests off. Default false. */
    listPublicWithoutToken?: boolean;
    /** Anyone may read leaderboards with `clientRead: true` without a token with guests off; with guests on they always may. Default false. */
    readLeaderboardsWithoutToken?: boolean;
  };
  voice?: {
    /** Connections get a voice token. Default false. */
    enabled?: boolean;
    /** The project's ceiling on each room's speakers per listener, 1 to 64. Default 64; a room's own defaults to 8, or 256 with everyone or audible. */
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
  /** Collections by name: 1 to 32 characters of a-z, 0-9, _ and -, starting with a letter. At most 64. */
  collections?: Record<string, CollectionSettings>;
}

/** Whose entries a collection holds: the project's, each player's, or each room's. */
export type CollectionScope = "global" | "player" | "room";

export interface CollectionSettings {
  /**
   * "global", the default, holds the project's entries. "player" holds each player's own, named
   * by `player` in each call, which a client leaves out for its own. "room" holds each room's
   * own, which only the room writes and clients can't reach. Can't change once a live build
   * declared it.
   */
  scope?: CollectionScope;
  /**
   * true lets any client get and list entries, or read the leaderboard. "own" lets a client get
   * and list only the entries it owns, which in a player-scoped collection are its own player's;
   * it isn't allowed on a leaderboard. Not allowed in a room-scoped collection. Default false.
   */
  clientRead?: boolean | "own";
  /**
   * "own" lets a client create entries and change and delete the ones it owns, or submit its
   * own score to a leaderboard, which any player can fake. Not allowed in a room-scoped
   * collection. Default none.
   */
  clientWrite?: "own";
  /** The most entries one player may own through client writes, 1 to 10,000, in a global collection only. Default 100. */
  maxOwn?: number;
  /**
   * Makes the collection hold the rooms' published views, each room's entry under its room ID,
   * which only the rooms' `view()` writes. One collection a project at most, global, with
   * `clientRead` and nothing else. Default false.
   */
  views?: boolean;
  /**
   * File fields by name, a letter then up to 31 letters, digits and _: each entry may have one
   * file in each, written by room code only. At most 4. Not allowed on a leaderboard.
   */
  files?: Record<string, FileFieldSettings>;
  /** Makes the collection a leaderboard, written only by `submit`. Global collections only. */
  leaderboard?: {
    /** Default "desc"; it also decides what best means. Can't change once a live build declared it. */
    order?: "desc" | "asc";
    /** Default "best". Can't change once a live build declared it. */
    keep?: "best" | "latest" | "sum";
    /** Default ["all"]. */
    periods?: BoardPeriod[];
  };
}

/** A file field of a collection. */
export interface FileFieldSettings {
  /** The largest file the field takes, 1 to 32 MiB (33,554,432 bytes). Default 32 MiB. */
  maxBytes?: number;
  /**
   * Serves the field's files to anyone at a URL that doesn't expire, each file's `publicUrl` on
   * the project's site, cached at the edge and never reaching the room. Global and player
   * collections only. Default false.
   */
  public?: boolean;
}

/** A collection's settings with every default filled in; `leaderboard` is null for a plain collection. */
export interface ResolvedCollection {
  scope: CollectionScope;
  clientRead: boolean | "own";
  clientWrite: "own" | null;
  maxOwn: number;
  files: Record<string, { maxBytes: number; public: boolean }>;
  leaderboard: { order: "desc" | "asc"; keep: "best" | "latest" | "sum"; periods: BoardPeriod[] } | null;
}

export interface ResolvedData {
  player: { clientWrite: string[] };
  collections: Record<string, ResolvedCollection>;
}

/** Every setting, with the defaults a new project has. */
export const DEFAULT_SETTINGS = {
  players: { guests: true, createRooms: true as boolean | "createRoom", listPublic: true, quickJoin: false, listPublicWithoutToken: false, readLeaderboardsWithoutToken: false },
  voice: { enabled: false, maxSpeakers: 64 },
  rooms: {
    size: "standard" as RoomSize,
    retention: "7d" as Retention,
    buildUpdate: "restart" as "restart" | "hibernate",
    rollbackOnCrashLoop: true,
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
export const MAX_COLLECTIONS = 64;
export const MAX_OWN_SETTING = 10_000;
export const DEFAULT_MAX_OWN = 100;
/** Player data keys and entry IDs: 1 to 64 characters of A-Z, a-z, 0-9, _, ., : and -. */
export const DATA_KEY = /^[A-Za-z0-9_.:-]{1,64}$/;
const COLLECTION_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
/** A file field's name: a letter, then up to 31 letters, digits and _. */
export const FILE_FIELD = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
/** The most file fields a collection declares. */
export const MAX_FILE_FIELDS = 4;
const PERIODS = ["all", "day", "week", "month"];
const SCOPES = ["global", "player", "room"];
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
    for (const k of keys) if (k !== "createRooms") bool(p, k, `${at}.players`);
    if (p.createRooms !== undefined && typeof p.createRooms !== "boolean" && p.createRooms !== "createRoom") {
      throw new SettingsError(`${at}.players.createRooms is ${JSON.stringify(p.createRooms)}; it must be true, false or "createRoom"`);
    }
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
    const r = object(top.rooms, `${at}.rooms`, ["size", "retention", "buildUpdate", "rollbackOnCrashLoop"]);
    oneOf(r, "size", `${at}.rooms`, SIZES);
    bool(r, "rollbackOnCrashLoop", `${at}.rooms`);
    oneOf(r, "buildUpdate", `${at}.rooms`, BUILD_UPDATES);
    if (r.retention !== undefined && (typeof r.retention !== "string" || retentionMs(r.retention) === undefined)) {
      throw new SettingsError(
        `${at}.rooms.retention is ${JSON.stringify(r.retention)}; it must be "none", a number of hours or days such as "12h" or "7d" up to ${MAX_RETENTION_DAYS} days, or "forever"`,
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
  let views: string | undefined;
  for (const name of names) {
    const cat = `${at}.collections.${name}`;
    if (!COLLECTION_NAME.test(name)) {
      throw new SettingsError(`${at}.collections has ${JSON.stringify(name)}; a collection name is 1 to 32 characters of a-z, 0-9, _ and -, starting with a letter`);
    }
    const c = object((cs as Record<string, unknown>)[name], cat, ["scope", "clientRead", "clientWrite", "maxOwn", "files", "leaderboard", "views"]);
    oneOf(c, "scope", cat, SCOPES);
    const scope = (c.scope as string | undefined) ?? "global";
    if (c.views !== undefined && typeof c.views !== "boolean") throw new SettingsError(`${cat}.views is ${JSON.stringify(c.views)}; it must be true or false`);
    if (c.views === true) {
      const set = ["clientWrite", "maxOwn", "files", "leaderboard"].find((k) => c[k] !== undefined) ?? (scope === "global" ? undefined : "scope");
      if (set) throw new SettingsError(`${cat}.${set} is set, but ${name} holds the rooms' published views, which only their rooms write: it takes only clientRead`);
      if (views !== undefined) throw new SettingsError(`${at}.collections has views in ${views} and ${name}; a project has one collection of views at most`);
      views = name;
    }
    if (c.clientRead !== undefined && typeof c.clientRead !== "boolean" && c.clientRead !== "own") throw new SettingsError(`${cat}.clientRead must be true, false or "own"`);
    if (c.clientWrite !== undefined && c.clientWrite !== "own") {
      throw new SettingsError(`${cat}.clientWrite is ${JSON.stringify(c.clientWrite)}; it must be "own", or left out so clients can't write`);
    }
    const n = c.maxOwn;
    if (n !== undefined && (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_OWN_SETTING)) {
      throw new SettingsError(`${cat}.maxOwn is ${JSON.stringify(n)}; it must be an integer from 1 to ${MAX_OWN_SETTING}`);
    }
    if (scope === "room") {
      for (const k of ["clientRead", "clientWrite", "maxOwn"]) {
        if (c[k] !== undefined) throw new SettingsError(`${cat}.${k} is set, but ${name} is room-scoped: only its room reads and writes it, and the server API reads it`);
      }
    }
    if (scope === "player" && c.maxOwn !== undefined) {
      throw new SettingsError(`${cat}.maxOwn is set, but ${name} is player-scoped: a player's entries are their own, up to ${MAX_COLLECTION_ENTRIES.toLocaleString("en")} of them`);
    }
    if (c.files !== undefined) {
      validateFiles(c.files, `${cat}.files`, scope);
      if (c.leaderboard !== undefined) throw new SettingsError(`${cat}.files is set, but ${name} is a leaderboard, whose entries are scores`);
    }
    if (c.leaderboard === undefined) continue;
    if (scope !== "global") throw new SettingsError(`${cat}.leaderboard is set, but ${name} is ${scope}-scoped; a leaderboard is global`);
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

function validateFiles(v: unknown, at: string, scope: unknown): void {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new SettingsError(`${at} must be an object of file fields by name`);
  const names = Object.keys(v);
  if (names.length > MAX_FILE_FIELDS) throw new SettingsError(`${at} has ${names.length} file fields; a collection has at most ${MAX_FILE_FIELDS}`);
  for (const name of names) {
    if (!FILE_FIELD.test(name)) throw new SettingsError(`${at} has ${JSON.stringify(name)}; a file field's name is a letter, then up to 31 letters, digits and _`);
    const f = object((v as Record<string, unknown>)[name], `${at}.${name}`, ["maxBytes", "public"]);
    const n = f.maxBytes;
    if (n !== undefined && (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_FILE)) {
      throw new SettingsError(`${at}.${name}.maxBytes is ${JSON.stringify(n)}; it must be an integer from 1 to ${MAX_FILE} (32 MiB)`);
    }
    if (f.public !== undefined && typeof f.public !== "boolean") throw new SettingsError(`${at}.${name}.public is ${JSON.stringify(f.public)}; it must be true or false`);
    if (f.public === true && scope === "room") throw new SettingsError(`${at}.${name}.public is true, but the collection is room-scoped; public files are in global and player collections`);
  }
}

/** The collection the data settings flag with `views`, which holds the rooms' published views. */
export function viewsCollection(d: DataSettings | undefined): string | undefined {
  return Object.entries(d?.collections ?? {}).find(([, c]) => c.views === true)?.[0];
}

/** Declared data settings over the defaults. */
export function resolveData(d: DataSettings | undefined): ResolvedData {
  const collections: Record<string, ResolvedCollection> = {};
  for (const [name, c] of Object.entries(d?.collections ?? {})) {
    collections[name] = {
      scope: c.scope ?? "global",
      clientRead: c.clientRead ?? false,
      clientWrite: c.clientWrite ?? null,
      maxOwn: c.maxOwn ?? DEFAULT_MAX_OWN,
      files: Object.fromEntries(Object.entries(c.files ?? {}).map(([f, s]) => [f, { maxBytes: s.maxBytes ?? MAX_FILE, public: s.public ?? false }])),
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
export const CONNECTION_LIMITS: Record<RoomSize | "small", number> = { small: 64, standard: 64, large: 256, "extra-large": 512 };

/** Room state bytes each room size holds, so a room's state and its encoded copy fit the heap its size reserves. */
export const ROOM_STATE_LIMITS: Record<RoomSize | "small", number> = {
  small: 8 * 1024 * 1024,
  standard: 8 * 1024 * 1024,
  large: 16 * 1024 * 1024,
  "extra-large": 32 * 1024 * 1024,
};

/** Whether `name` is a room type name: 1 to 32 characters of a-z, 0-9 and -, starting with a letter. */
export function isRoomTypeName(name: string): boolean {
  return /^[a-z][a-z0-9-]{0,31}$/.test(name);
}

/** The shortest and longest join codes, and a random one's length when its room type sets none. */
export const JOIN_CODE_LENGTHS = { min: 4, max: 8, default: 6 };

/** A room type's own size, connection cap and retention, over the project's `rooms.size`, none and `rooms.retention`, and its join codes. */
export interface RoomTypeSettings {
  /** `small` only for a native type until small has a price. */
  size?: RoomSize | "small";
  maxPlayers?: number;
  retention?: Retention;
  /** The length of the type's random join codes, 4 to 8. Default 6. */
  joinCode?: { length: number };
}

/** A kind in a manifest's `schema`: its fields and, in a native type, its rules. */
export interface ManifestKind {
  name: string;
  /**
   * `initial` is a json field's initial value as JSON text, when it has one; `max` a string
   * field's bound from string(max). `ownerOnly` marks a restricted field, by the name the control
   * server stores in live builds' manifests and compares across builds.
   */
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
  /** The project in irt.config.ts, the one whose rooms a room host's inspector serves the server API for. */
  project?: string;
  site: { crossOriginIsolated: boolean };
  settings?: ProjectSettings;
  types: Record<string, ManifestRoomType>;
}

/**
 * Checks a room type's name and its size, `maxPlayers`, retention and `joinCode`, which only a
 * type with room code takes, throwing SettingsError naming `at`. Other fields are the caller's
 * to check.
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
  if (t.joinCode !== undefined) {
    if (native) throw new SettingsError(`${at}.joinCode is only for a room type with room code; a lobby or party's join codes are 6 characters`);
    const { min, max } = JOIN_CODE_LENGTHS;
    const length = object(t.joinCode, `${at}.joinCode`, ["length"]).length;
    if (typeof length !== "number" || !Number.isInteger(length) || length < min || length > max) {
      throw new SettingsError(`${at}.joinCode.length is ${JSON.stringify(length)}; it must be an integer from ${min} to ${max}`);
    }
  }
}
