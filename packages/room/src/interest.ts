import type { Kind } from "@irtio/protocol";
import type { RoomEntity } from "./entities.js";
import type { Connection, HookContext, Room } from "./room.js";

export type InterestKey = string | number;

/**
 * Decides which entities each connection sees: a connection sees an entity when they share a key.
 * Every function takes what it is asked about first and the hook context last, as hooks do.
 */
export interface Interest<R = Room<any, any, any>> {
  keysOf(entity: RoomEntity, context: HookContext<R>): Iterable<InterestKey>;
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

/** Keys, subscriptions and an optional `sees`: what `grid` returns and `combine` joins. */
export type InterestPart<R = Room<any, any, any>> = Pick<Interest<R>, "keysOf" | "subscriptionsOf" | "sees">;

const AXES = { xy: [0, 1], xz: [0, 2], xyz: [0, 1, 2] } as const;

function defaultPosition(e: RoomEntity): Position | undefined {
  const { x, y, z } = e as unknown as { x?: unknown; y?: unknown; z?: unknown };
  if (typeof x !== "number") return undefined;
  return [x, typeof y === "number" ? y : NaN, typeof z === "number" ? z : NaN];
}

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
  const position = opts.position ?? defaultPosition;
  const radius = opts.radius ?? Math.ceil(range! / cellSize);
  const coords = (p: Position | undefined): number[] | undefined => {
    if (!p) return undefined;
    const out: number[] = [];
    for (const a of axes) {
      const v = p[a];
      if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
      out.push(v);
    }
    return out;
  };
  const centre = (conn: Connection, ctx: HookContext<R>): number[] | undefined => {
    const at = opts.around(conn, ctx);
    return coords(at === undefined ? undefined : Array.isArray(at) ? (at as Position) : position(at as RoomEntity, ctx));
  };
  const prefix = opts.prefix ?? "";
  const kinds = opts.kinds;
  const g: InterestPart<R> = {
    keysOf(e, ctx) {
      if (kinds && !kinds.includes(e.kind)) return [];
      const c = coords(position(e, ctx));
      return [prefix + (c ? cellKey(...c.map((v) => Math.floor(v / cellSize))) : EVERYWHERE)];
    },
    subscriptionsOf(conn, ctx) {
      const at = centre(conn, ctx);
      const keys: string[] = [prefix + EVERYWHERE];
      if (!at) return keys;
      const home = at.map((v) => Math.floor(v / cellSize));
      // `gap` is the squared distance from `at` to the nearest point of the cells walked so far,
      // and `key` their key so far, built as cellKey would, since this runs for every connection
      // each tick.
      const walk = (dim: number, key: string, gap: number) => {
        if (range !== undefined && gap > range * range) return;
        if (dim === home.length) {
          keys.push(key);
          return;
        }
        for (let d = -radius; d <= radius; d++) {
          const c = home[dim]! + d;
          const v = at[dim]!;
          const near = Math.max(0, c * cellSize - v, v - (c + 1) * cellSize);
          walk(dim + 1, dim === 0 ? prefix + c : `${key},${c}`, gap + near * near);
        }
      };
      walk(0, prefix, 0);
      return keys;
    },
  };
  if (range !== undefined) {
    // Runs for every pair each tick, so it reuses these rather than allocating per call.
    const there: number[] = [];
    const here: number[] = [];
    const place = (p: Position | undefined, out: number[]): boolean => {
      if (!p) return false;
      for (let i = 0; i < axes.length; i++) {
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
      for (let i = 0; i < axes.length; i++) {
        const v = f["xyz"[axes[i]!] as "x" | "y" | "z"];
        if (typeof v !== "number" || !Number.isFinite(v)) return false;
        out[i] = v;
      }
      return true;
    };
    g.sees = (conn, e, ctx) => {
      if (kinds && !kinds.includes(e.kind)) return true;
      if (!placeEntity(e, ctx, there)) return true;
      const at = opts.around(conn, ctx);
      if (at === undefined || !(Array.isArray(at) ? place(at as Position, here) : placeEntity(at as RoomEntity, ctx, here))) return false;
      let d2 = 0;
      for (let i = 0; i < axes.length; i++) d2 += (there[i]! - here[i]!) ** 2;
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
  // Each connection's subscriptions per part, from the last subscriptionsOf call for it, which
  // the room makes each tick just before it calls sees for that connection.
  const subs = new WeakMap<Connection, Set<InterestKey>[]>();
  const subscribe = (conn: Connection, ctx: HookContext<R>) => {
    const sets = parts.map((p) => new Set(p.subscriptionsOf(conn, ctx)));
    subs.set(conn, sets);
    return sets;
  };
  return {
    keysOf: (e, ctx) => parts.flatMap((p) => [...p.keysOf(e, ctx)]),
    subscriptionsOf: (conn, ctx) => new Set(subscribe(conn, ctx).flatMap((s) => [...s])),
    sees(conn, e, ctx) {
      const sets = subs.get(conn) ?? subscribe(conn, ctx);
      return parts.some((p, i) => {
        for (const k of p.keysOf(e, ctx)) if (sets[i]!.has(k)) return !p.sees || p.sees(conn, e, ctx);
        return false;
      });
    },
  };
}
