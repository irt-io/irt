import type { Entity, Kind, RoomClient } from "@irtio/client";
import { applyPatches, brand, coerce, encodeClient, PRIVATE_ID, type Stepper, type World, type WorldEntity } from "@irtio/protocol";

/**
 * How far the client's clock runs ahead of the room's during a check, so a step that reads the
 * time differs: a day and some milliseconds, so the time of day and of the second differ too.
 */
const CLIENT_CLOCK_OFFSET = 86_400_000 + 3_600_000 + 60_000 + 1_237;
const ROOM_SEED = 1;
const CLIENT_SEED = 2;
const encoder = new TextEncoder();

/** The entities a room's world holds, as the check reads them before and after the room's step. */
interface RoomEntities {
  all(kind: Kind): Iterable<Entity>;
  get(id: number): Entity | undefined;
}

/** A field of the predicted entity whose value differs between the room and the client. */
export interface Difference {
  field: string;
  room: unknown;
  client: unknown;
}

/** The client's prediction differed from the room, as `TestRoom.checkDeterminism` found it. */
export class DeterminismError extends Error {
  constructor(
    /** The room tick whose step differed. */
    readonly tick: number,
    readonly player: string,
    readonly kind: string,
    readonly id: number,
    readonly differences: readonly Difference[],
    /** Likely causes, most specific first. */
    readonly causes: readonly string[],
  ) {
    const fields = differences.map((d) => `  ${d.field}: room ${show(d.room)}, client ${show(d.client)}`).join("\n");
    const [first, ...rest] = causes;
    super(
      `The client's prediction differs from the room at tick ${tick}, for ${JSON.stringify(player)}'s ${kind} ${id}:\n${fields}\n` +
        `Likely cause: ${first}${rest.map((c) => `\nAlso: ${c}`).join("")}`,
    );
    this.name = "DeterminismError";
  }
}
brand(DeterminismError, "irt.determinism-error");

function show(v: unknown): string {
  if (v instanceof Uint8Array) return `bytes [${[...v].join(", ")}]`;
  if (v === undefined) return "undefined";
  return typeof v === "string" ? JSON.stringify(v) : typeof v === "number" ? String(v) : JSON.stringify(v);
}

interface GlobalCalls {
  random: number;
  now: number;
  perf: number;
}

/**
 * Runs `fn` with Math.random, Date.now and performance.now replaced: a generator seeded with
 * `seed`, and the real time plus `offset`. Returns how often each was called.
 */
function withGlobals(seed: number, offset: number, fn: () => void): GlobalCalls {
  const calls = { random: 0, now: 0, perf: 0 };
  const random = Math.random;
  const now = Date.now;
  const perf = performance.now;
  const ownPerf = Object.hasOwn(performance, "now");
  let s = seed >>> 0;
  Math.random = () => {
    calls.random++;
    // mulberry32
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  Date.now = () => {
    calls.now++;
    return now() + offset;
  };
  performance.now = () => {
    calls.perf++;
    return perf.call(performance) + offset;
  };
  try {
    fn();
  } finally {
    Math.random = random;
    Date.now = now;
    if (ownPerf) performance.now = perf;
    else delete (performance as { now?: unknown }).now;
  }
  return calls;
}

function describeCalls(calls: GlobalCalls): string | undefined {
  const parts: string[] = [];
  const times = (n: number) => (n === 1 ? "once" : `${n} times`);
  if (calls.random) parts.push(`Math.random() ${times(calls.random)}`);
  if (calls.now) parts.push(`Date.now() ${times(calls.now)}`);
  if (calls.perf) parts.push(`performance.now() ${times(calls.perf)}`);
  return parts.length ? parts.join(" and ") : undefined;
}

/** What the room's step saw and did in a tick the check watches. */
interface Probe {
  /** Entities and fields to read from the room's world before its step. */
  wanted: { ids: Set<number>; kinds: Set<Kind>; fields: Map<number, Set<string>> };
  inputs: ReadonlyMap<string, unknown> | undefined;
  calls: GlobalCalls | undefined;
  /** Room IDs of each wanted kind, and wanted fields' values, before the step. */
  before: { has: Map<number, string>; ids: Map<Kind, number[]>; fields: Map<string, unknown> };
  /** Values of the predicted entities before and after the step, by ID. */
  pre: Map<number, unknown[]>;
  post: Map<number, unknown[]>;
  predicted: Set<number>;
}

const probes = new WeakMap<object, Probe>();

/**
 * Wraps a room's stepper so a determinism check can see each of the room's steps; outside a
 * check it only forwards. @internal
 */
export function tapStepper<I>(inner: Stepper<I>): Stepper<I> {
  const tapped: Stepper<I> = {
    step(world, inputs, dt, tick) {
      const probe = probes.get(world);
      if (!probe) return inner.step(world, inputs, dt, tick);
      const room = world as unknown as RoomEntities;
      probe.inputs = new Map(inputs);
      for (const id of probe.wanted.ids) {
        const e = room.get(id);
        if (e) probe.before.has.set(id, e.kind.name);
      }
      for (const kind of probe.wanted.kinds) probe.before.ids.set(kind, [...room.all(kind)].map((e) => e.id));
      for (const [id, fields] of probe.wanted.fields) {
        const e = room.get(id) as unknown as Record<string, unknown> | undefined;
        if (e) for (const f of fields) probe.before.fields.set(`${id}.${f}`, copy(e[f]));
      }
      for (const id of probe.predicted) {
        const e = room.get(id);
        if (e) probe.pre.set(id, valuesOf(e));
      }
      probe.calls = withGlobals(ROOM_SEED, 0, () => inner.step(world, inputs, dt, tick));
      for (const id of probe.predicted) {
        const e = room.get(id);
        if (e) probe.post.set(id, valuesOf(e));
      }
    },
  };
  if (inner.parseInput) tapped.parseInput = (raw) => inner.parseInput!(raw);
  if (inner.save) tapped.save = (world) => inner.save!(world);
  if (inner.load) tapped.load = (saved, world) => inner.load!(saved, world);
  if (inner.release) tapped.release = (world) => inner.release!(world);
  return tapped;
}

function copy(v: unknown): unknown {
  if (v instanceof Uint8Array) return v.slice();
  if (v !== null && typeof v === "object" && !Object.isFrozen(v)) return JSON.parse(JSON.stringify(v));
  return v;
}

function valuesOf(e: Entity): unknown[] {
  return e.kind.fields.map((f) => copy((e as unknown as Record<string, unknown>)[f.name]));
}

/** Exact equality of field values; a quat or json value by its JSON text, which keeps every bit of a number. */
function same(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return a === b || (Number.isNaN(a) && Number.isNaN(b));
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    return a instanceof Uint8Array && b instanceof Uint8Array && a.length === b.length && a.every((x, i) => x === b[i]);
  }
  if (typeof a === "object" || typeof b === "object") return JSON.stringify(a) === JSON.stringify(b);
  return a === b;
}

/** What a client's step read that the room might hold differently. */
interface Reads {
  /** IDs looked up with `get` that the client doesn't hold. */
  missing: Set<number>;
  kinds: Set<Kind>;
  /** Fields read of entities other than the predicted one, as the client held them. */
  fields: Map<string, { id: number; kind: string; field: string; value: unknown }>;
}

/**
 * A prediction world over a test client's view, following the contract of the one in
 * @irtio/client's predict.ts: the predicted entity is a writable copy, every other entity a view
 * whose writes go to an overlay for this step only, and private state is absent. It also records
 * what the step read, and yields entities in the room's order or reversed.
 */
class CheckWorld implements World {
  predicted: WorldEntity | undefined;
  stateTick = 0;
  /** The check steps each tick once, as a prediction's live step does. */
  readonly live = true;
  reads: Reads = { missing: new Set(), kinds: new Set(), fields: new Map() };
  /** Fields of the predicted entity any step of this world wrote, as a prediction's replay counts them. */
  readonly wrote = new Set<string>();
  /** Fields of the predicted entity this step wrote. */
  wroteNow = new Set<string>();
  private order: (kind: Kind) => Map<number, number> = () => new Map();

  constructor(
    private readonly client: RoomClient<any, any, any>,
    private readonly reversed: boolean,
  ) {}

  /** Starts a step from the client's view, with the predicted entity a fresh copy of `source`. */
  reset(source: Entity, order: (kind: Kind) => Map<number, number>): void {
    this.wroteNow = new Set();
    this.predicted = predictedCopy(source, (f) => {
      this.wrote.add(f);
      this.wroteNow.add(f);
    });
    this.stateTick = this.client.tick;
    this.reads = { missing: new Set(), kinds: new Set(), fields: new Map() };
    this.order = order;
  }

  *all<K extends Kind<any>>(kind: K): Iterable<WorldEntity<K>> {
    if (kind === this.client.schema.private) return;
    this.reads.kinds.add(kind);
    const at = this.order(kind);
    const list = [...this.client.entities.all(kind)].sort((a, b) => (at.get(a.id) ?? Infinity) - (at.get(b.id) ?? Infinity));
    if (this.reversed) list.reverse();
    for (const e of list) yield this.view(e as Entity) as WorldEntity<K>;
  }

  /** Events aren't compared: the check compares the predicted entity's fields only. */
  emit(): void {}

  get(id: number): WorldEntity | undefined {
    if (id === PRIVATE_ID) return undefined;
    const e = this.client.entities.get(id) as Entity | undefined;
    if (!e) {
      this.reads.missing.add(id);
      return undefined;
    }
    return this.view(e);
  }

  private view(e: Entity): WorldEntity {
    if (this.predicted && e.id === this.predicted.id) return this.predicted;
    return scratchView(e, this.reads);
  }
}

function predictedCopy(source: Entity, wrote: (field: string) => void): WorldEntity {
  const kind = source.kind;
  const values = kind.fields.map((f) => copy((source as unknown as Record<string, unknown>)[f.name]));
  const obj = { id: source.id, kind } as unknown as WorldEntity;
  Object.defineProperty(obj, "patch", {
    value: (name: string, offset: number, bytes: Uint8Array) => {
      const i = bytesField(kind, name);
      values[i] = applyPatches(values[i] as Uint8Array, [{ offset, bytes }]);
      wrote(name);
    },
  });
  kind.fields.forEach((f, i) => {
    Object.defineProperty(obj, f.name, {
      get: () => values[i],
      set: (v: unknown) => {
        values[i] = coerce(f.type, v, `${kind.name}.${f.name}`, f.max);
        wrote(f.name);
      },
      enumerable: true,
    });
  });
  return obj;
}

function scratchView(source: Entity, reads: Reads): WorldEntity {
  const kind = source.kind;
  const overlay = new Map<number, unknown>();
  const obj = { id: source.id, kind } as unknown as WorldEntity;
  const read = (i: number) => {
    if (overlay.has(i)) return overlay.get(i);
    const name = kind.fields[i]!.name;
    const v = (source as unknown as Record<string, unknown>)[name];
    reads.fields.set(`${source.id}.${name}`, { id: source.id, kind: kind.name, field: name, value: copy(v) });
    return v;
  };
  Object.defineProperty(obj, "patch", {
    value: (name: string, offset: number, bytes: Uint8Array) => {
      const i = bytesField(kind, name);
      overlay.set(i, applyPatches(read(i) as Uint8Array, [{ offset, bytes }]));
    },
  });
  kind.fields.forEach((f, i) => {
    Object.defineProperty(obj, f.name, {
      get: () => read(i),
      set: (v: unknown) => overlay.set(i, coerce(f.type, v, `${kind.name}.${f.name}`, f.max)),
      enumerable: true,
    });
  });
  return obj;
}

function bytesField(kind: Kind, name: string): number {
  const i = kind.fieldIndex.get(name);
  if (i === undefined || kind.fields[i]!.type !== "bytes") throw new TypeError(`${kind.name} has no bytes field ${JSON.stringify(name)}`);
  return i;
}

export interface DeterminismOptions<I, T = CheckedClient, R = RoomClient<any, any, any>> {
  /** Connected test clients, each predicting its own entity. They must not also run `predict`. */
  clients: readonly T[];
  /** Picks a client's predicted entity from its view, as `predict`'s `find` does. */
  find: (room: R) => Entity<any> | undefined;
  /** The player's input for a room tick, or undefined for none. */
  input: (tick: number, player: string) => I | undefined;
  /** How many room ticks to run and check. */
  ticks: number;
}

/** A test client as the check drives it. @internal */
export interface CheckedClient {
  client: RoomClient<any, any, any>;
  label: string;
}

/** What the check needs of the test room it runs in. @internal */
export interface CheckedRoom {
  stepper: Stepper<any> | undefined;
  tickRate: number;
  external: boolean;
  entities(): RoomEntities;
  tick(): number;
  step(): Promise<void>;
}

interface Side {
  checked: CheckedClient;
  player: string;
  /** In the room's order, then reversed. */
  worlds: [CheckWorld, CheckWorld];
}

/** One client's step this tick, both ways round. */
interface Stepped {
  side: Side;
  id: number;
  kind: string;
  input: unknown;
  calls: GlobalCalls[];
  threw: unknown;
}

/** @internal The body of `TestRoom.checkDeterminism`. */
export async function checkDeterminism<I>(room: CheckedRoom, opts: DeterminismOptions<I>): Promise<void> {
  const stepper = room.stepper;
  if (room.external) throw new Error("checkDeterminism needs the room's stepper in this process; a room host in another process runs its own");
  if (room.tickRate === 0) throw new Error("checkDeterminism needs a room with a tickRate; a room without ticks has no stepper to check");
  if (!stepper) throw new Error("checkDeterminism needs a room with a stepper; the room definition has none");
  const sides: Side[] = opts.clients.map((checked) => {
    if (checked.client.readyState !== "open") throw new Error(`checkDeterminism needs connected clients; ${checked.label} is ${checked.client.readyState}`);
    return { checked, player: checked.client.player, worlds: [new CheckWorld(checked.client, false), new CheckWorld(checked.client, true)] };
  });
  try {
    for (let n = 0; n < opts.ticks; n++) await checkTick(room, stepper, sides, opts);
  } finally {
    for (const side of sides) for (const w of side.worlds) stepper.release?.(w);
  }
}

async function checkTick<I>(room: CheckedRoom, stepper: Stepper<I>, sides: Side[], opts: DeterminismOptions<I>): Promise<void> {
  const entities = room.entities();
  const tick = room.tick() + 1;
  const dt = 1 / room.tickRate;
  const orders = new Map<Kind, Map<number, number>>();
  const order = (kind: Kind) => {
    let m = orders.get(kind);
    if (!m) orders.set(kind, (m = new Map([...entities.all(kind)].map((e, i) => [e.id, i]))));
    return m;
  };
  const stepped: Stepped[] = [];
  for (const side of sides) {
    const client = side.checked.client;
    const source = opts.find(client);
    const raw = opts.input(tick, side.player);
    const input = raw === undefined ? undefined : send(client, raw, tick);
    if (!source) continue;
    const s: Stepped = { side, id: source.id, kind: source.kind.name, input, calls: [], threw: undefined };
    for (const world of side.worlds) {
      world.reset(source, order);
      const inputs = input === undefined ? new Map<string, I>() : new Map([[side.player, input as I]]);
      try {
        s.calls.push(withGlobals(CLIENT_SEED, CLIENT_CLOCK_OFFSET, () => stepper.step(world, inputs, dt, tick)));
      } catch (e) {
        s.threw ??= e;
      }
    }
    stepped.push(s);
  }
  const probe: Probe = {
    wanted: { ids: new Set(), kinds: new Set(), fields: new Map() },
    inputs: undefined,
    calls: undefined,
    before: { has: new Map(), ids: new Map(), fields: new Map() },
    pre: new Map(),
    post: new Map(),
    predicted: new Set(stepped.map((s) => s.id)),
  };
  for (const s of stepped) {
    for (const w of s.side.worlds) {
      for (const id of w.reads.missing) probe.wanted.ids.add(id);
      for (const k of w.reads.kinds) probe.wanted.kinds.add(k);
      for (const r of w.reads.fields.values()) {
        let set = probe.wanted.fields.get(r.id);
        if (!set) probe.wanted.fields.set(r.id, (set = new Set()));
        set.add(r.field);
      }
    }
  }
  probes.set(entities, probe);
  try {
    await room.step();
  } finally {
    probes.delete(entities);
  }
  for (const s of stepped) compare(s, probe, room.entities(), tick);
}

/** Sends an input for `tick` as the client's `push` does, and returns the input the client steps with. */
function send(client: RoomClient<any, any, any>, input: unknown, tick: number): unknown {
  const kind = client.schema.input as Kind | undefined;
  const seq = client.nextInputSeq();
  const view = tick - 1;
  if (kind) {
    if (typeof input !== "object" || input === null) throw new TypeError(`input ${kind.name} must be an object`);
    const values = kind.fields.map((f) => coerce(f.type, (input as Record<string, unknown>)[f.name], `input ${kind.name}.${f.name}`, f.max));
    client.sendRaw(encodeClient({ type: "typedInput", inputs: [{ seq, tick, view, reckon: 0, values }] }, kind), true);
    return Object.fromEntries(kind.fields.map((f, i) => [f.name, values[i]]));
  }
  client.sendRaw(encodeClient({ type: "input", inputs: [{ seq, tick, view, reckon: 0, payload: encoder.encode(JSON.stringify(input)) }] }), true);
  return input;
}

function compare(s: Stepped, probe: Probe, after: RoomEntities, tick: number): void {
  const [ordered, reversed] = s.side.worlds;
  const pre = probe.pre.get(s.id);
  const post = probe.post.get(s.id);
  // The room deleted the entity, or its step never ran: a prediction loses it, as the check does.
  if (!pre || !post) return;
  const kind = ordered.predicted!.kind;
  const diff = (w: CheckWorld): Difference[] => {
    const values = w.predicted as unknown as Record<string, unknown>;
    const out: Difference[] = [];
    kind.fields.forEach((f, i) => {
      const client = values[f.name];
      if (same(client, post[i])) return;
      // Neither step changed it: something before the room's step did, which a prediction adopts.
      if (!w.wroteNow.has(f.name) && same(pre[i], post[i])) return;
      out.push({ field: f.name, room: post[i], client });
    });
    return out;
  };
  const a = diff(ordered);
  const b = diff(reversed);
  if (s.threw === undefined && a.length === 0 && b.length === 0) {
    checkAfterStep(s, post, after, tick);
    return;
  }
  const causes: string[] = [];
  if (s.threw !== undefined) causes.push(`the client's step threw: ${s.threw instanceof Error ? s.threw.message : String(s.threw)}`);
  const total = { random: 0, now: 0, perf: 0 };
  for (const c of [...s.calls, probe.calls ?? total]) {
    total.random = Math.max(total.random, c.random);
    total.now = Math.max(total.now, c.now);
    total.perf = Math.max(total.perf, c.perf);
  }
  const calls = describeCalls(total);
  if (calls) {
    causes.push(
      `the step called ${calls}. A stepper must depend only on world, inputs, dt and tick; derive randomness from tick and the entity, such as a hash of both, and time from tick and dt.`,
    );
  }
  causes.push(...missingCauses(s, probe));
  for (const w of [ordered, reversed]) {
    for (const r of w.reads.fields.values()) {
      const key = `${r.id}.${r.field}`;
      if (!probe.before.fields.has(key)) continue;
      const roomValue = probe.before.fields.get(key);
      if (same(r.value, roomValue)) continue;
      const cause = `the step read ${r.kind} ${r.id}'s ${r.field}, which the client holds as ${show(r.value)} and the room as ${show(roomValue)}: an owner-only or restricted field the client has no access to.`;
      if (!causes.includes(cause)) causes.push(cause);
    }
  }
  const roomInput = probe.inputs?.get(s.side.player);
  if (JSON.stringify(roomInput) !== JSON.stringify(s.input)) {
    causes.push(`the room stepped with the input ${show(roomInput)} and the client with ${show(s.input)}; the room's parseInput changed it, and the client steps with the input as sampled.`);
  }
  if (a.length === 0 && s.threw === undefined) {
    causes.push("the step depends on the order world.all yields entities in: it matched the room in the room's order and differed in reverse. Iterate in an order of your own, such as by ID.");
  }
  if (causes.length === 0) {
    causes.push(
      "the step read nothing that differs between the room's world and the client's and called no clock or random, so it depends on state outside world: module state, a closure the room's code fills, or a cache that a step advances.",
    );
  }
  throw new DeterminismError(tick, s.side.player, s.kind, s.id, a.length > 0 ? a : b, causes);
}

function missingCauses(s: Stepped, probe: Probe): string[] {
  const causes: string[] = [];
  const looked = new Set<number>();
  for (const w of s.side.worlds) for (const id of w.reads.missing) looked.add(id);
  for (const id of looked) {
    const kind = probe.before.has.get(id);
    if (kind) causes.push(`the step looked up ${kind} ${id}, which the room has and the client doesn't hold: it's outside the client's interest, or of a hidden kind.`);
  }
  const kinds = new Set<Kind>();
  for (const w of s.side.worlds) for (const k of w.reads.kinds) kinds.add(k);
  const client = s.side.checked.client;
  for (const kind of kinds) {
    const held = new Set([...client.entities.all(kind)].map((e) => e.id));
    const lacking = (probe.before.ids.get(kind) ?? []).filter((id) => !held.has(id));
    if (lacking.length === 0) continue;
    causes.push(`the step iterated ${kind.name}, and the room's world has ${kind.name} ${lacking.join(", ")} that the client doesn't hold: outside its interest, or of a hidden kind.`);
  }
  return causes;
}

/** Fails when room code after the stepper changed a field the client's steps write, which mispredicts every tick it does. */
function checkAfterStep(s: Stepped, post: unknown[], after: RoomEntities, tick: number): void {
  const e = after.get(s.id) as unknown as Record<string, unknown> | undefined;
  if (!e) return;
  const kind = s.side.worlds[0].predicted!.kind;
  const wrote = new Set([...s.side.worlds[0].wrote, ...s.side.worlds[1].wrote]);
  const out: Difference[] = [];
  kind.fields.forEach((f, i) => {
    if (!wrote.has(f.name) || same(post[i], e[f.name])) return;
    out.push({ field: f.name, room: copy(e[f.name]), client: post[i] });
  });
  if (out.length === 0) return;
  throw new DeterminismError(tick, s.side.player, s.kind, s.id, out, [
    "room code after the stepper, such as onTick, changed fields the stepper writes, so the client's prediction differs from the room every tick it does. Move the change into the stepper; a respawn or teleport that the client can't predict, script the check around.",
  ]);
}
