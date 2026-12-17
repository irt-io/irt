import {
  coerce,
  defaultValue,
  encodedSize,
  type Entity,
  FIRST_ENTITY_ID,
  FIRST_PROVISIONAL_ID,
  type FieldChange,
  type Kind,
  MAX_BYTES_FIELD,
  MAX_ENTITY,
  MAX_SPAWNS,
  type Patch,
  PRESENCE,
  type Quat,
  refuseWrite,
  SHARED_ID,
  type ValuesOf,
  type World,
  type WorldEntity,
} from "@irtio/protocol";

/**
 * The highest entity ID a room gives or takes. The protocol defines IDs as u32s, and those above
 * this are kept for clients' predicted spawns.
 */
export const MAX_ENTITY_ID = FIRST_PROVISIONAL_ID - 1;

/** An entity in a room. Setting a field records the change for the next state update. */
export type RoomEntity<K extends Kind<any> = Kind> = WorldEntity<K>;

export interface Tracker {
  dirty(rec: Rec): void;
  /**
   * The record's values are about to encode to `bytes`, from its `size`. Throws a RangeError,
   * before anything changes, when that would grow room state past its limit.
   */
  resize(rec: Rec, bytes: number, what: string, field: string): void;
  /** Throws a RangeError when growing room state by `bytes` would take it past its limit. */
  fits(bytes: number, what: string): void;
}

/** About the bytes a base holds for an entity beyond its values: its kind, ID and owner. */
export function entityOverhead(id: number, owner: string | undefined): number {
  return 2 + (id < 1 << 14 ? 2 : id < 1 << 21 ? 3 : 5) + 1 + (owner?.length ?? 0);
}

/** About the bytes a base holds for a player's private state beyond its values. */
export function privateOverhead(player: string): number {
  return 1 + player.length + 8;
}

/** The longest player ID an owner may be. */
export const MAX_PLAYER_ID = 256;

const REC = Symbol("irt.rec");

/** The room's record of one entity, shared state or private state. */
export class Rec {
  readonly changes = new Map<number, true | Patch[]>();
  readonly object: RoomEntity;
  private readonly jsonText = new Map<number, string>();
  deleted = false;
  /** The player that owns it, or undefined for the room. Private state is owned by its player. */
  owner: string | undefined;
  /**
   * While a player owns it, the values the owner's copy holds: what the owner last wrote or was
   * last corrected to. Only writable fields are read.
   */
  ownerCopy: unknown[] | undefined;
  /** When the room last applied an owner's writes to it, and the ID of the connection they came from. */
  lastWrite: { at: number; by: number } | undefined;
  /** The tick the room last sent it changed, created or re-owned, for resuming connections. */
  changedAt = 0;
  /**
   * The update that carried its latest change of owner, or its enter: a write its owner's client
   * sent before applying that update is stale.
   */
  ownerAt = 0;
  /** The owner as of `ownerAt`. */
  flushedOwner: string | undefined;
  /** Its values' encoded bytes as of its last write to a bytes, string or json field. */
  size: number;

  constructor(
    readonly id: number,
    readonly kindIndex: number,
    readonly kind: Kind,
    readonly values: unknown[],
    private readonly tracker: Tracker,
    /** The player whose private state this is. */
    readonly privateTo?: string,
  ) {
    this.owner = privateTo;
    this.size = encodedSize(kind, values);
    this.object = new (entityClass(kind))(this);
    kind.fields.forEach((f, i) => f.type === "json" && this.jsonText.set(i, JSON.stringify(values[i] ?? null)));
  }

  private where(field: number): string {
    return `${this.kind.name}.${this.kind.fields[field]!.name}`;
  }

  set(field: number, v: unknown): void {
    this.writable();
    const f = this.kind.fields[field]!;
    if (f.name === this.kind.key) throw new TypeError(`${this.where(field)} is the kind's key, which is fixed for the entity's life; delete the entity and create another`);
    let next: unknown;
    try {
      next = coerce(f.type, v, this.where(field), f.max);
    } catch (e) {
      refuseWrite(this.kind, field, e, "it keeps its value");
      return;
    }
    const cur = this.values[field];
    if (f.type === "bytes") {
      if (sameBytes(cur as Uint8Array, next as Uint8Array)) return;
      next = (next as Uint8Array).slice();
    } else if (f.type === "json") {
      // Compared with the text last set, not the held value, which the room may have mutated in place.
      if (JSON.stringify(next) === this.jsonText.get(field)) return;
    } else if (f.type === "quat" ? sameQuat(cur as Quat, next as Quat) : Object.is(cur, next)) {
      return;
    }
    if (f.type === "bytes" || f.type === "string" || f.type === "json") {
      const values = this.values.slice();
      values[field] = next;
      const n = checkSize(this.kind, values, `${this.kind.name} ${this.id}`, this.kind.fields[field]!.name);
      this.tracker.resize(this, n, `${this.kind.name} ${this.id}`, this.kind.fields[field]!.name);
    }
    this.values[field] = next;
    if (f.type === "json") this.jsonText.set(field, JSON.stringify(next));
    this.changes.set(field, true);
    this.tracker.dirty(this);
  }

  patch(name: string, offset: number, bytes: Uint8Array): void {
    this.writable();
    const field = this.kind.fieldIndex.get(name);
    if (field === undefined || this.kind.fields[field]!.type !== "bytes") {
      throw new TypeError(`${this.kind.name}.${name} isn't a bytes field`);
    }
    if (!(bytes instanceof Uint8Array)) throw new TypeError(`patch of ${this.where(field)} needs a Uint8Array`);
    if (!Number.isInteger(offset) || offset < 0 || offset + bytes.length > MAX_BYTES_FIELD) {
      throw new RangeError(`patch of ${this.where(field)} at ${offset} with ${bytes.length} bytes is outside 0 to ${MAX_BYTES_FIELD}`);
    }
    let cur = this.values[field] as Uint8Array;
    if (offset + bytes.length <= cur.length && sameBytes(cur.subarray(offset, offset + bytes.length), bytes)) return;
    if (offset + bytes.length > cur.length) {
      const values = this.values.slice();
      values[field] = new Uint8Array(offset + bytes.length);
      const n = checkSize(this.kind, values, `${this.kind.name} ${this.id}`, name);
      this.tracker.resize(this, n, `${this.kind.name} ${this.id}`, name);
      const grown = new Uint8Array(offset + bytes.length);
      grown.set(cur);
      cur = grown;
      this.values[field] = cur;
    }
    cur.set(bytes, offset);
    const pending = this.changes.get(field);
    if (pending !== true) {
      const list = pending ?? [];
      list.push({ offset, bytes: bytes.slice() });
      const size = list.reduce((n, p) => n + p.bytes.length, 0);
      this.changes.set(field, size * 2 >= cur.length ? true : list);
    }
    this.tracker.dirty(this);
  }

  /**
   * Throws as `set` would for the whole of a write of several fields, before any of them
   * changes, so a write that doesn't fit is refused entire.
   */
  checkWrite(fields: readonly (readonly [number, unknown])[]): void {
    const values = this.values.slice();
    for (const [i, v] of fields) values[i] = v;
    const n = checkSize(this.kind, values, `${this.kind.name} ${this.id}`, "its fields");
    this.tracker.fits(n - this.size, `${this.kind.name} ${this.id}: writing its fields`);
  }

  private writable(): void {
    if (this.deleted) throw new Error(`${this.kind.name} ${this.id} was deleted and can't be written`);
  }

  fieldChanges(): FieldChange[] {
    const out: FieldChange[] = [];
    for (const [field, c] of this.changes) {
      out.push(c === true ? { field, value: this.values[field] } : { field, patches: c });
    }
    return out;
  }
}

/** The entity's encoded bytes, which throws when they're more than one entity holds. */
function checkSize(kind: Kind, values: unknown[], what: string, field: string): number {
  const n = encodedSize(kind, values);
  if (n > MAX_ENTITY) {
    throw new RangeError(
      `${what}: writing ${field} makes the entity ${n} bytes encoded; an entity must fit in ${MAX_ENTITY} bytes ` +
        "so it can enter a view in one state update part. Split its data across several entities.",
    );
  }
  return n;
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameQuat(a: Quat, b: Quat): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z && a.w === b.w;
}

type EntityClass = new (rec: Rec) => RoomEntity;
const classes = new WeakMap<Kind, EntityClass>();

function entityClass(kind: Kind): EntityClass {
  let cls = classes.get(kind);
  if (cls) return cls;
  class RoomEntityObject {
    [REC]: Rec;
    constructor(rec: Rec) {
      this[REC] = rec;
    }
    get id() {
      return this[REC].id;
    }
    get kind() {
      return this[REC].kind;
    }
    patch(field: string, offset: number, bytes: Uint8Array) {
      this[REC].patch(field, offset, bytes);
    }
    toJSON() {
      const out: Record<string, unknown> = { id: this[REC].id, kind: kind.name };
      kind.fields.forEach((f, i) => (out[f.name] = this[REC].values[i]));
      return out;
    }
  }
  kind.fields.forEach((f, i) => {
    Object.defineProperty(RoomEntityObject.prototype, f.name, {
      get(this: RoomEntityObject) {
        return this[REC].values[i];
      },
      set(this: RoomEntityObject, v: unknown) {
        this[REC].set(i, v);
      },
      enumerable: true,
    });
  });
  cls = RoomEntityObject as unknown as EntityClass;
  classes.set(kind, cls);
  return cls;
}

export function recOf(e: Entity): Rec {
  const rec = (e as unknown as { [REC]?: Rec })[REC];
  if (!rec) throw new TypeError("not an entity of this room");
  return rec;
}

/**
 * Fills in defaults and checks types for a new entity's values. A value a field can't hold
 * throws, or with `refuse`, for values room code wrote, is logged and left at its default.
 */
export function initialValues(kind: Kind, values: Record<string, unknown> | undefined, refuse = false): unknown[] {
  if (values) {
    for (const name of Object.keys(values)) {
      if (!kind.fieldIndex.has(name)) throw new TypeError(`${kind.name} has no field ${JSON.stringify(name)}`);
    }
  }
  const out = kind.fields.map((f, i) => {
    const v = values?.[f.name];
    if (v === undefined) return defaultValue(f);
    let c: unknown;
    try {
      c = coerce(f.type, v, `${kind.name}.${f.name}`, f.max);
    } catch (e) {
      if (!refuse) throw e;
      refuseWrite(kind, i, e, "it starts with its default value");
      return defaultValue(f);
    }
    return f.type === "bytes" ? (c as Uint8Array).slice() : c;
  });
  checkSize(kind, out, `new ${kind.name}`, "its fields");
  return out;
}

export interface EntityEvents {
  created(rec: Rec): void;
  deleted(rec: Rec): void;
  /** `before` is the owner it had. */
  ownerChanged(rec: Rec, before: string | undefined): void;
  /** An entity is about to be created with this ID; presence holding it moves to another. */
  claimed(id: number): void;
}

/** Checks a player ID given as an owner. */
export function checkOwner(kind: Kind, owner: string, what: string): void {
  if (kind.hidden) throw new Error(`${what}: ${kind.name} is hidden, so no player sees its entities, and only the room can own them`);
  if (typeof owner !== "string" || owner === "" || owner.length > MAX_PLAYER_ID) {
    throw new TypeError(`${what}: the owner must be a player ID, a non-empty string of at most ${MAX_PLAYER_ID} characters`);
  }
}

const EMPTY: ReadonlySet<Rec> = new Set();

/** The room's step as `create` needs it: the players with an input, and where its creations go. */
export interface Stepping {
  inputs: ReadonlyMap<string, unknown>;
  /** The step made `rec` from the input of `by`, the `n`-th of its kind by that input, from 0. */
  created(rec: Rec, by: string, n: number): void;
}

/** One input's creations in a step: how many of each kind, and of all kinds. */
type Made = { kinds: Map<Kind, number>; total: number };

/** The entities of a room, read and written in place by hooks and steppers. */
export class Entities implements World {
  private readonly byId = new Map<number, Rec>();
  private readonly byKind = new Map<Kind, Set<Rec>>();
  private readonly byOwner = new Map<string, Set<Rec>>();
  private readonly byKey = new Map<Kind, Map<string, Rec>>();
  nextId: number;
  /** @internal The room's shared state, which `get` and `all` include, as the World contract says. */
  shared: () => Rec | undefined = () => undefined;
  /** @internal Takes a stepper's events while the room runs its step; undefined outside it. */
  emitted: ((event: Kind, values: unknown[], by: string) => void) | undefined;
  /** The room's step while it runs; undefined outside it. */
  private stepping: Stepping | undefined;
  /** This step's creations, by the player whose input made them. */
  private readonly made = new Map<string, Made>();

  /** @internal */
  constructor(
    private readonly kindIndex: (kind: Kind) => number,
    private readonly tracker: Tracker & EntityEvents,
    firstId: number,
  ) {
    this.nextId = firstId;
  }

  /** @internal Starts or ends the room's step, whose creations need `by`. */
  step(stepping: Stepping | undefined): void {
    this.stepping = stepping;
    this.made.clear();
  }

  /**
   * Creates an entity. Without `id` it gets the next automatic ID, which is above every ID the
   * room has used. An explicit `id` is a u32 from 2 to MAX_ENTITY_ID that no live entity has; any
   * other throws. With `owner`, a player owns it from the start. For a kind with a key, the key
   * must be set, not empty, and not held by a live entity of the kind; otherwise it throws.
   *
   * In a stepper's step, `by` is the player whose input made it, which must be in the step's
   * inputs, and `id` and hidden kinds are refused, since a client's prediction makes the same
   * entity; see `World.create`. Outside a step, `by` is refused.
   */
  create<K extends Kind<any>>(kind: K, values?: Partial<ValuesOf<K>>, opts?: { id?: number; owner?: string; by?: string }): RoomEntity<K> {
    const index = this.kindIndex(kind);
    if (index < 2) throw new Error(`${kind.name} is the room's shared or private state kind, not an entity kind`);
    if (kind.name === PRESENCE.name) throw new Error(`${kind.name} is the built-in presence kind; set a player's presence with room.presence.set`);
    if (opts?.owner !== undefined) checkOwner(kind, opts.owner, `new ${kind.name}`);
    const made = this.stepping ? this.stepMade(kind, opts) : undefined;
    if (!this.stepping && opts?.by !== undefined) {
      throw new Error(`new ${kind.name}: by is for a stepper's step, whose creations a client predicts; leave it out in room code`);
    }
    const id = opts?.id;
    if (id !== undefined) {
      if (!Number.isInteger(id) || id < FIRST_ENTITY_ID || id > MAX_ENTITY_ID) {
        throw new RangeError(
          `new ${kind.name}: id is ${id}; it must be an integer from ${FIRST_ENTITY_ID} to ${MAX_ENTITY_ID}, since 0 and 1 are the shared and private state and IDs from ${FIRST_PROVISIONAL_ID} are kept for clients' predicted spawns`,
        );
      }
      const live = this.byId.get(id);
      if (live) throw new Error(`new ${kind.name}: id ${id} is taken by a live ${live.kind.name}; delete it first or pick another ID`);
    }
    const initial = initialValues(kind, values as Record<string, unknown>, true);
    if (kind.key !== undefined) {
      const key = initial[kind.fieldIndex.get(kind.key)!] as string;
      if (key === "") throw new Error(`new ${kind.name}: ${kind.key} is its key, so it must be set to a non-empty string`);
      const live = this.byKey.get(kind)?.get(key);
      if (live) throw new Error(`new ${kind.name}: key ${JSON.stringify(key)} is taken by live ${kind.name} ${live.id}; delete it first or pick another key`);
    }
    if (id === undefined && this.nextId > MAX_ENTITY_ID) {
      throw new RangeError(`new ${kind.name}: the room has used every automatic ID up to ${MAX_ENTITY_ID}; give the explicit id of a deleted entity`);
    }
    this.tracker.fits(encodedSize(kind, initial) + entityOverhead(id ?? this.nextId, opts?.owner), `new ${kind.name}`);
    const rec = new Rec(id ?? this.nextId++, index, kind, initial, this.tracker);
    this.tracker.claimed(rec.id);
    rec.owner = opts?.owner;
    this.insert(rec);
    this.tracker.created(rec);
    if (made) {
      const n = made.kinds.get(kind) ?? 0;
      made.kinds.set(kind, n + 1);
      made.total++;
      this.stepping!.created(rec, opts!.by!, n);
    }
    return rec.object as RoomEntity<K>;
  }

  /** Checks a creation in the step as a client's prediction checks it; the input's count of creations so far. */
  private stepMade(kind: Kind, opts: { id?: number; by?: string } | undefined): Made {
    const what = `new ${kind.name} in a step`;
    const by = opts?.by;
    if (typeof by !== "string" || !this.stepping!.inputs.has(by)) {
      const which = by === undefined ? "it's missing" : `${JSON.stringify(by)} has no input this tick`;
      throw new Error(`${what}: by must be the player whose input made it, one of the step's inputs, and ${which}. Create what no input makes, such as from a timer, in onTick`);
    }
    if (opts?.id !== undefined) throw new Error(`${what}: id can't be given, since a client's prediction couldn't make the same; leave it out`);
    if (kind.hidden) throw new Error(`${what}: ${kind.name} is hidden, so no client could predict it; create it in onTick`);
    let made = this.made.get(by);
    if (!made) this.made.set(by, (made = { kinds: new Map(), total: 0 }));
    if (made.total >= MAX_SPAWNS) throw new Error(`${what}: ${JSON.stringify(by)}'s input already made ${MAX_SPAWNS} entities this step, the most one input may`);
    return made;
  }

  /** @internal Throws, having inserted nothing, when the entity's key is empty or a live entity holds it. */
  insert(rec: Rec): void {
    const key = rec.kind.key;
    if (key !== undefined) {
      const value = rec.values[rec.kind.fieldIndex.get(key)!] as string;
      let keys = this.byKey.get(rec.kind);
      const live = keys?.get(value);
      if (value === "") throw new Error(`${rec.kind.name} ${rec.id} has an empty key; ${rec.kind.name}.${key} must be a non-empty string`);
      if (live) throw new Error(`${rec.kind.name} ${live.id} and ${rec.id} both have the key ${JSON.stringify(value)}; no two live entities of a kind can share one`);
      if (!keys) this.byKey.set(rec.kind, (keys = new Map()));
      keys.set(value, rec);
    }
    this.byId.set(rec.id, rec);
    let set = this.byKind.get(rec.kind);
    if (!set) this.byKind.set(rec.kind, (set = new Set()));
    set.add(rec);
    if (rec.owner !== undefined) this.indexOwner(rec);
    // An entity restored in the range kept for predicted spawns, which only an explicit ID from
    // before the range was kept could have made, doesn't take the automatic IDs into it.
    if (rec.id >= this.nextId && rec.id <= MAX_ENTITY_ID) this.nextId = rec.id + 1;
  }

  /** Emits an event for player `by`, from a stepper only; see `World.emit`. */
  emit<K extends Kind<any>>(event: K, values: Partial<ValuesOf<K>>, opts: { by: string }): void {
    if (!this.emitted) throw new Error(`emit ${event.name}: events are for steppers; to tell a player something from room code, send a message`);
    if (typeof opts?.by !== "string" || opts.by === "") throw new TypeError(`emit ${event.name}: by must be the player ID the event is for`);
    this.emitted(event, initialValues(event, values as Record<string, unknown>, true), opts.by);
  }

  delete(e: Entity): void {
    const rec = recOf(e);
    if (rec.deleted || this.byId.get(rec.id) !== rec) return;
    rec.deleted = true;
    this.byId.delete(rec.id);
    this.byKind.get(rec.kind)!.delete(rec);
    this.unindexOwner(rec);
    if (rec.kind.key !== undefined) {
      const keys = this.byKey.get(rec.kind)!;
      const value = rec.values[rec.kind.fieldIndex.get(rec.kind.key)!] as string;
      if (keys.get(value) === rec) keys.delete(value);
    }
    this.tracker.deleted(rec);
  }

  /** Gives an entity to a player, or back to the room with undefined. */
  setOwner(e: Entity, owner: string | undefined): void {
    const rec = this.liveRec(e, "setOwner");
    if (owner !== undefined) checkOwner(rec.kind, owner, `setOwner of ${rec.kind.name} ${rec.id}`);
    if (rec.owner === owner) return;
    const before = rec.owner;
    this.unindexOwner(rec);
    rec.owner = owner;
    if (owner !== undefined) this.indexOwner(rec);
    this.tracker.ownerChanged(rec, before);
  }

  /** The player that owns an entity, or undefined for the room. */
  ownerOf(e: Entity): string | undefined {
    return this.liveRec(e, "ownerOf").owner;
  }

  /** The entities of a kind a player owns. */
  *ownedBy<K extends Kind<any>>(player: string, kind: K): IterableIterator<RoomEntity<K>> {
    const set = this.byOwner.get(player);
    if (!set) return;
    for (const rec of set) if (rec.kind === kind) yield rec.object as RoomEntity<K>;
  }

  /** @internal */
  owned(player: string): ReadonlySet<Rec> {
    return this.byOwner.get(player) ?? EMPTY;
  }

  private liveRec(e: Entity, what: string): Rec {
    const rec = recOf(e);
    if (rec.deleted || this.byId.get(rec.id) !== rec) throw new Error(`${what}: ${rec.kind.name} ${rec.id} isn't a live entity of this room`);
    return rec;
  }

  private indexOwner(rec: Rec): void {
    let set = this.byOwner.get(rec.owner!);
    if (!set) this.byOwner.set(rec.owner!, (set = new Set()));
    set.add(rec);
  }

  private unindexOwner(rec: Rec): void {
    if (rec.owner === undefined) return;
    const set = this.byOwner.get(rec.owner);
    set?.delete(rec);
    if (set?.size === 0) this.byOwner.delete(rec.owner);
  }

  /** The entity with an ID, or the live entity of a kind with a key, as the kind's `key` field declares. */
  get(id: number): RoomEntity | undefined;
  get<K extends Kind<any>>(kind: K, key: string): RoomEntity<K> | undefined;
  get(idOrKind: number | Kind, key?: string): RoomEntity | undefined {
    if (typeof idOrKind !== "number") {
      if (idOrKind.key === undefined) throw new TypeError(`${idOrKind.name} declares no key; look its entities up by ID`);
      return this.byKey.get(idOrKind)?.get(key!)?.object;
    }
    if (idOrKind === SHARED_ID) return this.shared()?.object;
    return this.byId.get(idOrKind)?.object;
  }

  /** @internal */
  rec(id: number): Rec | undefined {
    return this.byId.get(id);
  }

  *all<K extends Kind<any>>(kind: K): IterableIterator<RoomEntity<K>> {
    const shared = this.shared();
    if (shared && shared.kind === kind) yield shared.object as RoomEntity<K>;
    const set = this.byKind.get(kind);
    if (!set) return;
    for (const rec of set) yield rec.object as RoomEntity<K>;
  }

  /** @internal */
  ofKind(kind: Kind): ReadonlySet<Rec> {
    return this.byKind.get(kind) ?? EMPTY;
  }

  get count(): number {
    return this.byId.size;
  }

  /** @internal */
  recs(): IterableIterator<Rec> {
    return this.byId.values();
  }
}
