import type { Kind } from "@irtio/protocol";
import type { RoomEntity } from "./entities.js";
import type { Connection, HookContext, Room } from "./room.js";

export type InterestKey = string | number;

// Method-shaped, so its parameters compare bivariantly, as an interface method's do.
type KeyFunction<R, K, T = RoomEntity> = { keysOf(entity: T, context: HookContext<R>): Iterable<K> }["keysOf"];

/**
 * The keys of an entity: one function for every entity, or a function for each entity kind of E
 * by kind name, given that kind's entities. An entity of a kind left out of the map has no keys.
 * The map's functions are called with `this` undefined. Entity kinds the type system doesn't know,
 * or whose names it doesn't, take functions by any name, and a schema without entity kinds takes
 * none.
 */
export type KeysOf<R, E extends Kind<any>, K> =
  | KeyFunction<R, K>
  | ([Kind] extends [E]
      ? KeysByAnyKind<R, K>
      : [E] extends [never]
        ? { [name: string]: never }
        : string extends NonNullable<E["_name"]>
          ? KeysByAnyKind<R, K>
          : { [T in E as NonNullable<T["_name"]>]?: KeyFunction<R, K, RoomEntity<T>> });

type KeysByAnyKind<R, K> = { [name: string]: KeyFunction<R, K, RoomEntity<any>> | undefined };

/** Whether a `keysOf` is the map form; anything else is called as one function. */
export function isKeysMap(keysOf: unknown): keysOf is Record<string, unknown> {
  return typeof keysOf === "object" && keysOf !== null && !Array.isArray(keysOf);
}

const NO_KEYS: readonly never[] = Object.freeze([]);

/**
 * Makes one function of a `keysOf`, looking up the map form's function by the entity's kind name.
 * Any other `keysOf` is read from `owner` at each call and called on it, as rooms built before the
 * map form expect: one that replaces its `keysOf` keeps working, and one without fails at the call.
 */
export function keysFunction<K>(owner: { keysOf: KeysOf<any, any, K> }): (entity: RoomEntity, context: HookContext<any>) => Iterable<K> {
  const keysOf = owner.keysOf;
  if (!isKeysMap(keysOf)) {
    const one = owner as { keysOf: KeyFunction<any, K> };
    return (entity, context) => one.keysOf(entity, context);
  }
  const byName = new Map(Object.entries(keysOf as Record<string, KeyFunction<any, K> | undefined>));
  return (entity, context) => {
    const f = byName.get(entity.kind.name);
    return f ? f(entity, context) : NO_KEYS;
  };
}

/**
 * Decides which entities each connection sees: a connection sees an entity when they share a key.
 * Every function takes what it is asked about first and the hook context last, as hooks do.
 */
export interface Interest<R = Room<any, any, any>, E extends Kind<any> = any> {
  keysOf: KeysOf<R, E, InterestKey>;
  subscriptionsOf(connection: Connection, context: HookContext<R>): Iterable<InterestKey>;
  /**
   * Narrows what a connection sees: an entity that shares a key with it is seen only when this
   * returns true. Runs each tick for every such pair, before `limit`.
   */
  sees?(connection: Connection, entity: RoomEntity, context: HookContext<R>): boolean;
  /**
   * Caps the entities a connection sees at the `max` with the highest priority. A visible entity
   * stays until it ranks below `max` plus 10%.
   */
  limit?: { max: number; priority(connection: Connection, entity: RoomEntity, context: HookContext<R>): number };
}

export const MAX_KEYS = 4096;
export const MAX_VISIBLE = 16_384;

/**
 * @internal The `cap` entities of a view over MAX_VISIBLE that a connection is sent: those `owned`
 * holds for first, then the lowest IDs, which entities made earlier have.
 */
export function underCap<T extends { id: number }>(view: Iterable<T>, cap: number, owned: (entity: T) => boolean): Set<T> {
  const mine: T[] = [];
  const others: T[] = [];
  for (const entity of view) (owned(entity) ? mine : others).push(entity);
  const kept = new Set(lowest(mine, cap));
  for (const entity of lowest(others, cap - kept.size)) kept.add(entity);
  return kept;
}

/** The `n` of `entities` with the lowest IDs, which are distinct, found without sorting them all. */
function lowest<T extends { id: number }>(entities: T[], n: number): T[] {
  if (n <= 0) return [];
  if (n >= entities.length) return entities;
  const ids = entities.map((e) => e.id);
  // Quickselect: afterwards ids[n - 1] is the nth lowest.
  const want = n - 1;
  let lo = 0;
  let hi = ids.length - 1;
  while (lo < hi) {
    const pivot = ids[(lo + hi) >> 1]!;
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (ids[i]! < pivot) i++;
      while (ids[j]! > pivot) j--;
      if (i <= j) {
        [ids[i], ids[j]] = [ids[j]!, ids[i]!];
        i++;
        j--;
      }
    }
    if (want <= j) hi = j;
    else if (want >= i) lo = i;
    else break;
  }
  const last = ids[want]!;
  return entities.filter((e) => e.id <= last);
}

/** The key grid gives entities without a position; every grid subscription includes it. */
export const EVERYWHERE = "*";

/**
 * The interest key of a grid cell, as `grid` assigns it: the cell coordinates joined by commas,
 * such as "3,-1" or "3,-1,0", where a cell coordinate is `Math.floor(position / cellSize)`.
 */
export function cellKey(...cell: number[]): string {
  return cell.join(",");
}

export type Position = readonly [x: number, y: number, z?: number];

export type GridOptions<R = Room<any, any, any>> = {
  cellSize: number;
  dims: "xy" | "xz" | "xyz";
  position?: (entity: RoomEntity, context: HookContext<R>) => Position | undefined;
  around(connection: Connection, context: HookContext<R>): RoomEntity | Position | undefined;
  /** Starts every key the grid gives, EVERYWHERE included, so two grids' keys never meet. */
  prefix?: string;
  /** The kinds the grid places. Entities of other kinds get no key from it, and its `sees` passes them. */
  kinds?: readonly Kind<any>[];
} & ({ radius: number; range?: undefined } | { range: number; radius?: undefined });

/** Keys from one function, subscriptions and an optional `sees`: what `grid` returns and `combine` joins. */
export type InterestPart<R = Room<any, any, any>> = Pick<Interest<R>, "subscriptionsOf" | "sees"> & { keysOf: KeyFunction<R, InterestKey> };

const AXES = { xy: [0, 1], xz: [0, 2], xyz: [0, 1, 2] } as const;

/**
 * Interest by grid cell. An entity's key is the cell at `position(entity)`, which reads its `x`,
 * `y` and `z` fields by default; `dims` picks the axes. Entities without a position on those axes
 * get the key EVERYWHERE, which every connection subscribes to.
 *
 * With `radius`, a connection subscribes to the cells within `radius` cells of the cell of
 * `around(connection)` on every axis: a square or cube of cells, not a circle. With `range`, in
 * world units, it subscribes to the cells that overlap a circle or sphere of that radius around
 * it, and `sees` keeps only the entities within `range` of it. An entity `around` returns is
 * placed by `position` too. While `around` returns undefined, a connection subscribes only to
 * EVERYWHERE.
 */
export function grid<R = Room<any, any, any>>(opts: GridOptions<R>): InterestPart<R> {
  const { cellSize, range } = opts;
  if ((opts.radius === undefined) === (range === undefined)) throw new TypeError("grid takes either radius, in cells, or range, in world units");
  if (range !== undefined && !(range >= 0 && Number.isFinite(range))) throw new RangeError(`grid range is ${range}; it must be a finite number from 0`);
  if (opts.radius !== undefined && !(Number.isInteger(opts.radius) && opts.radius >= 0)) {
    throw new RangeError(`grid radius is ${opts.radius}; it must be a whole number of cells from 0`);
  }
  const axes = AXES[opts.dims];
  const n = axes.length;
  const radius = opts.radius ?? Math.ceil(range! / cellSize);
  const prefix = opts.prefix ?? "";
  const kinds = opts.kinds;
  const everywhere = prefix + EVERYWHERE;
  const onlyEverywhere: readonly string[] = Object.freeze([everywhere]);

  // keysOf, subscriptionsOf and sees run for every changed entity, connection and candidate each
  // tick, so they place into these rather than allocating.
  const there: number[] = [];
  const cell: number[] = [];
  const place = (p: Position | undefined, out: number[]): boolean => {
    if (!p) return false;
    for (let i = 0; i < n; i++) {
      const v = p[axes[i]!];
      if (typeof v !== "number" || !Number.isFinite(v)) return false;
      out[i] = v;
    }
    return true;
  };
  const placeEntity = (e: RoomEntity, ctx: HookContext<R>, out: number[]): boolean => {
    if (opts.position) return place(opts.position(e, ctx), out);
    const f = e as unknown as Record<"x" | "y" | "z", unknown>;
    if (typeof f.x !== "number") return false;
    for (let i = 0; i < n; i++) {
      const v = f["xyz"[axes[i]!] as "x" | "y" | "z"];
      if (typeof v !== "number" || !Number.isFinite(v)) return false;
      out[i] = v;
    }
    return true;
  };
  const placeViewer = (conn: Connection, ctx: HookContext<R>, out: number[]): boolean => {
    const at = opts.around(conn, ctx);
    return at !== undefined && (Array.isArray(at) ? place(at as Position, out) : placeEntity(at as RoomEntity, ctx, out));
  };

  // Cell keys by the cell's coordinates packed into one number, within what a double holds
  // exactly: 21 bits an axis in two dimensions and 17 in three. Cells past that aren't cached.
  const keys = new Map<number, string>();
  const bits = n === 2 ? 21 : 17;
  const half = 2 ** (bits - 1);
  const keyOf = (c: readonly number[]): string => {
    let packed = 0;
    for (let i = 0; i < n; i++) {
      const v = c[i]!;
      if (v < -half || v >= half) return prefix + cellKey(...c);
      packed = packed * 2 * half + v + half;
    }
    let key = keys.get(packed);
    if (key === undefined) keys.set(packed, (key = prefix + cellKey(...c)));
    return key;
  };

  // The viewer `sees` measures from, placed once per connection and tick. The room calls
  // subscriptionsOf for a connection just before sees for it, which places it afresh.
  const viewerAt: number[] = [];
  let viewer: Connection | undefined;
  let viewerTick: number | undefined;
  let viewerPlaced = false;
  const tickOf = (ctx: HookContext<R> | undefined) => (ctx?.room as Room | undefined)?.tick;

  // Each connection's last subscriptions, returned again while its home cell, or with `range`
  // its position, stays the same. Frozen, since the caller gets the cached array itself.
  const last = new WeakMap<Connection, { at: number[]; keys: readonly string[] }>();
  const home: number[] = [];

  const g: InterestPart<R> = {
    keysOf(e, ctx) {
      if (kinds && !kinds.includes(e.kind)) return [];
      if (!placeEntity(e, ctx, there)) return [everywhere];
      for (let i = 0; i < n; i++) cell[i] = Math.floor(there[i]! / cellSize);
      return [keyOf(cell)];
    },
    subscriptionsOf(conn, ctx) {
      viewer = conn;
      viewerTick = tickOf(ctx);
      viewerPlaced = placeViewer(conn, ctx, viewerAt);
      if (!viewerPlaced) return onlyEverywhere;
      for (let i = 0; i < n; i++) home[i] = Math.floor(viewerAt[i]! / cellSize);
      const at = range === undefined ? home : viewerAt;
      const before = last.get(conn);
      if (before && before.at.every((v, i) => v === at[i])) return before.keys;
      const out: string[] = [everywhere];
      // `gap` is the squared distance from the viewer to the nearest point of the cells walked so far.
      const walk = (dim: number, gap: number) => {
        if (range !== undefined && gap > range * range) return;
        if (dim === n) {
          out.push(keyOf(cell));
          return;
        }
        const v = viewerAt[dim]!;
        for (let d = -radius; d <= radius; d++) {
          const c = home[dim]! + d;
          const near = Math.max(0, c * cellSize - v, v - (c + 1) * cellSize);
          cell[dim] = c;
          walk(dim + 1, gap + near * near);
        }
      };
      walk(0, 0);
      // A range viewer that moved within its cells overlaps the same ones, and the same array
      // lets callers such as combine keep what they built from it.
      if (before && before.keys.length === out.length && before.keys.every((k, i) => k === out[i])) {
        before.at = at.slice(0, n);
        return before.keys;
      }
      const cached = Object.freeze(out);
      last.set(conn, { at: at.slice(0, n), keys: cached });
      return cached;
    },
  };
  if (range !== undefined) {
    g.sees = (conn, e, ctx) => {
      if (kinds && !kinds.includes(e.kind)) return true;
      if (!placeEntity(e, ctx, there)) return true;
      const tick = tickOf(ctx);
      if (conn !== viewer || tick !== viewerTick) {
        viewer = conn;
        viewerTick = tick;
        viewerPlaced = placeViewer(conn, ctx, viewerAt);
      }
      if (!viewerPlaced) return false;
      let d2 = 0;
      for (let i = 0; i < n; i++) d2 += (there[i]! - viewerAt[i]!) ** 2;
      return d2 <= range * range;
    };
  }
  return g;
}

/**
 * Joins grids and other parts into one interest. A connection sees an entity when, in some part,
 * they share a key and that part's `sees`, if it has one, passes it, so each grid keeps its own
 * cells and range. Add a `limit` beside it: `{ ...combine(a, b), limit }`.
 */
export function combine<R = Room<any, any, any>>(...parts: InterestPart<R>[]): Required<InterestPart<R>> {
  // Each entity's keys per part, from the keysOf call that indexed it. The room calls keysOf only
  // when an entity changes, and sees runs for every candidate of every connection each tick, so
  // sees reads these rather than asking every part again.
  const keys = new WeakMap<RoomEntity, InterestKey[][]>();
  const keysOf = (e: RoomEntity, ctx: HookContext<R>) => {
    const own = parts.map((p) => [...p.keysOf(e, ctx)]);
    keys.set(e, own);
    return own;
  };
  // Each connection's subscriptions per part, from the last subscriptionsOf call for it, which
  // the room makes each tick just before it calls sees for that connection. A part that returns
  // an array with the same keys as last time, as `grid` does while the viewer stays in the same
  // cells, keeps its set.
  type Subscribed = { from: Iterable<InterestKey>[]; sets: Set<InterestKey>[]; all: Set<InterestKey> };
  const subs = new WeakMap<Connection, Subscribed>();
  let viewer: Connection | undefined;
  let viewed: Subscribed | undefined;
  // The same array is the same keys only when frozen: a part may fill one array in place.
  const same = (a: Iterable<InterestKey>, b: Iterable<InterestKey> | undefined) =>
    Array.isArray(a) && Array.isArray(b) && (a === b ? Object.isFrozen(a) : a.length === b.length && a.every((k, i) => k === b[i]));
  const subscribe = (conn: Connection, ctx: HookContext<R>) => {
    const before = subs.get(conn);
    const from = parts.map((p) => p.subscriptionsOf(conn, ctx));
    let now = before;
    if (!before || from.some((f, i) => !same(f, before.from[i]))) {
      const sets = from.map((f, i) => (before && same(f, before.from[i]) ? before.sets[i]! : new Set(f)));
      const all = new Set<InterestKey>();
      for (const s of sets) for (const k of s) all.add(k);
      now = { from, sets, all };
      subs.set(conn, now);
    }
    viewer = conn;
    viewed = now!;
    return now!;
  };
  return {
    keysOf: (e, ctx) => keysOf(e, ctx).flat(),
    subscriptionsOf: (conn, ctx) => subscribe(conn, ctx).all,
    sees(conn, e, ctx) {
      const sets = (conn === viewer ? viewed! : (subs.get(conn) ?? subscribe(conn, ctx))).sets;
      const own = keys.get(e) ?? keysOf(e, ctx);
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i]!;
        for (const k of own[i]!) {
          if (sets[i]!.has(k)) {
            if (!p.sees || p.sees(conn, e, ctx)) return true;
            break;
          }
        }
      }
      return false;
    },
  };
}
