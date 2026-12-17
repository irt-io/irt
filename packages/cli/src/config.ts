import {
  checkLobbies,
  type LobbyCheckType,
  type LobbySettings,
  MAX_ROOM_TYPES,
  type PartySettings,
  type ProjectSettings,
  type ResolvedLobby,
  resolveLobbyType,
  type Retention,
  type RoomSize,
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

export type { LobbySettings, PartySettings, ProjectSettings, Retention, RoomSize, RoomTypeSettings } from "@irtio/protocol";

/**
 * A room type in irt.config.ts: its room module, the module with its own size, `maxPlayers` or
 * retention, a lobby, or a party. Lobbies and parties run with no room code.
 */
export type RoomTypeConfig =
  | string
  | (RoomTypeSettings & { room: string })
  | { lobby: LobbySettings; retention?: Retention }
  | { party: PartySettings; retention?: Retention };

/**
 * A room type with its config resolved: a standard type's module path, or a lobby or party as
 * the native type it runs as, with its size and its lobby settings as the manifest carries them.
 */
export type RoomType =
  | (RoomTypeSettings & { room: string; native?: undefined })
  | { native: true; size: RoomSize | "small"; retention?: Retention; lobby: ResolvedLobby; room?: undefined; maxPlayers?: undefined };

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
     * Globs of the files, relative to the project, whose changes make irt dev rebuild the site,
     * such as `["src/**", "index.html"]`; a directory's name covers what's under it. Without it,
     * every file counts when there's a build command, except Markdown and files git ignores, and
     * only `dir` when there isn't.
     */
    watch?: string[];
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
    if (typeof s !== "object" || s === null) throw new SettingsError("site must be an object with dir, build, watch, crossOriginIsolated and spa");
    for (const k of Object.keys(s)) {
      if (!["dir", "build", "watch", "crossOriginIsolated", "spa"].includes(k)) throw new SettingsError(`site.${k} isn't a field; site has dir, build, watch, crossOriginIsolated and spa`);
    }
    if (typeof s.dir !== "string" || s.dir === "") throw new SettingsError('site.dir must name the directory of built site files, such as "dist"');
    if (s.build !== undefined && typeof s.build !== "string") throw new SettingsError("site.build must be a shell command");
    if (s.watch !== undefined && !(Array.isArray(s.watch) && s.watch.length > 0 && s.watch.every((g) => typeof g === "string" && g !== ""))) {
      throw new SettingsError('site.watch must be a non-empty array of globs relative to the project, such as ["src/**", "index.html"]');
    }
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

const SHAPES = 'a room module path, {room, size?, maxPlayers?, retention?, joinCode?}, {lobby, retention?} or {party, retention?}';

function validateRooms(v: unknown): void {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new SettingsError('rooms must be an object of room types by name, such as {match: "src/match.ts"}');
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
    if (typeof t !== "object" || t === null || Array.isArray(t)) throw new SettingsError(`${at} must be ${SHAPES}`);
    const o = t as Record<string, unknown>;
    const kinds = (["room", "lobby", "party"] as const).filter((k) => o[k] !== undefined);
    if (kinds.length !== 1) throw new SettingsError(`${at} must be ${SHAPES}, with one of room, lobby and party`);
    const kind = kinds[0]!;
    const allowed = kind === "room" ? ["room", "size", "maxPlayers", "retention", "joinCode"] : [kind, "retention"];
    for (const k of Object.keys(o)) {
      if (!allowed.includes(k)) {
        const why = kind === "room" ? "a room module declares its own schema and tick rate" : `a ${kind} has no room code, and its size comes from ${kind}.maxPlayers`;
        throw new SettingsError(`${at}.${k} isn't a field of this room type; it must be ${SHAPES}, and ${why}`);
      }
    }
    if (kind === "room") {
      if (typeof o.room !== "string" || o.room === "") throw new SettingsError(`${at}.room must name its room module, such as "src/${name}.ts"`);
      validateRoomType(name, o as RoomTypeSettings, false, at);
      const settings = o as RoomTypeSettings;
      checked[name] = { size: settings.size, maxPlayers: settings.maxPlayers };
      continue;
    }
    const { size, lobby } = resolveLobbyType(kind, o[kind], `${at}.${kind}`);
    validateRoomType(name, { size, retention: o.retention as Retention | undefined }, true, at);
    checked[name] = { native: true, size, lobby };
  }
  checkLobbies(checked, "rooms");
}

/** The config's room types by name. */
export function roomTypes(config: IrtConfig): Record<string, RoomType> {
  return Object.fromEntries(
    Object.entries(config.rooms).map(([name, t]): [string, RoomType] => {
      if (typeof t === "string") return [name, { room: t }];
      if ("room" in t) return [name, t];
      const kind = "lobby" in t ? "lobby" : "party";
      const { size, lobby } = resolveLobbyType(kind, "lobby" in t ? t.lobby : t.party, `rooms.${name}.${kind}`);
      return [name, { native: true, size, ...(t.retention !== undefined && { retention: t.retention }), lobby }];
    }),
  );
}

/** Declares a project's config in irt.config.ts. Throws when a field is invalid. */
export function defineConfig(config: IrtConfig): IrtConfig {
  return validateConfig(config);
}
