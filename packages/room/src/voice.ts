import { isBot, MAX_PEERS } from "@irtio/protocol";
import { type RoomEntity, recOf } from "./entities.js";
import type { Interest } from "./interest.js";
import type { Connection, HookContext, Room } from "./room.js";

/**
 * Voice chat. By default a listener hears the players whose entities it can see, ranked by the
 * interest limit's priority and capped at `maxSpeakers`; `everyone` puts the whole room on one call,
 * and `audible` replaces either rule.
 */
export interface Voice<R = Room> {
  /**
   * At most 256. Default 8, or 256 with `everyone` or `audible`, whose list is already the room's choice. The
   * project's `voice.maxSpeakers` setting caps it.
   */
  maxSpeakers?: number;
  /** The player an entity belongs to, which speaks for it. Default: its owner, else its `owner` string field. */
  owner?(entity: RoomEntity): string | undefined;
  /** The player IDs a listener hears, instead of the default rule. */
  audible?(listener: Connection, context: HookContext<R>): Iterable<string>;
  /** Every listener hears every other player connected to the room, as on a call, instead of the default rule. `audible` wins over it. */
  everyone?: boolean;
}

export const DEFAULT_MAX_SPEAKERS = 8;
/** Connections get their peers at most this often, in milliseconds. */
export const PEERS_INTERVAL = 250;

function defaultOwner(e: RoomEntity): string | undefined {
  const owned = recOf(e).owner;
  if (owned !== undefined) return owned;
  const owner = (e as unknown as { owner?: unknown }).owner;
  return typeof owner === "string" && owner !== "" ? owner : undefined;
}

/** Each listener's speakers, sorted, by the room's voice rule, leaving out the players the room muted. */
export function speakersOf<R>(
  voice: Voice<R>,
  ceiling: number | null,
  context: HookContext<R>,
  interest: Interest<R> | undefined,
  conns: Iterable<Connection>,
  muted: (player: string) => boolean,
  visible: (conn: Connection) => Iterable<RoomEntity>,
): Map<Connection, string[]> {
  const audible: Voice<R>["audible"] = voice.audible ?? (voice.everyone === true ? (_listener, { room }) => [...(room as Room).connections.values()].map((c) => c.player) : undefined);
  const max = Math.min(voice.maxSpeakers ?? (audible ? MAX_PEERS : DEFAULT_MAX_SPEAKERS), ceiling ?? MAX_PEERS, MAX_PEERS);
  const owner = voice.owner ?? defaultOwner;
  const out = new Map<Connection, string[]>();
  for (const conn of conns) {
    let list: string[];
    if (audible) {
      list = [...new Set(audible(conn, context))].filter((p) => p !== conn.player && !isBot(p) && !muted(p)).slice(0, max);
    } else {
      const ranked: { player: string; p: number }[] = [];
      const seen = new Set<string>();
      const limit = interest?.limit;
      for (const e of visible(conn)) {
        const player = owner(e);
        if (!player || player === conn.player || isBot(player) || seen.has(player) || muted(player)) continue;
        seen.add(player);
        ranked.push({ player, p: limit ? limit.priority(conn, e, context) : 0 });
      }
      ranked.sort((a, b) => b.p - a.p);
      list = ranked.slice(0, max).map((r) => r.player);
    }
    out.set(conn, list.sort());
  }
  return out;
}

/** The inverse of speakersOf: who hears each player. */
export function listenersOf(speakers: Map<Connection, string[]>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [conn, list] of speakers) {
    for (const s of list) {
      let l = out.get(s);
      if (!l) out.set(s, (l = []));
      l.push(conn.player);
    }
  }
  for (const l of out.values()) l.sort();
  return out;
}
