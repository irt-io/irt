import { presenceStatus } from "@irtio/protocol";
import { IrtError } from "./error.js";
import { PresenceEvent, TypedEventTarget } from "./events.js";
import type { EntityEvent, EntityStore } from "./store.js";

/** A player's presence in the room. */
export interface PresenceEntry {
  readonly player: string;
  /** Set by the room. */
  readonly name: string;
  /** Set by the player or the room; null until set. */
  readonly status: unknown;
  /** False for a few seconds after the player's last connection closed, before it leaves. */
  readonly connected: boolean;
}

export type PresenceField = "name" | "status" | "connected";

/** The events a room's presence fires, by type, for `addEventListener`. */
export interface PresenceEventMap {
  /** A player joined the room. */
  join: PresenceEvent;
  /** A player's presence changed; `changed` names the fields. */
  change: PresenceEvent;
  /** A player left the room. */
  leave: PresenceEvent;
  /** A lobby or party's leader changed; read it from `leader`. */
  leader: Event;
}

/** Who is in the room, updated a whole state update at a time. */
export class PresenceList extends TypedEventTarget<PresenceEventMap> {
  private readonly byPlayer = new Map<string, PresenceEntry>();
  private leaderId: string | undefined;

  /** @internal */
  constructor(private readonly store: EntityStore) {
    super();
  }

  get(player: string): PresenceEntry | undefined {
    return this.byPlayer.get(player);
  }

  /** The local player's presence. */
  get me(): PresenceEntry | undefined {
    return this.byPlayer.get(this.store.player);
  }

  get size(): number {
    return this.byPlayer.size;
  }

  [Symbol.iterator](): IterableIterator<PresenceEntry> {
    return this.byPlayer.values();
  }

  /**
   * Sets the local player's status, JSON of at most 1 KB, which every connection sees. It's an
   * owner write: the room may correct it, and one not yet sent when the connection drops is lost.
   * Throws an InvalidStateError before the client holds its own presence.
   */
  setStatus(status: unknown): void {
    const me = this.store.mine(this.store.schema.presence).next().value;
    if (!me) throw new IrtError(0, "setStatus() needs the local player's presence; await connect(...) first", "", "InvalidStateError");
    me.status = presenceStatus(status, "presence status");
  }

  /**
   * The player who leads a lobby or party, or undefined when none does or the client isn't
   * connected. Rooms with room code have no leader.
   */
  get leader(): string | undefined {
    return this.leaderId;
  }

  /** @internal The room named its leader, "" for none. */
  lead(player: string): void {
    const next = player || undefined;
    if (next === this.leaderId) return;
    this.leaderId = next;
    this.dispatchEvent(new Event("leader"));
  }

  /**
   * @internal Follows a tick's entity events. A player whose presence leaves and enters in one
   * tick, as on a resync, changes rather than leaving and joining.
   */
  update(events: readonly EntityEvent[]): void {
    const out: PresenceEvent[] = [];
    const left = new Map<string, PresenceEntry>();
    for (const e of events) {
      if (e.entity.kind !== this.store.schema.presence) continue;
      const p = e.entity as unknown as PresenceEntry;
      if (e.type === "leave") {
        if (this.byPlayer.get(p.player) !== p) continue;
        this.byPlayer.delete(p.player);
        left.set(p.player, p);
      } else if (e.type === "enter") {
        this.byPlayer.set(p.player, p);
        const old = left.get(p.player);
        if (!old) {
          out.push(new PresenceEvent("join", p));
          continue;
        }
        left.delete(p.player);
        const changed = (["name", "status", "connected"] as const).filter((f) => JSON.stringify(old[f]) !== JSON.stringify(p[f]));
        if (changed.length > 0) out.push(new PresenceEvent("change", p, changed));
      } else if (e.type === "change") {
        out.push(new PresenceEvent("change", p, e.changed as PresenceField[]));
      }
    }
    for (const p of left.values()) out.push(new PresenceEvent("leave", p));
    for (const e of out) this.dispatchEvent(e);
  }
}
