import type { ClientEntity, Entity, RoomClient } from "@irtio/client";
import type { Connection, Interest, RoomDefinition } from "@irtio/room";
import { type RoomRuntime, UNTICKED_REPLAY_RATE } from "@irtio/room/host";
import { PART_RESET, PART_RESUME, SERVER_MESSAGE_TYPES } from "@irtio/protocol";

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
 * What the room holds now. Cloned, since json values are the room's own objects, which room
 * code may change in place.
 * @internal
 */
export function roomView(rt: RoomRuntime): RoomView {
  const ins = structuredClone(rt.inspect());
  const interest = rt.def.interest as Interest | undefined;
  const view: RoomView = {
    state: ins.state,
    private: ins.private,
    entities: new Map(ins.entities.map((e) => [e.id, { kind: e.kind, owner: e.owner, hidden: e.hidden, values: e.values }])),
    limited: interest?.limit !== undefined,
  };
  if (interest) view.admitted = admitted(rt, interest);
  return view;
}

/** The entity IDs each connection's interest admits now, by connection ID, with every interest function called afresh. */
function admitted(rt: RoomRuntime, interest: Interest): Map<number, Set<number>> {
  const all: Entity[] = [];
  for (const kind of rt.schema.entities) for (const e of rt.entities.all(kind)) all.push(e);
  const keys = new Map(all.map((e) => [e, [...interest.keysOf(e as never, rt.context)]]));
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
 * hidden kinds and other players' owner-only fields. Entities missing from the view aren't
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
  const ownerOnly = new Map(client.schema.entities.map((k) => [k.name, k.fields.filter((f) => f.ownerOnly).map((f) => f.name)]));
  const sent = (id: number, v: Record<string, unknown> | null | undefined) => {
    const r = view.entities.get(id);
    if (!v || !r || r.owner === client.player) return v;
    const out = { ...v };
    for (const f of ownerOnly.get(r.kind) ?? []) delete out[f];
    return out;
  };
  const seen = new Set<number>();
  for (const kind of client.schema.entities) {
    for (const e of client.entities.all(kind)) {
      seen.add(e.id);
      if (differing(sent(e.id, values(e)), sent(e.id, view.entities.get(e.id)?.values)).length) entities.push(entityValues(client, view, e.id));
    }
  }
  if (!view.limited) {
    const expected = view.admitted?.get(client.connection) ?? new Set(view.entities.keys());
    for (const id of expected) if (!seen.has(id) && !view.entities.get(id)?.hidden) entities.push(entityValues(client, view, id));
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
