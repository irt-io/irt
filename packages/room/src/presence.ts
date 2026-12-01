import { MAX_PRESENCE_NAME, type PRESENCE, presenceName, presenceStatus, type Schema } from "@irtio/protocol";
import { type EntityEvents, initialValues, MAX_ENTITY_ID, Rec, type Tracker } from "./entities.js";

/** How long a player's presence stays, marked not connected, after its last connection closes. */
export const PRESENCE_GRACE = 10_000;
/** The most presence entries a room holds: the largest room size's connection limit. */
export const MAX_PRESENCE = 1024;

/** A player's presence, as every connection of the room sees it. */
export interface PresenceEntry {
  readonly player: string;
  /** Set by the room; on joining, the `name` string of the token's `meta`, if it has one. */
  readonly name: string;
  /** Set by the player or the room; null until set. */
  readonly status: unknown;
  /** False while the player has no open connection, during PRESENCE_GRACE. */
  readonly connected: boolean;
}

type Fields = { name: string; status: unknown; connected: boolean };

/** Who is in the room. The room runtime adds and removes players as they connect and leave. */
export class Presence {
  private readonly byPlayer = new Map<string, Rec>();
  private readonly byId = new Map<number, Rec>();
  /** Players with no open connection, and when their presence is removed. */
  private readonly gone = new Map<string, number>();
  // Presence takes IDs down from the top of the range, so the room's automatic IDs are the same
  // as without it.
  private lastId = MAX_ENTITY_ID + 1;
  /** Players whose presence ended since the room last took them, for onPlayerLeave. */
  private ended: string[] = [];
  /** Players whose presence ended and whose entry stays until `end`; they hold no seat. */
  private readonly ending = new Set<string>();

  private readonly kind: typeof PRESENCE;
  private readonly kindIndex: number;

  /** @internal `taken` says whether an entity of the room has an ID. */
  constructor(
    schema: Schema,
    private readonly tracker: Tracker & EntityEvents,
    private readonly taken: (id: number) => boolean,
    private readonly overCap: (player: string) => void,
  ) {
    this.kind = schema.presence;
    this.kindIndex = schema.indexOf(schema.presence);
  }

  private nextId(): number {
    do this.lastId--;
    while (this.taken(this.lastId) || this.byId.has(this.lastId));
    return this.lastId;
  }

  get(player: string): PresenceEntry | undefined {
    return this.byPlayer.get(player)?.object as unknown as PresenceEntry | undefined;
  }

  get size(): number {
    return this.byPlayer.size;
  }

  /** @internal The seats people and bots hold: every entry but those whose presence has ended. */
  get seats(): number {
    return this.byPlayer.size - this.ending.size;
  }

  *[Symbol.iterator](): IterableIterator<PresenceEntry> {
    for (const rec of this.byPlayer.values()) yield rec.object as unknown as PresenceEntry;
  }

  /** Sets a player's name or status. Throws if the player has no presence or a value is invalid. */
  set(player: string, values: { name?: string; status?: unknown }): void {
    const rec = this.byPlayer.get(player);
    if (!rec) throw new Error(`presence.set: player ${player} isn't in the room`);
    const name = values.name === undefined ? undefined : presenceName(values.name, "presence name");
    const status = "status" in values ? presenceStatus(values.status, "presence status") : undefined;
    const e = rec.object as unknown as Fields;
    if (name !== undefined) e.name = name;
    if ("status" in values) e.status = status;
  }

  /** @internal */
  rec(id: number): Rec | undefined {
    return this.byId.get(id);
  }

  /** @internal */
  of(player: string): Rec | undefined {
    return this.byPlayer.get(player);
  }

  /** @internal */
  recs(): IterableIterator<Rec> {
    return this.byPlayer.values();
  }

  /**
   * @internal A connection of `player` opened. Returns what takes the join back, for a
   * connection the room refuses before any state update has gone out since.
   */
  join(player: string, meta: unknown): () => void {
    const held = this.byPlayer.get(player);
    if (held) {
      const removeAt = this.gone.get(player);
      this.gone.delete(player);
      (held.object as unknown as Fields).connected = true;
      // The next expire marks it not connected again.
      return () => {
        if (removeAt !== undefined && this.byPlayer.get(player) === held) this.gone.set(player, removeAt);
      };
    }
    if (this.byPlayer.size >= MAX_PRESENCE) {
      let first: string | undefined;
      for (const [p, at] of this.gone) if (first === undefined || at < this.gone.get(first)!) first = p;
      if (first === undefined) {
        this.overCap(player);
        return () => {};
      }
      this.remove(first);
    }
    const name = (meta as { name?: unknown } | null)?.name;
    const values = { player, name: typeof name === "string" && name.length <= MAX_PRESENCE_NAME ? name : "", connected: true };
    const rec = new Rec(this.nextId(), this.kindIndex, this.kind, initialValues(this.kind, values), this.tracker);
    this.add(rec, player);
    return () => {
      if (this.byPlayer.get(player) === rec) this.remove(player);
    };
  }

  /**
   * @internal Puts back a person's presence saved when the room went to sleep, connected until
   * the room learns whether the player came back.
   */
  restore(player: string, name: string, status: unknown): void {
    if (this.byPlayer.has(player) || this.byPlayer.size >= MAX_PRESENCE) return;
    const values = { player, name, status, connected: true };
    this.add(new Rec(this.nextId(), this.kindIndex, this.kind, initialValues(this.kind, values), this.tracker), player);
  }

  /** @internal Adds a bot's presence, which is connected until the room removes the bot. */
  addBot(player: string, name: string): void {
    const values = { player, name: presenceName(name, "bot name"), connected: true };
    this.add(new Rec(this.nextId(), this.kindIndex, this.kind, initialValues(this.kind, values), this.tracker), player);
  }

  /** @internal A bot's presence ends: its entry stays, holding no seat, until `end`. */
  release(player: string): void {
    if (this.byPlayer.has(player)) this.ending.add(player);
  }

  /** @internal Removes a player's presence, once the room has run onPlayerLeave for it. */
  end(player: string): void {
    this.ending.delete(player);
    const rec = this.byPlayer.get(player);
    if (rec) this.drop(rec);
  }

  /** @internal The last connection of `player` closed; its presence goes at `removeAt`. */
  left(player: string, removeAt: number): void {
    if (this.byPlayer.has(player)) this.gone.set(player, removeAt);
  }

  /** @internal Marks a player whose last connection closed not connected now. */
  disconnect(player: string): void {
    if (this.gone.has(player)) (this.byPlayer.get(player)!.object as unknown as Fields).connected = false;
  }

  /**
   * @internal Runs in the room's housekeeping. A player connecting again closes its older
   * connection just before it opens the new one, so marking players not connected waits until
   * here, and a takeover never shows.
   */
  expire(now: number): void {
    for (const [player, at] of this.gone) {
      (this.byPlayer.get(player)!.object as unknown as Fields).connected = false;
      if (at > now) continue;
      // The entry stays, for onPlayerLeave to read, until the room calls end.
      this.gone.delete(player);
      this.ending.add(player);
      this.ended.push(player);
    }
  }

  /** @internal Gives the presence holding `id` a new ID, so the room can create an entity with it. */
  move(id: number): void {
    const old = this.byId.get(id);
    if (!old) return;
    this.drop(old);
    this.add(new Rec(this.nextId(), this.kindIndex, this.kind, old.values, this.tracker), old.owner!);
  }

  private add(rec: Rec, player: string): void {
    rec.owner = player;
    this.byPlayer.set(player, rec);
    this.byId.set(rec.id, rec);
    this.tracker.created(rec);
  }

  private remove(player: string): void {
    this.gone.delete(player);
    const rec = this.byPlayer.get(player);
    if (!rec) return;
    this.drop(rec);
    this.ended.push(player);
  }

  /**
   * @internal When `expire` next has something to do: now for a player not yet marked not
   * connected, else the earliest end of a grace; undefined when no presence is ending.
   */
  nextExpiry(now: number): number | undefined {
    let at: number | undefined;
    for (const [player, end] of this.gone) {
      if ((this.byPlayer.get(player)!.object as unknown as Fields).connected) return now;
      if (at === undefined || end < at) at = end;
    }
    return at;
  }

  /** @internal Whether a player's presence is in its grace, due to end. */
  get leaving(): boolean {
    return this.gone.size > 0;
  }

  /** @internal The players whose presence ended since the last call; the room calls `end` for each. */
  takeEnded(): string[] {
    const out = this.ended;
    this.ended = [];
    return out;
  }

  /** @internal Every player in presence. */
  players(): string[] {
    return [...this.byPlayer.keys()];
  }

  private drop(rec: Rec): void {
    rec.deleted = true;
    this.byPlayer.delete(rec.owner!);
    this.byId.delete(rec.id);
    this.tracker.deleted(rec);
  }
}
