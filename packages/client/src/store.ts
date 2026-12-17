import {
  applyPatches,
  coerce,
  encodeChanges,
  type Entity,
  type Kind,
  type Op,
  type Schema,
  type ValuesOf,
  type WritableOf,
  type Write,
} from "@irtio/protocol";
import { report } from "./error.js";

/** A plain copy of a client entity: its ID, its kind's name and its fields' current values. */
export type EntityJSON<K extends Kind<any> = Kind> = ValuesOf<K> & { id: number; kind: string };

/**
 * What client entities have besides their fields. The fields are accessors, so spread copies
 * only `id` and `kind`; `toJSON()` copies the fields too, and `JSON.stringify` uses it.
 */
export type Copyable<K extends Kind<any> = Kind> = {
  toJSON(): EntityJSON<K>;
};

/** An entity as a client sees it. Its fields are read-only; the room owns them. */
export type ClientEntity<K extends Kind<any> = Kind> = Readonly<Entity<K>> & Copyable<K>;

/** An entity the local player owns: its writable fields can be set, and the rest are read-only. */
export type OwnedEntity<K extends Kind<any> = Kind> = { readonly [N in Exclude<keyof ValuesOf<K>, WritableOf<K>>]: ValuesOf<K>[N] } & {
  -readonly [N in WritableOf<K>]: ValuesOf<K>[N];
} & { readonly id: number; readonly kind: K } & Copyable<K>;

interface Held {
  kindIndex: number;
  values: unknown[];
  object: ClientEntity;
  /** The player that owns it, or "" for the room. */
  owner: string;
}

const VALUES = Symbol("irt.values");
const STORE = Symbol("irt.store");

type ObjectClass = new (id: number, kind: Kind, values: unknown[], store: EntityStore) => ClientEntity;
const classes = new WeakMap<Kind, ObjectClass>();

function objectClass(kind: Kind): ObjectClass {
  let cls = classes.get(kind);
  if (cls) return cls;
  class ClientEntityObject {
    [VALUES]: unknown[];
    [STORE]: EntityStore;
    constructor(
      readonly id: number,
      readonly kind: Kind,
      values: unknown[],
      store: EntityStore,
    ) {
      this[VALUES] = values;
      this[STORE] = store;
    }
    toJSON() {
      const out: Record<string, unknown> = { id: this.id, kind: kind.name };
      kind.fields.forEach((f, i) => (out[f.name] = this[VALUES][i]));
      return out;
    }
  }
  kind.fields.forEach((f, i) => {
    Object.defineProperty(ClientEntityObject.prototype, f.name, {
      get(this: ClientEntityObject) {
        return this[VALUES][i];
      },
      set(this: ClientEntityObject, v: unknown) {
        this[STORE].write(this as unknown as ClientEntity, i, v);
      },
      enumerable: true,
    });
  });
  cls = ClientEntityObject as unknown as ObjectClass;
  classes.set(kind, cls);
  return cls;
}

/** Past this depth keepEqual keeps nothing, so deep nesting can't overflow a small stack. */
const KEEP_DEPTH = 64;

/**
 * `next` with each part structurally equal to the same part of `prev`, the whole included,
 * replaced by prev's object. `next` is a freshly decoded json value, so it may be changed.
 */
function keepEqual(prev: unknown, next: unknown, depth = 0): unknown {
  if (typeof prev !== "object" || prev === null || typeof next !== "object" || next === null || depth > KEEP_DEPTH) return next;
  if (Array.isArray(next)) {
    if (!Array.isArray(prev)) return next;
    let same = prev.length === next.length;
    for (let i = 0; i < next.length; i++) {
      next[i] = keepEqual(prev[i], next[i], depth + 1);
      same &&= next[i] === prev[i];
    }
    return same ? prev : next;
  }
  if (Array.isArray(prev)) return next;
  const p = prev as Record<string, unknown>;
  const n = next as Record<string, unknown>;
  const prevKeys = Object.keys(p);
  const keys = Object.keys(n);
  let same = prevKeys.length === keys.length;
  keys.forEach((k, i) => {
    if (!Object.hasOwn(p, k)) return void (same = false);
    const kept = keepEqual(p[k], n[k], depth + 1);
    // defineProperty, as an own "__proto__" key from JSON.parse would make assignment set the prototype.
    if (kept !== n[k]) Object.defineProperty(n, k, { value: kept });
    same &&= prevKeys[i] === k && kept === p[k];
  });
  return same ? prev : next;
}

export type EntityEvent =
  | { type: "enter"; entity: ClientEntity }
  | { type: "change"; entity: ClientEntity; changed: string[] }
  /** The room overruled the local player's writes to these fields. A change event for them comes first. */
  | { type: "correct"; entity: ClientEntity; changed: string[] }
  | { type: "owner"; entity: ClientEntity }
  | { type: "leave"; entity: ClientEntity };

type Listener = (e: ClientEntity, changed: string[]) => void;

/** The entities a client sees, updated a whole tick at a time. */
/** What an entity or presence callback takes besides `fn`: a signal that removes it when aborted, as `addEventListener` takes. */
export interface ListenOptions {
  signal?: AbortSignal;
}

/** Adds `fn` to `set` until the returned function is called or `signal` aborts. @internal */
export function listenUntil<F>(set: Set<F>, fn: F, signal: AbortSignal | undefined): () => void {
  if (signal?.aborted) return () => {};
  set.add(fn);
  const off = () => {
    set.delete(fn);
    signal?.removeEventListener("abort", off);
  };
  signal?.addEventListener("abort", off, { once: true });
  return off;
}

export class EntityStore {
  /** @internal The local player, set when the room welcomes the client. */
  player = "";
  private readonly byId = new Map<number, Held>();
  private readonly byKind = new Map<Kind, Set<ClientEntity>>();
  private readonly byKey = new Map<Kind, Map<string, ClientEntity>>();
  private readonly listeners = {
    enter: new Map<Kind, Set<Listener>>(),
    change: new Map<Kind, Set<Listener>>(),
    correct: new Map<Kind, Set<Listener>>(),
    owner: new Map<Kind, Set<Listener>>(),
    leave: new Map<Kind, Set<Listener>>(),
  };
  /**
   * Entities applied whose enter event hasn't been emitted yet, which a late onEnter leaves to that
   * event so it doesn't see them twice.
   */
  private readonly unannounced = new Set<ClientEntity>();
  /** Owner writes not yet sent, by entity ID and field index. */
  private readonly writes = new Map<number, Map<number, unknown>>();
  /**
   * The fields of sent write messages the room hasn't said it applied, by entity, with the
   * sequence of the last message that wrote each.
   */
  private sent = new Map<number, Map<number, number>>();
  /** The sequence of the last write message the room said it applied. */
  private applied = 0;
  /** The entities the last clear dropped, which a full state's json values are compared with. */
  private cleared: Map<number, Held> | undefined;

  /**
   * @internal `wrote` is called after each owner write, so the client can schedule sending it,
   * and `call` makes a call to the room.
   */
  constructor(
    /** @internal Set by a client given several schemas, at its first welcome, before any state. */
    public schema: Schema,
    private readonly wrote: () => void = () => {},
    private readonly call: (name: string, args: unknown) => Promise<unknown> = () => Promise.reject(new Error("a replay can't make calls")),
  ) {}

  /**
   * Spawns an entity in a native room, with `values` for any of its fields, and resolves with
   * it once it has arrived. The calls below are the native room's calls too;
   * each rejects with IrtError when the kind's rules refuse it, or in a room with room code.
   */
  async spawn<K extends Kind<any>>(kind: K, values: Partial<ValuesOf<K>> = {}): Promise<ClientEntity<K>> {
    const id = (await this.call("spawn", { kind: kind.name, values })) as number;
    return (this.get(id) as ClientEntity<K> | undefined) ?? new Promise((resolve) => {
      const off = this.onEnter(kind, (e) => e.id === id && (off(), resolve(e)));
    });
  }

  /** Asks to own an entity, which its kind's ownership mode grants or refuses. */
  async own(e: ClientEntity): Promise<void> {
    await this.call("own", e.id);
  }

  /** Gives an entity the local player owns to another player in the room. */
  async give(e: ClientEntity, player: string): Promise<void> {
    await this.call("give", { id: e.id, player });
  }

  /** Gives an entity the local player owns back to the room. */
  async release(e: ClientEntity): Promise<void> {
    await this.call("release", e.id);
  }

  /** Deletes an entity the local player owns. */
  async delete(e: ClientEntity): Promise<void> {
    await this.call("delete", e.id);
  }

  /**
   * The entity with an ID, or the entity of a kind with a key, as the kind's `key` field declares,
   * while it's in view. When two in view share a key, which only a native room allows, it's the
   * one that entered last, and its leaving leaves none found.
   */
  get(id: number): ClientEntity | undefined;
  get<K extends Kind<any>>(kind: K, key: string): ClientEntity<K> | undefined;
  get(idOrKind: number | Kind, key?: string): ClientEntity | undefined {
    if (typeof idOrKind === "number") return this.byId.get(idOrKind)?.object;
    if (idOrKind.key === undefined) throw new TypeError(`${idOrKind.name} declares no key; look its entities up by ID`);
    return this.byKey.get(idOrKind)?.get(key!);
  }

  *all<K extends Kind<any>>(kind: K): IterableIterator<Entity<K> & Copyable<K>> {
    const set = this.byKind.get(kind);
    if (set) yield* set as unknown as Set<Entity<K> & Copyable<K>>;
  }

  /** The entities of a kind the local player owns. Their writable fields can be set. */
  *mine<K extends Kind<any>>(kind: K): IterableIterator<OwnedEntity<K>> {
    const set = this.byKind.get(kind);
    if (!set || this.player === "") return;
    for (const e of set) if (this.byId.get(e.id)!.owner === this.player) yield e as unknown as OwnedEntity<K>;
  }

  /** The player that owns an entity, or undefined for the room. */
  ownerOf(e: ClientEntity): string | undefined {
    const owner = this.byId.get(e.id)?.owner;
    return owner === "" ? undefined : owner;
  }

  get count(): number {
    return this.byId.size;
  }

  /** @internal The IDs of every entity held, the shared and private state included. */
  ids(): IterableIterator<number> {
    return this.byId.keys();
  }

  /** @internal */
  kindOf(id: number): number | undefined {
    return this.byId.get(id)?.kindIndex;
  }

  /**
   * Calls `fn` for each entity of `kind` in view now, then each time one enters. Removing it, or
   * aborting `signal`, from inside `fn` stops the entities in view from being passed to it.
   */
  onEnter<K extends Kind<any>>(kind: K, fn: (e: ClientEntity<K>) => void, opts?: ListenOptions): () => void {
    const added = !this.listeners.enter.get(kind)?.has(fn as unknown as Listener);
    const off = this.listen("enter", kind, fn as unknown as Listener, opts);
    const set = this.listeners.enter.get(kind)!;
    if (!added) return off;
    for (const e of [...(this.byKind.get(kind) ?? [])]) {
      if (!set.has(fn as unknown as Listener)) break;
      if (!this.unannounced.has(e)) fn(e as ClientEntity<K>);
    }
    return off;
  }

  onChange<K extends Kind<any>>(kind: K, fn: (e: ClientEntity<K>, changed: (keyof ValuesOf<K> & string)[]) => void, opts?: ListenOptions): () => void {
    return this.listen("change", kind, fn as unknown as Listener, opts);
  }

  /** Calls `fn` when the room overrules the local player's writes, after onChange for the same fields. */
  onCorrect<K extends Kind<any>>(kind: K, fn: (e: OwnedEntity<K>, corrected: WritableOf<K>[]) => void, opts?: ListenOptions): () => void {
    return this.listen("correct", kind, fn as unknown as Listener, opts);
  }

  /** Calls `fn` when an entity's owner changes; read it with ownerOf. */
  onOwner<K extends Kind<any>>(kind: K, fn: (e: ClientEntity<K>) => void, opts?: ListenOptions): () => void {
    return this.listen("owner", kind, fn as unknown as Listener, opts);
  }

  onLeave<K extends Kind<any>>(kind: K, fn: (e: ClientEntity<K>) => void, opts?: ListenOptions): () => void {
    return this.listen("leave", kind, fn as unknown as Listener, opts);
  }

  private listen(type: keyof EntityStore["listeners"], kind: Kind, fn: Listener, opts?: ListenOptions): () => void {
    this.schema.indexOf(kind);
    let set = this.listeners[type].get(kind);
    if (!set) this.listeners[type].set(kind, (set = new Set()));
    return listenUntil(set, fn, opts?.signal);
  }

  /** @internal Sets a field from the game, which only the owner of a writable field may do. */
  write(e: ClientEntity, field: number, v: unknown): void {
    const kind = e.kind;
    const f = kind.fields[field]!;
    if (!f.writable) throw new TypeError(`${kind.name}.${f.name} is read-only on the client; the room owns it`);
    const held = this.byId.get(e.id);
    if (!held || held.object !== e) throw new Error(`${kind.name} ${e.id} has left this client's view and can't be written`);
    if (held.owner !== this.player) {
      throw new TypeError(`${kind.name}.${f.name} can only be written by the entity's owner, which is ${held.owner === "" ? "the room" : `player ${held.owner}`}`);
    }
    const value = coerce(f.type, v, `${kind.name}.${f.name}`, f.max);
    held.values[field] = value instanceof Uint8Array ? value.slice() : value;
    let pending = this.writes.get(e.id);
    if (!pending) this.writes.set(e.id, (pending = new Map()));
    pending.set(field, held.values[field]);
    this.wrote();
  }

  /** @internal Takes the owner writes not yet sent, each with the entity's written fields. */
  takeWrites(): (Write & { fields: number[] })[] {
    const out: (Write & { fields: number[] })[] = [];
    for (const [id, fields] of this.writes) {
      const kind = this.byId.get(id)!.object.kind;
      out.push({ id, changes: encodeChanges(kind, [...fields].map(([field, value]) => ({ field, value }))), fields: [...fields.keys()] });
    }
    this.writes.clear();
    return out;
  }

  /** @internal A new connection starts from nothing sent. */
  resetWrites(): void {
    this.sent = new Map();
    this.applied = 0;
  }

  /** @internal The room was sent `writes` in write message `seq`. */
  sentWrites(seq: number, writes: readonly { id: number; fields: readonly number[] }[]): void {
    for (const w of writes) {
      let fields = this.sent.get(w.id);
      if (!fields) this.sent.set(w.id, (fields = new Map()));
      for (const f of w.fields) fields.set(f, seq);
    }
  }

  /** @internal The room applied every write message up to `seq`. */
  wroteUpTo(seq: number): void {
    if (seq <= this.applied) return;
    this.applied = seq;
    for (const [id, fields] of this.sent) {
      for (const [f, s] of fields) if (s <= seq) fields.delete(f);
      if (fields.size === 0) this.sent.delete(id);
    }
  }

  /** @internal Applies one tick's ops and returns the events they caused, in order. */
  apply(ops: readonly Op[], reset: boolean): EntityEvent[] {
    const events: EntityEvent[] = [];
    if (reset) events.push(...this.clear());
    for (const op of ops) {
      if (op.op === "event" || op.op === "spawn" || op.op === "held") continue;
      if (op.op === "enter") {
        const old = this.byId.get(op.id);
        const prev = old ?? this.cleared?.get(op.id);
        if (old) {
          this.byKind.get(old.object.kind)!.delete(old.object);
          this.unindexKey(old);
          this.writes.delete(op.id);
          events.push({ type: "leave", entity: old.object });
        }
        const kind = this.schema.kind(op.kind);
        const values = [...op.values];
        // An entity sent again by a full update or a resume brings every field, so a json value
        // that didn't change keeps its object, which a game may use as a memo or React dependency.
        if (prev?.object.kind === kind) kind.fields.forEach((f, i) => f.type === "json" && (values[i] = keepEqual(prev.values[i], values[i])));
        const object = new (objectClass(kind))(op.id, kind, values, this);
        const held = { kindIndex: op.kind, values, object, owner: op.owner };
        this.byId.set(op.id, held);
        let set = this.byKind.get(kind);
        if (!set) this.byKind.set(kind, (set = new Set()));
        set.add(object);
        this.indexKey(held);
        this.unannounced.add(object);
        events.push({ type: "enter", entity: object });
      } else if (op.op === "leave") {
        const held = this.byId.get(op.id);
        if (!held) continue;
        this.byId.delete(op.id);
        this.byKind.get(held.object.kind)!.delete(held.object);
        this.unindexKey(held);
        this.writes.delete(op.id);
        events.push({ type: "leave", entity: held.object });
      } else if (op.op === "owner") {
        const held = this.byId.get(op.id);
        if (!held || held.owner === op.owner) continue;
        held.owner = op.owner;
        if (op.owner !== this.player) this.writes.delete(op.id);
        events.push({ type: "owner", entity: held.object });
      } else {
        const held = this.byId.get(op.id);
        if (!held) continue;
        const kind = held.object.kind;
        const correct = op.op === "correct";
        // The owner's copy of a writable field is newer than the room's; only a correction overwrites it.
        const mine = !correct && held.owner !== "" && held.owner === this.player;
        const changed: string[] = [];
        for (const c of op.changes) {
          const f = kind.fields[c.field]!;
          if (mine && f.writable) continue;
          // The room corrected the field before it applied a write of it on its way, or one not
          // sent yet: that write is newer, and the room corrects it in turn if it refuses it.
          if (correct && (this.sent.get(op.id)?.has(c.field) || this.writes.get(op.id)?.has(c.field))) continue;
          // A room built without the key, which hashes the same, can change it.
          const rekey = f.name === kind.key;
          if (rekey) this.unindexKey(held);
          const prev = f.type === "json" ? this.cleared?.get(op.id) : undefined;
          held.values[c.field] = "patches" in c ? applyPatches(held.values[c.field] as Uint8Array, c.patches) : prev?.object.kind === kind ? keepEqual(prev.values[c.field], c.value) : c.value;
          if (rekey) this.indexKey(held);
          if (correct) this.writes.get(op.id)?.delete(c.field);
          changed.push(f.name);
        }
        if (changed.length === 0) continue;
        events.push({ type: "change", entity: held.object, changed });
        if (correct) events.push({ type: "correct", entity: held.object, changed });
      }
    }
    if (reset) this.cleared = undefined;
    return events;
  }

  /**
   * @internal Drops every entity and unsent owner write, returning the entities' leave events.
   * Entities applied after keep the json values of those dropped that are equal, until an apply
   * with `reset` or forgetCleared().
   */
  clear(): EntityEvent[] {
    const events: EntityEvent[] = [...this.byId.values()].map((h) => ({ type: "leave" as const, entity: h.object }));
    this.cleared = new Map(this.byId);
    this.byId.clear();
    this.byKind.clear();
    this.byKey.clear();
    this.writes.clear();
    this.unannounced.clear();
    return events;
  }

  /** @internal Ends what clear() keeps for the entities applied after it. */
  forgetCleared(): void {
    this.cleared = undefined;
  }

  private indexKey(held: Held): void {
    const kind = held.object.kind;
    if (kind.key === undefined) return;
    let keys = this.byKey.get(kind);
    if (!keys) this.byKey.set(kind, (keys = new Map()));
    keys.set(held.values[kind.fieldIndex.get(kind.key)!] as string, held.object);
  }

  private unindexKey(held: Held): void {
    const kind = held.object.kind;
    if (kind.key === undefined) return;
    const keys = this.byKey.get(kind)!;
    const key = held.values[kind.fieldIndex.get(kind.key)!] as string;
    if (keys.get(key) === held.object) keys.delete(key);
  }

  /** @internal */
  emit(events: readonly EntityEvent[]): void {
    for (const e of events) {
      if (e.type === "enter") this.unannounced.delete(e.entity);
      const set = this.listeners[e.type].get(e.entity.kind);
      if (!set) continue;
      for (const fn of [...set]) {
        try {
          fn(e.entity, e.type === "change" || e.type === "correct" ? e.changed : []);
        } catch (err) {
          report(err);
        }
      }
    }
  }
}
