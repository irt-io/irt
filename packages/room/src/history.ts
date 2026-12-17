import type { Kind, Quat, ValuesOf } from "@irtio/protocol";
import type { Entities, Rec } from "./entities.js";

/** The names of a kind's number, bool and quat fields, the ones a history can record. */
export type RecordableField<K extends Kind<any>> = {
  [N in keyof ValuesOf<K>]: ValuesOf<K>[N] extends number | boolean | Quat ? N : never;
}[keyof ValuesOf<K>] &
  string;

/** Fields of one entity kind that a room records each tick, so it can rewind them; made with defineHistory. */
export interface History<K extends Kind<any> = Kind<any>, F extends string = string> {
  readonly kind: K;
  readonly fields: readonly F[];
}

/** An entity as a history recorded it at a past tick: its ID and the recorded fields. */
export type PastEntity<K extends Kind<any> = Kind<any>, F extends string = string> = { readonly id: number } & Readonly<Pick<ValuesOf<K>, F & keyof ValuesOf<K>>>;

/**
 * Declares fields of `kind` for a room to record each tick, for lag compensation. List it in
 * the room's `history` and read it back with `room.rewind`. The fields must be number, bool or
 * quat fields; each costs 8 bytes per entity per recorded tick, and a quat 32. A rewind between
 * two ticks interpolates every number and quat field, integer ones included, as the client's
 * interpolation draws them, so a discrete number such as a team reads as 1.5 at the tick it
 * changes: record fields that move continuously, or round what you read.
 */
export function defineHistory<K extends Kind<any>, const F extends RecordableField<K>>(kind: K, fields: readonly F[]): History<K, F> {
  if (fields.length === 0) throw new TypeError(`a history of ${kind.name} needs at least one field`);
  const seen = new Set<string>();
  for (const name of fields) {
    const i = kind.fieldIndex.get(name);
    if (i === undefined) throw new TypeError(`${kind.name} has no field ${JSON.stringify(name)} to record`);
    const type = kind.fields[i]!.type;
    if (type === "string" || type === "bytes" || type === "json") {
      throw new TypeError(`${kind.name}.${name} is a ${type} field; a history records only number, bool and quat fields`);
    }
    if (seen.has(name)) throw new TypeError(`a history of ${kind.name} lists ${name} twice`);
    seen.add(name);
  }
  return { kind, fields: [...fields] };
}

/** The most memory a room's histories may use; entities that would take it over aren't recorded. */
export const MAX_HISTORY = 8 * 1024 * 1024;

/** What a recorded entity costs beyond its values: the track object and its map entry. */
export const TRACK_BYTES = 128;

/**
 * How many ticks a room keeps: a view tick can be MAX_REWIND_MS behind the room, and two more
 * cover a rewind from onTick, whose own tick isn't recorded yet, and one from a message between
 * ticks.
 */
export function historyTicks(tickRate: number, maxRewindMs: number): number {
  return Math.ceil((maxRewindMs / 1000) * tickRate) + 2;
}

interface Track {
  readonly rec: Rec;
  /** The first and last ticks recorded; `to` stops moving once the entity is deleted. */
  readonly from: number;
  to: number;
  /** The fields at each tick, in slot `tick % ticks`. */
  readonly values: Float64Array;
}

interface Recorder {
  readonly fields: readonly number[];
  readonly bools: readonly boolean[];
  readonly angles: readonly boolean[];
  readonly quats: readonly boolean[];
  /** Where each field's values start in a tick's slot, a quat's x, y, z and w taking four. */
  readonly at: readonly number[];
  /** The numbers in a tick's slot. */
  readonly width: number;
  readonly live: Map<Rec, Track>;
  dead: Track[];
}

/** A room's recorded histories: runtime memory only, never room state, so a wake starts it empty. */
export class RoomHistory {
  private readonly recorders = new Map<History, Recorder>();
  private first = -1;
  private newest = -1;
  bytes = 0;

  constructor(
    histories: readonly History[],
    readonly ticks: number,
    private readonly entities: Entities,
    private readonly overCap: () => void,
  ) {
    for (const h of histories) {
      const fields = h.fields.map((n) => h.kind.fieldIndex.get(n)!);
      const type = (i: number) => h.kind.fields[i]!.type;
      const quats = fields.map((i) => type(i) === "quat");
      const at: number[] = [];
      let width = 0;
      for (const q of quats) {
        at.push(width);
        width += q ? 4 : 1;
      }
      this.recorders.set(h, { fields, bools: fields.map((i) => type(i) === "bool"), angles: fields.map((i) => type(i) === "angle"), quats, at, width, live: new Map(), dead: [] });
    }
  }

  private trackBytes(r: Recorder): number {
    return this.ticks * r.width * 8 + TRACK_BYTES;
  }

  /** Records the entities as the state update of `tick` sent them. */
  record(tick: number): void {
    const oldest = tick - this.ticks + 1;
    for (const [h, r] of this.recorders) {
      for (const [rec, track] of r.live) {
        if (!rec.deleted) continue;
        r.live.delete(rec);
        r.dead.push(track);
      }
      if (r.dead.length > 0 && r.dead[0]!.to < oldest) {
        const size = this.trackBytes(r);
        r.dead = r.dead.filter((t) => t.to >= oldest || ((this.bytes -= size), false));
      }
      const n = r.width;
      const at = (tick % this.ticks) * n;
      for (const rec of this.entities.ofKind(h.kind)) {
        let track = r.live.get(rec);
        if (!track) {
          const size = this.trackBytes(r);
          if (this.bytes + size > MAX_HISTORY) {
            this.overCap();
            continue;
          }
          this.bytes += size;
          track = { rec, from: tick, to: tick, values: new Float64Array(this.ticks * n) };
          r.live.set(rec, track);
        }
        for (let i = 0; i < r.fields.length; i++) {
          const v = rec.values[r.fields[i]!];
          const to = at + r.at[i]!;
          if (!r.quats[i]) {
            track.values[to] = Number(v);
            continue;
          }
          const q = v as Quat;
          track.values[to] = q.x;
          track.values[to + 1] = q.y;
          track.values[to + 2] = q.z;
          track.values[to + 3] = q.w;
        }
        track.to = tick;
      }
    }
    if (this.first < 0) this.first = tick;
    this.newest = tick;
  }

  /**
   * The entities of `h` at `tick`, clamped to the oldest tick kept; at or after the newest, as
   * they are now. A fractional tick interpolates between the two ticks either side, the later
   * being the entities as they are now when it isn't recorded yet; an entity at only one of them
   * gives its values there, which for an entity over MAX_HISTORY is the present's.
   */
  at(h: History, tick: number): Map<number, PastEntity> {
    const r = this.recorders.get(h);
    if (!r) throw new Error(`room.rewind: this history of ${h.kind.name} isn't listed in the room's history`);
    if (!Number.isFinite(tick)) throw new TypeError(`room.rewind: tick is ${tick}; it must be a finite number`);
    const lo = Math.floor(tick);
    if (this.newest < 0 || lo > this.newest) return this.present(h, r);
    const oldest = Math.max(this.newest - this.ticks + 1, this.first);
    const t = lo < oldest ? oldest : lo;
    const f = lo < oldest ? 0 : tick - lo;
    const below = this.recorded(h, r, t);
    if (f === 0) return below;
    const above = t < this.newest ? this.recorded(h, r, t + 1) : this.present(h, r);
    const out = new Map<number, PastEntity>();
    for (const [id, a] of below) {
      const b = above.get(id);
      if (!b) {
        out.set(id, a);
        continue;
      }
      const x = a as unknown as Record<string, unknown>;
      const y = b as unknown as Record<string, unknown>;
      const e: Record<string, unknown> = { id };
      h.fields.forEach((name, i) => {
        if (r.bools[i]) e[name] = x[name];
        else if (r.quats[i]) e[name] = nlerp(x[name] as Quat, y[name] as Quat, f);
        else {
          const from = x[name] as number;
          const d = (y[name] as number) - from;
          e[name] = from + (r.angles[i] ? shortArc(d) : d) * f;
        }
      });
      out.set(id, Object.freeze(e) as PastEntity);
    }
    for (const [id, b] of above) if (!below.has(id)) out.set(id, b);
    return out;
  }

  private present(h: History, r: Recorder): Map<number, PastEntity> {
    const out = new Map<number, PastEntity>();
    for (const rec of this.entities.ofKind(h.kind)) {
      const e: Record<string, unknown> = { id: rec.id };
      r.fields.forEach((f, i) => (e[h.fields[i]!] = rec.values[f]));
      out.set(rec.id, Object.freeze(e) as PastEntity);
    }
    return out;
  }

  private recorded(h: History, r: Recorder, tick: number): Map<number, PastEntity> {
    const out = new Map<number, PastEntity>();
    const at = (tick % this.ticks) * r.width;
    const add = (track: Track) => {
      if (track.from > tick || track.to < tick) return;
      const e: Record<string, unknown> = { id: track.rec.id };
      r.fields.forEach((_, i) => {
        const from = at + r.at[i]!;
        const v = track.values[from]!;
        if (r.quats[i]) e[h.fields[i]!] = Object.freeze({ x: v, y: track.values[from + 1]!, z: track.values[from + 2]!, w: track.values[from + 3]! });
        else e[h.fields[i]!] = r.bools[i] ? v !== 0 : v;
      });
      out.set(track.rec.id, Object.freeze(e) as PastEntity);
    };
    for (const track of r.live.values()) add(track);
    for (const track of r.dead) add(track);
    return out;
  }
}

// The client's interpolation takes angle differences the same way; the room can't import it.
function shortArc(d: number): number {
  return d - 2 * Math.PI * Math.round(d / (2 * Math.PI));
}

// As the client's interpolation draws a quat, the short way round.
function nlerp(a: Quat, b: Quat, t: number): Quat {
  const s = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w < 0 ? -1 : 1;
  const x = a.x + (s * b.x - a.x) * t;
  const y = a.y + (s * b.y - a.y) * t;
  const z = a.z + (s * b.z - a.z) * t;
  const w = a.w + (s * b.w - a.w) * t;
  const n = Math.hypot(x, y, z, w);
  return Object.freeze({ x: x / n, y: y / n, z: z / n, w: w / n });
}
