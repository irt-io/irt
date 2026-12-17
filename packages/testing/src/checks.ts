import type { ClientEntity, Entity, RoomClient } from "@irtio/client";
import { type Audiences, type Connection, type Interest, MAX_VISIBLE, type PresenceEntry, type RoomDefinition } from "@irtio/room";
import { keysFunction, type Rec, type RoomRuntime, underCap, UNTICKED_REPLAY_RATE } from "@irtio/room/host";
import { defaultValue, PART_RESET, PART_RESUME, SERVER_MESSAGE_TYPES } from "@irtio/protocol";

// The comparisons behind TestRoom's assertions and the invariants of @irtio/testing/simulate, which
// imports them from here so a test and a simulation judge a room the same way.

/** An entity as the room and a client held it at a failure. */
export interface EntityValues {
  id: number;
  kind: string;
  owner: string | null;
  room: Record<string, unknown> | null;
  client: Record<string, unknown> | null;
}

/**
 * What a room held at one flush, and what each connection's interest admitted then.
 * @internal
 */
export interface RoomView {
  state: Record<string, unknown>;
  private: Record<string, Record<string, unknown>>;
  entities: Map<number, { kind: string; owner: string | null; hidden: boolean; values: Record<string, unknown> }>;
  /** Entity IDs each connection's interest admits, by connection ID, when the room has interest. */
  admitted?: Map<number, Set<number>>;
  /** Whether the interest caps what a connection sees, so it may be sent fewer than it admits. */
  limited: boolean;
  /** Entity IDs a connection isn't sent because it would see more than MAX_VISIBLE, by connection ID. */
  cut: Map<number, ReadonlySet<number>>;
  /**
   * The IDs of entities of kinds with restricted fields that each connection shares an audience
   * key with, by connection ID, when the room has audiences.
   */
  access?: Map<number, Set<number>>;
}

/** @internal */
export function plain(v: unknown): unknown {
  if (v instanceof Uint8Array) return Buffer.from(v).toString("base64");
  return v;
}

/** @internal */
export function values(e: Entity | undefined): Record<string, unknown> | null {
  if (!e) return null;
  const out: Record<string, unknown> = {};
  for (const f of e.kind.fields) out[f.name] = plain((e as unknown as Record<string, unknown>)[f.name]);
  return out;
}

/** @internal */
export function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(plain(a)) === JSON.stringify(plain(b));
}

function differing(a: Record<string, unknown> | null | undefined, b: Record<string, unknown> | null | undefined): string[] {
  if (!a || !b) return a === b ? [] : ["*"];
  return Object.keys({ ...a, ...b }).filter((k) => !same(a[k], b[k]));
}

/**
 * A record's values as the room's inspection gives them, bytes as base64, for `roomView`'s cache:
 * the values, the update the record last changed in, and a copy of each bytes and quat value.
 * @internal
 */
export type ViewCache = WeakMap<Rec, { changedAt: number; values: Record<string, unknown>; held: Map<number, Uint8Array | Record<string, number>> }>;

/** Whether room code left a bytes or quat value as it was when cached; it can change one in place without marking it changed. */
function unchanged(rec: Rec, held: Map<number, Uint8Array | Record<string, number>>): boolean {
  for (const [i, was] of held) {
    const v = rec.values[i];
    if (was instanceof Uint8Array) {
      if (!(v instanceof Uint8Array) || !Buffer.from(v.buffer, v.byteOffset, v.byteLength).equals(was)) return false;
    } else if (typeof v !== "object" || v === null || Object.keys(was).some((k) => (v as Record<string, number>)[k] !== was[k])) return false;
  }
  return true;
}

/**
 * A record's values. Cloned, since bytes, quat and json values are the room's own objects, which
 * room code may change in place. With a cache, a record with no change since it was cached keeps
 * its cached values, so a room isn't encoded whole at every flush: its bytes and quat values are
 * compared with copies, which costs far less than encoding them, and a kind with a json field is
 * copied each time.
 */
function recValues(rec: Rec, cache: ViewCache | undefined): Record<string, unknown> {
  const hit = cache?.get(rec);
  if (hit && hit.changedAt === rec.changedAt && rec.changes.size === 0 && unchanged(rec, hit.held)) return hit.values;
  const out: Record<string, unknown> = {};
  const held = new Map<number, Uint8Array | Record<string, number>>();
  let json = false;
  rec.kind.fields.forEach((f, i) => {
    const v = rec.values[i];
    json ||= f.type === "json";
    if (v instanceof Uint8Array) {
      out[f.name] = Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64");
      held.set(i, v.slice());
    } else if (typeof v === "object" && v !== null) {
      out[f.name] = structuredClone(v);
      if (f.type !== "json") held.set(i, structuredClone(v) as Record<string, number>);
    } else out[f.name] = v;
  });
  if (cache && !json) cache.set(rec, { changedAt: rec.changedAt, values: out, held });
  return out;
}

/**
 * What the room holds now. A simulation passes the same cache to each call, so each copies only
 * what changed since the last.
 * @internal
 */
export function roomView(rt: RoomRuntime, cache?: ViewCache): RoomView {
  const { shared, privates, entities } = rt.records();
  const interest = rt.def.interest as Interest | undefined;
  const view: RoomView = {
    state: recValues(shared, cache),
    private: Object.fromEntries([...privates].map(([player, rec]) => [player, recValues(rec, cache)])),
    entities: new Map([...entities].map((r) => [r.id, { kind: r.kind.name, owner: r.owner ?? null, hidden: r.kind.hidden, values: recValues(r, cache) }])),
    limited: interest?.limit !== undefined,
    cut: new Map(),
  };
  if (interest) {
    view.admitted = admitted(rt, interest);
    for (const [id, admits] of view.admitted) {
      const conn = rt.connections.get(id) as Connection;
      const cap = MAX_VISIBLE - presenceSeen(rt, conn);
      const ids = [...admits].filter((id) => !view.entities.get(id)?.hidden);
      if (ids.length <= cap) continue;
      const kept = new Set([...underCap(ids.map((id) => ({ id })), cap, (e) => view.entities.get(e.id)?.owner === conn.player)].map((e) => e.id));
      view.cut.set(id, new Set(ids.filter((id) => !kept.has(id))));
    }
  } else {
    const out = rt.leftOutIds();
    if (out.size > 0) for (const id of rt.connections.keys()) view.cut.set(id, out);
  }
  const audiences = rt.def.audiences as Audiences | undefined;
  if (audiences && rt.schema.entities.some((k) => k.restricted)) view.access = access(rt, audiences);
  return view;
}

/** How many presence entries `conn` sees, which count toward MAX_VISIBLE. */
function presenceSeen(rt: RoomRuntime, conn: Connection): number {
  const sees = rt.def.seesPresence as ((viewer: Connection, entry: PresenceEntry, context: unknown) => boolean) | undefined;
  const entries = [...rt.presence];
  return sees ? entries.filter((p) => p.player === conn.player || sees(conn, p, rt.context) === true).length : entries.length;
}

/** The IDs of entities of kinds with restricted fields each connection shares an audience key with now, by connection ID. */
function access(rt: RoomRuntime, audiences: Audiences): Map<number, Set<number>> {
  const all: Entity[] = [];
  for (const kind of rt.schema.entities) if (kind.restricted) for (const e of rt.entities.all(kind)) all.push(e);
  const keysOf = keysFunction(audiences);
  const keys = new Map(all.map((e) => [e, [...keysOf(e as never, rt.context)]]));
  const out = new Map<number, Set<number>>();
  for (const conn of rt.connections.values() as Iterable<Connection>) {
    const subs = new Set(audiences.subscriptionsOf(conn, rt.context));
    out.set(conn.id, new Set(all.filter((e) => keys.get(e)!.some((k) => subs.has(k))).map((e) => e.id)));
  }
  return out;
}

/** The entity IDs each connection's interest admits now, by connection ID, with every interest function called afresh. */
function admitted(rt: RoomRuntime, interest: Interest): Map<number, Set<number>> {
  const all: Entity[] = [];
  for (const kind of rt.schema.entities) for (const e of rt.entities.all(kind)) all.push(e);
  const keysOf = keysFunction(interest);
  const keys = new Map(all.map((e) => [e, [...keysOf(e as never, rt.context)]]));
  const out = new Map<number, Set<number>>();
  for (const conn of rt.connections.values() as Iterable<Connection>) {
    const subs = new Set(interest.subscriptionsOf(conn, rt.context));
    const ids = new Set<number>();
    for (const e of all) {
      const mine = rt.entities.ownerOf(e) === conn.player;
      if (mine || (keys.get(e)!.some((k) => subs.has(k)) && (!interest.sees || interest.sees(conn, e as never, rt.context)))) ids.add(e.id);
    }
    out.set(conn.id, ids);
  }
  return out;
}

/** @internal */
export function entityValues(client: RoomClient<any, any, any> | undefined, view: RoomView | undefined, id: number): EntityValues {
  const r = view?.entities.get(id);
  const e = client?.entities.get(id) as ClientEntity | undefined;
  return {
    id,
    kind: r?.kind ?? e?.kind.name ?? "unknown",
    owner: r?.owner ?? (e && client ? (client.entities.ownerOf(e) ?? null) : null),
    room: r?.values ?? null,
    client: values(e),
  };
}

/**
 * How a client's view differs from the room's, in what the room sends that client's connection:
 * shared state, its player's private state, and the entities its interest admits, leaving out
 * hidden kinds and the restricted fields of entities it has no access to. Entities missing from the view aren't
 * counted when the interest caps what a connection sees.
 * @internal
 */
export function viewDifferences(client: RoomClient<any, any, any>, view: RoomView): { problems: string[]; entities: EntityValues[] } {
  const problems: string[] = [];
  const entities: EntityValues[] = [];
  const state = differing(values(client.state as unknown as Entity), view.state);
  if (state.length) problems.push(`shared state differs in ${state.join(", ")}`);
  const priv = differing(values(client.private as unknown as Entity), view.private[client.player]);
  if (priv.length) problems.push(`private state differs in ${priv.join(", ")}`);
  const restricted = new Map(client.schema.entities.map((k) => [k.name, k.fields.filter((f) => f.restricted).map((f) => f.name)]));
  const sent = (id: number, v: Record<string, unknown> | null | undefined) => {
    const r = view.entities.get(id);
    if (!v || !r || r.owner === client.player || view.access?.get(client.connection)?.has(id)) return v;
    const out = { ...v };
    for (const f of restricted.get(r.kind) ?? []) delete out[f];
    return out;
  };
  const seen = new Set<number>();
  const cut = view.cut.get(client.connection);
  for (const kind of client.schema.entities) {
    for (const e of client.entities.all(kind)) {
      seen.add(e.id);
      if (cut?.has(e.id) || differing(sent(e.id, values(e)), sent(e.id, view.entities.get(e.id)?.values)).length) entities.push(entityValues(client, view, e.id));
    }
  }
  if (!view.limited) {
    const expected = view.admitted?.get(client.connection) ?? new Set(view.entities.keys());
    for (const id of expected) if (!seen.has(id) && !view.entities.get(id)?.hidden && !cut?.has(id)) entities.push(entityValues(client, view, id));
  }
  if (entities.length) problems.push(`${entities.length} entities differ from the room's or are missing`);
  return { problems, entities };
}

/**
 * The entities a client holds that its connection's interest doesn't admit in `view`, with their
 * kind names. Empty for a room without interest.
 * @internal
 */
export function leaks(client: RoomClient<any, any, any>, view: RoomView): { id: number; kind: string }[] {
  const allowed = view.admitted?.get(client.connection);
  if (!allowed) return [];
  const out: { id: number; kind: string }[] = [];
  for (const kind of client.schema.entities) for (const e of client.entities.all(kind)) if (!allowed.has(e.id)) out.push({ id: e.id, kind: kind.name });
  return out;
}

/**
 * The entities a client holds restricted fields of that its connection has no access to in
 * `view`, with their kind names and those fields: it doesn't own the entity and shares no
 * audience key with it, yet holds a restricted field at other than its default. Empty while
 * `view` predates the connection.
 * @internal
 */
export function restrictedLeaks(client: RoomClient<any, any, any>, view: RoomView): { id: number; kind: string; fields: string[] }[] {
  const access = view.access?.get(client.connection);
  if (view.access && !access) return [];
  const out: { id: number; kind: string; fields: string[] }[] = [];
  for (const kind of client.schema.entities) {
    if (!kind.restricted) continue;
    for (const e of client.entities.all(kind)) {
      const r = view.entities.get(e.id);
      if (!r || r.owner === client.player || access?.has(e.id)) continue;
      const fields = kind.fields.filter((f) => f.restricted && !same((e as unknown as Record<string, unknown>)[f.name], defaultValue(f))).map((f) => f.name);
      if (fields.length > 0) out.push({ id: e.id, kind: kind.name, fields });
    }
  }
  return out;
}

/**
 * Why the room applied an owner write it should have refused, for a failure message.
 * @internal
 */
export function accepted(def: RoomDefinition<any, any, any, any>, kind: string): string {
  return def.writes?.[kind as never]
    ? `its ${kind} write handler let it through`
    : `${kind} has no write handler, so the room applies any value of the field's type`;
}

/**
 * Counts what the room sends one client per tick, or per tick of a 20 Hz clock in a room without
 * ticks, leaving out the parts of full and resumed state updates, which a join or reconnect sends
 * once, and keeps the tick it sent most in.
 * @internal
 */
export class TickBytes {
  peak: { tick: number; bytes: number } | undefined;
  private at: string | undefined;
  private bytes = 0;
  /** The tick of the last room with ticks it counted for, while that room isn't running. */
  private ticked: number | undefined;

  constructor(private readonly clock: { now(): number }) {}

  /** `rt` is undefined while the room isn't running, such as while it sleeps or wakes. */
  add(rt: RoomRuntime | undefined, data: Uint8Array): void {
    if (data[0] === SERVER_MESSAGE_TYPES.state && ((data[1] ?? 0) & (PART_RESET | PART_RESUME)) !== 0) return;
    if (rt) this.ticked = rt.ticks ? rt.tick : undefined;
    const tick = this.ticked ?? Math.floor((this.clock.now() * UNTICKED_REPLAY_RATE) / 1000);
    const at = `${rt?.address.generation ?? "none"}:${tick}`;
    if (at !== this.at) {
      this.at = at;
      this.bytes = 0;
    }
    this.bytes += data.length;
    if (!this.peak || this.bytes > this.peak.bytes) this.peak = { tick, bytes: this.bytes };
  }
}
