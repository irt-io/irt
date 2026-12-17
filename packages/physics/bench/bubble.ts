// A prototype of the prediction bubble (docs/decisions.md, Prediction bubble), for measuring only.
// It keeps the measured player's bubble from the physics stepper's `touching`, with the bubble's
// linger and leaving rules, and draws each crate in it five ways at once, since drawing doesn't
// change what's simulated:
//
// - off: every crate on the room's timeline, as `interpolate` draws it;
// - reckon: every crate on the player's timeline, as `reckon` draws it;
// - hard: members on the player's timeline, others on the room's, switching at once;
// - blend: the same, easing a switch's jump away as `render()` eases a misprediction;
// - slide: the same, moving each crate's draw time between the timelines at half to twice speed.
//
// Each is compared with where the room has the crate at the time the player is drawn at, which is
// what a player pushing it sees as right. The crate the measured player holds or drags is also
// measured on its own.
import type { Kind, World } from "@irtio/protocol";

const F = ["x", "y", "z"];
/** Ticks a member stays after its last contact; past FORCE it leaves even if still moving. */
const LINGER = Number(process.env.LINGER ?? 30);
const FORCE = Number(process.env.FORCE ?? 90);
const LIMIT = 32;
const REACH = Number(process.env.REACH ?? 0);
const SMOOTHING = 0.8;
/** Positions this close are the same, for whether a crate moves between the two draw times. */
const STILL = 1e-3;
/** Frames after leaving that a crate is still watched, to measure its slide back. */
const AFTER = 45;
const WAYS = ["off", "reckon", "hard", "blend", "slide"] as const;
type Way = (typeof WAYS)[number];
type V = number[];

interface Drawn {
  id: number;
  frame: number;
  member: boolean;
  at: number;
  pos: V;
}

const quantile = (xs: number[], q: number) => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
};
const round = (v: number, digits = 3) => +v.toPrecision(digits);
const sub = (a: V, b: V) => a.map((v, i) => v - b[i]!);
const len = (a: V) => Math.hypot(...a);

export class Bubble {
  private readonly members = new Map<number, number>();
  private readonly left = new Map<number, number>();
  private frameNo = 0;
  private started = false;
  private readonly rk: any;
  private readonly sizes: number[] = [];
  private joins = 0;
  private leaves = 0;
  private forced = 0;
  private touchMs = 0;
  private readonly memberFixes: number[] = [];
  private readonly otherFixes: number[] = [];
  /** The room's crate positions by room tick. */
  private readonly truth = new Map<number, Map<number, V>>();
  private readonly drawn = new Map<Way, Drawn[]>(WAYS.map((w) => [w, []]));
  private readonly ways = new Map<Way, Map<number, { tau: number; offset?: V; member: boolean }>>(WAYS.map((w) => [w, new Map()]));

  private readonly client: any;
  private readonly t: any;
  private readonly crate: Kind<any>;
  private readonly physics: { touching?(world: World, reach?: number): number[] };
  private readonly world: () => World | undefined;
  private readonly held: (() => number | undefined) | undefined;
  /** The crate the measured player held in the room at each room tick. */
  private readonly heldAt = new Map<number, number | undefined>();
  /** The player's draw time and the members at each frame, to check the held crate's membership once the room has caught up. */
  private readonly frames: { at: number; members: Set<number> }[] = [];
  private readonly heldFixes: number[] = [];

  constructor(prediction: any, client: any, t: any, crate: Kind<any>, physics: { touching?(world: World, reach?: number): number[] }, world: () => World | undefined, held?: () => number | undefined) {
    this.held = held;
    this.client = client;
    this.t = t;
    this.crate = crate;
    this.physics = physics;
    this.world = world;
    this.rk = prediction.reckon(crate, F);
    const rk = this.rk;
    const replayed = rk.replayed.bind(rk);
    rk.replayed = () => {
      rk.smooth();
      const before = new Map<number, V>([...rk.offsets].map(([id, o]: [number, V]) => [id, [...o]]));
      replayed();
      if (!this.started) return;
      for (const [id, o] of rk.offsets as Map<number, V>) {
        const d = len(sub(o, before.get(id) ?? [0, 0, 0]));
        if (d > 0) (this.members.has(id) ? this.memberFixes : this.otherFixes).push(d);
        if (d > 0 && id === this.held?.()) this.heldFixes.push(d);
      }
    };
  }

  start(): void {
    this.started = true;
  }

  /** Where the crate is on its one history: the room's states up to its tick, then the prediction's steps. */
  private valueAt(id: number, at: number, offsets: boolean): V | undefined {
    const track = this.rk.tracks.get(id);
    if (track && at >= track.steps[0].tick) {
      const v: V = this.rk.valuesAt(track, at);
      const o: V | undefined = offsets ? this.rk.offsets.get(id) : undefined;
      return o ? v.map((x, i) => x + o[i]!) : v;
    }
    const e = this.client.entities.get(id);
    const h = this.history.get(id);
    if (!h || h.length === 0) return e ? F.map((f) => e[f]) : undefined;
    let i = 0;
    while (i < h.length - 1 && h[i + 1]!.tick <= at) i++;
    const a = h[i]!;
    const b = h[i + 1];
    if (!b || at <= a.tick) return a.pos;
    const s = (at - a.tick) / (b.tick - a.tick);
    return a.pos.map((v, j) => v + (b.pos[j]! - v) * s);
  }

  /** The crates' states the client holds, by the client's tick: what interpolation draws from. */
  private readonly history = new Map<number, { tick: number; pos: V }[]>();

  private still(id: number, from: number, to: number): boolean {
    const a = Math.min(from, to);
    const b = Math.max(from, to);
    const first = this.valueAt(id, a, false);
    if (!first) return true;
    for (let x = Math.ceil(a); x <= b; x++) if (len(sub(this.valueAt(id, x, false)!, first)) > STILL) return false;
    return len(sub(this.valueAt(id, b, false)!, first)) <= STILL;
  }

  frame(): void {
    const f = ++this.frameNo;
    const room = this.t.live;
    const byId = new Map<number, V>();
    for (const c of room.entities.all(this.crate) as Iterable<any>) byId.set(c.id, F.map((k) => c[k]));
    this.truth.set(room.tick, byId);
    if (this.held) this.heldAt.set(room.tick, this.held());
    const tick = this.client.tick;
    for (const c of this.client.entities.all(this.crate) as Iterable<any>) {
      let h = this.history.get(c.id);
      if (!h) this.history.set(c.id, (h = []));
      if (h.length === 0 || h[h.length - 1]!.tick !== tick) h.push({ tick, pos: F.map((k) => c[k]) });
      if (h.length > 40) h.shift();
    }
    const world = this.world();
    if (!world) return;
    const roomAt: number = this.client.drawTick();
    const playerAt: number = this.rk.drawTick();
    const start = performance.now();
    const touching = this.physics.touching!(world, REACH || undefined);
    this.touchMs += performance.now() - start;
    for (const id of touching) {
      if (!this.members.has(id)) {
        if (this.members.size >= LIMIT) continue;
        this.joins++;
        this.left.delete(id);
      }
      this.members.set(id, f);
    }
    const now = new Set(touching);
    for (const [id, last] of this.members) {
      if (now.has(id) || f - last < LINGER) continue;
      const atRest = this.still(id, roomAt, playerAt);
      if (!atRest && f - last < FORCE) continue;
      this.members.delete(id);
      this.left.set(id, f);
      this.leaves++;
      if (!atRest) this.forced++;
    }
    for (const [id, at] of this.left) if (f - at > AFTER) this.left.delete(id);
    if (this.held) this.frames.push({ at: playerAt, members: new Set(this.members.keys()) });
    this.sizes.push(this.members.size);
    const watched = [...this.members.keys(), ...this.left.keys()];
    for (const way of WAYS) {
      const states = this.ways.get(way)!;
      for (const id of [...states.keys()]) if (!this.members.has(id) && !this.left.has(id)) states.delete(id);
      for (const id of watched) {
        const member = this.members.has(id);
        const onPlayer = way === "reckon" || (way !== "off" && member);
        const target = onPlayer ? playerAt : roomAt;
        let s = states.get(id);
        const fresh = !s;
        if (!s) states.set(id, (s = { tau: way === "off" || way === "reckon" ? target : roomAt, member }));
        let pos: V | undefined;
        if (way === "slide") {
          // Joining is at once: on contact, before the player's draw time shows it moving, or
          // attached, a real jump into the hand. Leaving slides back at half speed unless the
          // crate is still between the two times.
          const free = fresh ? s.tau : s.tau + 1;
          if (member || this.still(id, free, target)) s.tau = target;
          else s.tau = free + Math.max(-0.5, target - free);
          pos = this.valueAt(id, s.tau, true);
        } else {
          s.tau = target;
          pos = this.valueAt(id, s.tau, onPlayer);
          if (way === "blend" && pos) {
            const was = this.drawn.get(way)!.findLast?.((d) => d.id === id && d.frame === f - 1);
            if (s.member !== member && was) s.offset = sub(was.pos, pos);
            if (s.offset) {
              pos = pos.map((v, i) => v + s!.offset![i]!);
              s.offset = s.offset.map((v) => v * SMOOTHING);
            }
          }
        }
        s.member = member;
        if (pos) this.drawn.get(way)!.push({ id, frame: f, member, at: playerAt, pos });
      }
    }
  }

  /** The crate held at both room ticks around `at`, if the same. */
  private heldOn(at: number): number | undefined {
    const a = this.heldAt.get(Math.floor(at));
    return a !== undefined && a === this.heldAt.get(Math.ceil(at)) ? a : undefined;
  }

  private truthAt(id: number, at: number): V | undefined {
    const a = this.truth.get(Math.floor(at))?.get(id);
    const b = this.truth.get(Math.ceil(at))?.get(id);
    if (!a || !b) return undefined;
    const s = at - Math.floor(at);
    return a.map((v, i) => v + (b[i]! - v) * s);
  }

  results(minutes: number): Record<string, number> {
    const out: Record<string, number> = {
      "bubble mean": round(this.sizes.reduce((a, b) => a + b, 0) / Math.max(1, this.sizes.length)),
      "bubble max": Math.max(0, ...this.sizes),
      "joins/min": Math.round(this.joins / minutes),
      "left/min": Math.round(this.leaves / minutes),
      "forced/min": Math.round(this.forced / minutes),
      "touching ms/s": round(this.touchMs / (minutes * 60)),
      "member misses/min": Math.round(this.memberFixes.length / minutes),
      "member miss p95 m": round(quantile(this.memberFixes, 0.95)),
      "member miss max m": round(Math.max(0, ...this.memberFixes)),
      "other misses/min": Math.round(this.otherFixes.length / minutes),
      "other miss max m": round(Math.max(0, ...this.otherFixes)),
    };
    if (this.held) {
      let frames = 0;
      let inside = 0;
      for (const { at, members } of this.frames) {
        const id = this.heldOn(at);
        if (id === undefined) continue;
        frames++;
        if (members.has(id)) inside++;
      }
      out["held in bubble %"] = round((100 * inside) / Math.max(1, frames));
      out["held misses/min"] = Math.round(this.heldFixes.length / minutes);
      out["held miss p95 m"] = round(quantile(this.heldFixes, 0.95));
    }
    for (const way of WAYS) {
      const errors: number[] = [];
      const heldErrors: number[] = [];
      let pop = 0;
      let back = 0;
      const last = new Map<number, Drawn>();
      for (const d of this.drawn.get(way)!) {
        const truth = this.truthAt(d.id, d.at);
        if (d.member && truth) errors.push(len(sub(d.pos, truth)));
        if (truth && d.id === this.heldOn(d.at)) heldErrors.push(len(sub(d.pos, truth)));
        const prev = last.get(d.id);
        last.set(d.id, d);
        if (!prev || prev.frame !== d.frame - 1) continue;
        const moved = sub(d.pos, prev.pos);
        // How far the crate really moves in a tick around then, on either timeline.
        const a = this.truthAt(d.id, d.at);
        const b = this.truthAt(d.id, d.at - 1);
        const speed = a && b ? len(sub(a, b)) : 0;
        const r1 = this.truthAt(d.id, d.at - 7);
        const r0 = this.truthAt(d.id, d.at - 8);
        const slow = r1 && r0 ? len(sub(r1, r0)) : 0;
        pop = Math.max(pop, len(moved) - 2 * Math.max(speed, slow));
        if (a && b && len(moved) > STILL) {
          const v = sub(a, b);
          if (moved.reduce((sum, x, i) => sum + x * v[i]!, 0) < -0.25 * len(moved) * len(v)) back++;
        }
      }
      out[`${way} err p95`] = round(quantile(errors, 0.95));
      out[`${way} err max`] = round(Math.max(0, ...errors));
      if (this.held) {
        out[`${way} held p95`] = round(quantile(heldErrors, 0.95));
        out[`${way} held max`] = round(Math.max(0, ...heldErrors));
      }
      out[`${way} pop max`] = round(Math.max(0, pop));
      out[`${way} back/min`] = Math.round(back / minutes);
    }
    return out;
  }
}
