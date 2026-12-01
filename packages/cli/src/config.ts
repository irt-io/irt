import {
  checkLobbies,
  type LobbyCheckType,
  type LobbySettings,
  MAX_ROOM_TYPES,
  type ProjectSettings,
  type ResolvedLobby,
  resolveLobby,
  type RoomTypeSettings,
  SettingsError,
  validateRoomType,
  validateSettings,
} from "@irtio/protocol";

// The control server's rule: 3 to 40 characters, starting with a letter, no trailing or doubled
// hyphen, and not "www".
export function isSlug(s: string): boolean {
  return /^(?!www$)(?!.*--)[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(s);
}

export type { LobbySettings, ProjectSettings, Retention, RoomSize, RoomTypeSettings } from "@irtio/protocol";

/**
 * A native room type, with no room code: optionally the module whose default export is its
 * schema, for entity kinds, and `tickRate`, 20 by default, which a type without entity kinds
 * only reports. With `lobby` it's a lobby, which gathers players and hands them off.
 */
export type NativeRoomType = { native: true; schema?: string; tickRate?: number; lobby?: LobbySettings; room?: undefined };

/**
 * A room type in irt.config.ts: its room module, the module with its own size, `maxPlayers` or
 * retention, or a native room with no room code.
 */
export type RoomTypeConfig = string | (RoomTypeSettings & { room: string }) | (RoomTypeSettings & NativeRoomType);

/** A room type with its config resolved: a standard type's module path, or a native type. */
export type RoomType = RoomTypeSettings & ({ room: string; native?: undefined } | NativeRoomType);

/** A project's irt.config.ts. Paths are relative to the file. */
export interface IrtConfig {
  /** The project slug, such as "space-race". */
  project: string;
  /**
   * The build's room types by name, such as `{default: "src/room.ts"}` or
   * `{lobby: "src/lobby.ts", match: "src/match.ts"}`. A client that names no type gets `default`.
   */
  rooms: Record<string, RoomTypeConfig>;
  site?: {
    /** The directory of built site files that's deployed. */
    dir: string;
    /** A shell command that builds the site into `dir`, run before each deploy and by irt dev. */
    build?: string;
    /**
     * Serve the site with COOP and COEP, which SharedArrayBuffer needs: `true` sends COEP
     * `require-corp`, `"credentialless"` sends COEP `credentialless`. Default false.
     */
    crossOriginIsolated?: boolean | "credentialless";
    /** Serve index.html for unknown paths with no extension, for a single-page app's routes. Default false. */
    spa?: boolean;
  };
  /** The project's settings; each one declared here is owned by code while its build is live. */
  settings?: ProjectSettings;
  /** Read only by @irtio/playtest; irt build and irt deploy check its shape and otherwise ignore it. */
  playtest?: {
    /** The playtest module, never part of the site, such as "playtest/game.ts". */
    module: string;
    speech?: {
      /** The built-in speech engine's voice, such as "af_heart". */
      voice?: string;
      /** A shell command that prints the text of the audio file `{wav}`, replacing the built-in transcription. */
      listen?: string;
      /** A shell command that writes the audio file `{wav}` from the text on its standard input, replacing the built-in speech. */
      speak?: string;
    };
  };
}


/** Checks a config, throwing an error that names the bad field. */
export function validateConfig(v: unknown): IrtConfig {
  if (typeof v !== "object" || v === null) throw new SettingsError("irt.config.ts must export defineConfig({...}) as default");
  const c = v as Record<string, unknown>;
  for (const k of Object.keys(c)) {
    if (k === "room") throw new SettingsError('room isn\'t a config field; name the room module as a room type, such as rooms: {default: "src/room.ts"}');
    if (!["project", "rooms", "site", "settings", "playtest"].includes(k)) throw new SettingsError(`${k} isn't a config field; the fields are project, rooms, site, settings and playtest`);
  }
  if (typeof c.project !== "string" || !isSlug(c.project)) {
    throw new SettingsError(`project is ${JSON.stringify(c.project)}; it must be 3 to 40 characters of a-z, 0-9 and -, start with a letter, and not end with or double a hyphen, such as "space-race"`);
  }
  if (c.rooms === undefined) throw new SettingsError('rooms is missing; give the room types by name, such as {default: "src/room.ts"}');
  validateRooms(c.rooms);
  if (c.site !== undefined) {
    const s = c.site as Record<string, unknown>;
    if (typeof s !== "object" || s === null) throw new SettingsError("site must be an object with dir, build, crossOriginIsolated and spa");
    for (const k of Object.keys(s)) {
      if (!["dir", "build", "crossOriginIsolated", "spa"].includes(k)) throw new SettingsError(`site.${k} isn't a field; site has dir, build, crossOriginIsolated and spa`);
    }
    if (typeof s.dir !== "string" || s.dir === "") throw new SettingsError('site.dir must name the directory of built site files, such as "dist"');
    if (s.build !== undefined && typeof s.build !== "string") throw new SettingsError("site.build must be a shell command");
    if (s.crossOriginIsolated !== undefined && typeof s.crossOriginIsolated !== "boolean" && s.crossOriginIsolated !== "credentialless") {
      throw new SettingsError('site.crossOriginIsolated must be true, false or "credentialless"');
    }
    if (s.spa !== undefined && typeof s.spa !== "boolean") throw new SettingsError("site.spa must be true or false");
  }
  if (c.settings !== undefined) validateSettings(c.settings);
  if (c.playtest !== undefined) validatePlaytest(c.playtest);
  return c as unknown as IrtConfig;
}

function validatePlaytest(v: unknown): void {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new SettingsError("playtest must be an object with module and speech");
  const p = v as Record<string, unknown>;
  for (const k of Object.keys(p)) {
    if (!["module", "speech"].includes(k)) throw new SettingsError(`playtest.${k} isn't a field; playtest has module and speech`);
  }
  if (typeof p.module !== "string" || p.module === "") throw new SettingsError('playtest.module must name the playtest module, such as "playtest/game.ts"');
  if (p.speech === undefined) return;
  if (typeof p.speech !== "object" || p.speech === null || Array.isArray(p.speech)) throw new SettingsError("playtest.speech must be an object with voice, listen and speak");
  for (const [k, value] of Object.entries(p.speech)) {
    if (!["voice", "listen", "speak"].includes(k)) throw new SettingsError(`playtest.speech.${k} isn't a field; playtest.speech has voice, listen and speak`);
    if (typeof value !== "string" || value === "") {
      throw new SettingsError(k === "voice" ? 'playtest.speech.voice must name a voice, such as "af_heart"' : `playtest.speech.${k} must be a shell command, with {wav} for the audio file`);
    }
  }
}

function validateRooms(v: unknown): void {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new SettingsError('rooms must be an object of room types by name, such as {lobby: "src/lobby.ts"}');
  const names = Object.keys(v);
  if (names.length < 1 || names.length > MAX_ROOM_TYPES) throw new SettingsError(`rooms has ${names.length} room types; a build has 1 to ${MAX_ROOM_TYPES}`);
  const checked: Record<string, LobbyCheckType> = {};
  for (const [name, t] of Object.entries(v)) {
    const at = `rooms.${name}`;
    if (typeof t === "string") {
      if (t === "") throw new SettingsError(`${at} must name its room module, such as "src/${name}.ts"`);
      validateRoomType(name, {}, false, at);
      checked[name] = {};
      continue;
    }
    if (typeof t !== "object" || t === null || Array.isArray(t)) {
      throw new SettingsError(`${at} must be a room module path, {room, size?, maxPlayers?, retention?} or {native: true, schema?, tickRate?, ...}`);
    }
    const o = t as Record<string, unknown>;
    for (const k of Object.keys(o)) {
      if (!["room", "native", "schema", "tickRate", "lobby", "size", "maxPlayers", "retention"].includes(k)) {
        throw new SettingsError(`${at}.${k} isn't a field; a room type has room or native, size, maxPlayers and retention, and a native one schema, tickRate and lobby`);
      }
    }
    if ((o.room === undefined) === (o.native === undefined)) throw new SettingsError(`${at} needs room, its room module, or native: true, but not both`);
    if (o.room !== undefined && (typeof o.room !== "string" || o.room === "")) throw new SettingsError(`${at}.room must name its room module, such as "src/${name}.ts"`);
    if (o.native !== undefined && o.native !== true) throw new SettingsError(`${at}.native is ${JSON.stringify(o.native)}; it must be true, for a native room type with no room code`);
    if (o.native) {
      if (o.schema !== undefined && (typeof o.schema !== "string" || o.schema === "")) {
        throw new SettingsError(`${at}.schema must name the module whose default export is the type's schema, such as "src/schema.ts"`);
      }
      const rate = o.tickRate;
      if (rate !== undefined && (typeof rate !== "number" || !Number.isInteger(rate) || rate < 1 || rate > 60)) {
        throw new SettingsError(`${at}.tickRate is ${JSON.stringify(rate)}; a native room ticks 1 to 60 times a second, though room code's defineRoom takes up to 120`);
      }
    } else if (o.schema !== undefined || o.tickRate !== undefined) {
      throw new SettingsError(`${at}.${o.schema !== undefined ? "schema" : "tickRate"} is only for a native room type; a room module declares its own`);
    } else if (o.lobby !== undefined) {
      throw new SettingsError(`${at}.lobby is only for a native room type; room code with its own lobby uses room.handoff`);
    }
    validateRoomType(name, o as RoomTypeSettings, o.native === true, at);
    const settings = o as RoomTypeSettings;
    checked[name] = { native: o.native === true, size: settings.size, maxPlayers: settings.maxPlayers, lobby: o.lobby === undefined ? undefined : resolveLobby(o.lobby, `${at}.lobby`, settings.size) };
  }
  checkLobbies(checked, "rooms");
}

/** Each lobby type's settings with every default filled in, as the manifest carries them. */
export function resolvedLobbies(config: IrtConfig): Record<string, ResolvedLobby> {
  const out: Record<string, ResolvedLobby> = {};
  for (const [name, t] of Object.entries(roomTypes(config))) if (t.native && t.lobby) out[name] = resolveLobby(t.lobby, `rooms.${name}.lobby`, t.size);
  return out;
}

/** The config's room types by name. */
export function roomTypes(config: IrtConfig): Record<string, RoomType> {
  return Object.fromEntries(Object.entries(config.rooms).map(([name, t]) => [name, typeof t === "string" ? { room: t } : t]));
}

/** Declares a project's config in irt.config.ts. Throws when a field is invalid. */
export function defineConfig(config: IrtConfig): IrtConfig {
  return validateConfig(config);
}
