import { CONNECTION_LIMITS, type RoomSize, SettingsError } from "./settings.js";

/** When a lobby's countdown starts: every person ready, the leader's `start`, or the lobby full. */
export type LobbyStart = "allReady" | "leader" | "full";

/** A native room type's lobby settings, as irt.config.ts declares them. */
export interface LobbySettings {
  /** The fewest people and bots the countdown starts with, 1 to `maxPlayers`. Default 1. */
  minPlayers?: number;
  /** The lobby's seats, at most its native size's connection limit and the target type's `maxPlayers` and connection limit. */
  maxPlayers: number;
  /** Default "allReady". */
  start?: LobbyStart;
  /** Seconds from the start rule holding to the handoff, 0 to 60. Default 5. */
  countdown?: number;
  /** The room type the lobby hands off to; with `quickJoin`, a public room of it, which needs `stay`. */
  to: { type: string; quickJoin?: boolean };
  /** Keep people connected to the lobby while they play, as a party does. Default false. */
  stay?: boolean;
  /** Fill seats with bots that run `behaviour` in the target room, which must be a standard type. */
  bots?: {
    /** Seconds from the first person joining to adding bots, 0 to 600. Default 20. */
    wait?: number;
    /** Fill to `minPlayers` or to `maxPlayers`. Default "min". */
    upTo?: "min" | "max";
    behaviour: string;
  };
}

/** Lobby settings with every default filled in, as the manifest carries them. */
export interface ResolvedLobby {
  minPlayers: number;
  maxPlayers: number;
  start: LobbyStart;
  countdown: number;
  to: { type: string; quickJoin: boolean };
  stay: boolean;
  bots: { wait: number; upTo: "min" | "max"; behaviour: string } | null;
}

export type LobbyPhase = "waiting" | "countdown" | "handing-off";

/** Why a lobby's last handoff failed: too few people left, a room limit, a spending limit, or anything else. */
export type HandoffFailure = "players" | "limit" | "spending" | "unavailable";

/** A lobby's state as message 14 carries it. */
export interface LobbyState {
  phase: LobbyPhase;
  /** The ready people and every bot, by player ID, people in join order first. */
  ready: string[];
  /** Wall-clock milliseconds, as `room.now()`, when the countdown ends; null outside it. */
  startsAt: number | null;
  min: number;
  max: number;
  /** Why the last handoff failed, until the next countdown. */
  failed: HandoffFailure | null;
}

/** A person or bot in a handoff, with the presence name and status they had. */
export interface HandoffPlayer {
  id: string;
  name: string;
  status: unknown;
}

/** What a room created by a handoff is told: the lobby or room it came from and who it brings. */
export interface Handoff {
  lobby: string;
  players: HandoffPlayer[];
  bots: HandoffPlayer[];
  /** The behaviour the bots run, from the lobby's settings; absent when it brings none. */
  behaviour?: string;
}

/** Why the parent refused a handoff: a failure, or a request it can't act on. */
export type HandoffRefusal = HandoffFailure | "invalid";

/**
 * The answer to a handoff: the room the people go to, or why they don't. A `limit` for people
 * moved too often lists them in `players`.
 */
export type HandoffReply = { room: string; type: string } | { error: HandoffRefusal; players?: string[] };

/** How many handoffs may move a player in a minute. */
export const HANDOFF_RATE = 6;
/** How long a lobby waits for its handoff's reply before failing it as `unavailable`. */
export const HANDOFF_DEADLINE = 15_000;

const STARTS = ["allReady", "leader", "full"];

/** The most connections a native room takes at each size, as the native room host keeps them. */
export const NATIVE_CONNECTION_LIMITS: Record<RoomSize | "small", number> = { small: 32, standard: 64, large: 128, "extra-large": 256 };

/** The most connections a room of a type takes: its size's, a native type's own, the largest size's for a type without one. */
export function typeConnectionLimit(t: { native?: boolean; size?: RoomSize | "small" }): number {
  return (t.native ? NATIVE_CONNECTION_LIMITS : CONNECTION_LIMITS)[t.size ?? "extra-large"];
}

function int(v: unknown, at: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new SettingsError(`${at} is ${JSON.stringify(v)}; it must be an integer from ${min} to ${max}`);
  return v;
}

function keys(v: unknown, at: string, allowed: string[]): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new SettingsError(`${at} must be an object`);
  for (const k of Object.keys(v)) if (!allowed.includes(k)) throw new SettingsError(`${at}.${k} isn't a lobby setting; ${at} has ${allowed.join(", ")}`);
  return v as Record<string, unknown>;
}

/**
 * Checks one lobby's settings on their own and fills in the defaults, throwing SettingsError
 * naming `at`. `size` is the lobby type's own size, if it declares one; checks against other
 * types are `checkLobbies`'.
 */
export function resolveLobby(v: unknown, at: string, size?: RoomSize | "small"): ResolvedLobby {
  const o = keys(v, at, ["minPlayers", "maxPlayers", "start", "countdown", "to", "stay", "bots"]);
  const limit = typeConnectionLimit({ native: true, size });
  const maxPlayers = int(o.maxPlayers, `${at}.maxPlayers`, 1, limit);
  const minPlayers = o.minPlayers === undefined ? 1 : int(o.minPlayers, `${at}.minPlayers`, 1, maxPlayers);
  if (o.start !== undefined && !STARTS.includes(o.start as string)) throw new SettingsError(`${at}.start is ${JSON.stringify(o.start)}; it must be "allReady", "leader" or "full"`);
  const start = (o.start ?? "allReady") as LobbyStart;
  const countdown = o.countdown === undefined ? 5 : int(o.countdown, `${at}.countdown`, 0, 60);
  if (o.stay !== undefined && typeof o.stay !== "boolean") throw new SettingsError(`${at}.stay must be true or false`);
  const stay = o.stay === true;
  const to = keys(o.to, `${at}.to`, ["type", "quickJoin"]);
  if (typeof to.type !== "string" || to.type === "") throw new SettingsError(`${at}.to.type must name a room type of the build, such as "match"`);
  if (to.quickJoin !== undefined && typeof to.quickJoin !== "boolean") throw new SettingsError(`${at}.to.quickJoin must be true or false`);
  const quickJoin = to.quickJoin === true;
  if (quickJoin && !stay) throw new SettingsError(`${at}.to.quickJoin needs stay: true; a public lobby that drops its people into public rooms is what quick join already does`);
  let bots: ResolvedLobby["bots"] = null;
  if (o.bots !== undefined) {
    const b = keys(o.bots, `${at}.bots`, ["wait", "upTo", "behaviour"]);
    if (typeof b.behaviour !== "string" || b.behaviour === "") throw new SettingsError(`${at}.bots.behaviour must name a bot behaviour the target room declares`);
    if (b.upTo !== undefined && b.upTo !== "min" && b.upTo !== "max") throw new SettingsError(`${at}.bots.upTo is ${JSON.stringify(b.upTo)}; it must be "min" or "max"`);
    if (quickJoin) throw new SettingsError(`${at}.bots can't go with to.quickJoin; a quick join brings people only into a room that may already be running`);
    const upTo = (b.upTo ?? "min") as "min" | "max";
    if (upTo === "min" && start === "full") throw new SettingsError(`${at}.bots.upTo is "min" with start "full", so its bots never help it start; use upTo "max" or another start`);
    bots = { wait: b.wait === undefined ? 20 : int(b.wait, `${at}.bots.wait`, 0, 600), upTo, behaviour: b.behaviour };
  }
  return { minPlayers, maxPlayers, start, countdown, to: { type: to.type, quickJoin }, stay, bots };
}

/** A room type as the lobby checks see it. */
export interface LobbyCheckType {
  native?: boolean;
  size?: RoomSize | "small";
  maxPlayers?: number;
  lobby?: ResolvedLobby;
  /** A standard type's bot behaviours, when known. */
  behaviours?: readonly string[];
}

/**
 * Checks each lobby against the build's other types, throwing SettingsError naming `at` and the
 * type: lobbies only on native types, which don't also set `maxPlayers`; a `to.type` of the
 * build, standard for bots, whose `maxPlayers` or connection limit fits the lobby.
 */
export function checkLobbies(types: Record<string, LobbyCheckType>, at: string): void {
  for (const [name, t] of Object.entries(types)) {
    const lobby = t.lobby;
    if (!lobby) continue;
    const where = `${at}.${name}.lobby`;
    if (!t.native) throw new SettingsError(`${where}: only a native room type has lobby settings; room code with its own lobby uses room.handoff`);
    if (t.maxPlayers !== undefined) throw new SettingsError(`${at}.${name} sets both maxPlayers and lobby.maxPlayers; a lobby's seats are its lobby.maxPlayers alone`);
    const target = types[lobby.to.type];
    if (!target) throw new SettingsError(`${where}.to.type is ${JSON.stringify(lobby.to.type)}, which isn't a room type of the build; its types are ${Object.keys(types).join(", ")}`);
    const room = Math.min(target.maxPlayers ?? Infinity, typeConnectionLimit(target));
    if (lobby.maxPlayers > room) {
      throw new SettingsError(`${where}.maxPlayers is ${lobby.maxPlayers}, more than room type ${lobby.to.type} seats (${room}), so a full lobby couldn't hand off`);
    }
    if (lobby.bots && target.native) throw new SettingsError(`${where}.bots needs a standard to.type, since only room code runs a bot behaviour; ${lobby.to.type} is native`);
    if (lobby.bots && target.behaviours && !target.behaviours.includes(lobby.bots.behaviour)) {
      throw new SettingsError(`${where}.bots.behaviour is ${JSON.stringify(lobby.bots.behaviour)}, which room type ${lobby.to.type} doesn't declare in its bots`);
    }
  }
}
