import type { ClientEntity, Interpolator, Kind, Prediction, Reckoner, RoomClient } from "@irtio/client";

/** A position or velocity, by field name: `{ x, y }` for the fields `["x", "y"]`. */
export type Vector = Readonly<Record<string, number>>;

/** A count with a mean and a worst. */
export interface Tally {
  count: number;
  mean: number;
  worst: number;
}

/** How far drawn speeds were from the simulation's while it held a speed, as a share of that speed. */
export interface Unevenness {
  frames: number;
  mean: number;
  worst: number;
  /** When the worst frame was drawn, in ms as passed to `frame()`; undefined before the first. */
  worstAt: number | undefined;
}

/** What a probe found on one source of drawn frames. */
export interface SmoothnessResult {
  /** Predicted, interpolated or reckoned. */
  kind: "predicted" | "interpolated" | "reckoned";
  /**
   * For predicted sources, the time from a press to the first frame drawn moving that way, or for
   * a `throttle`, speeding up or slowing down that way, in ms.
   */
  startDelay: Tally;
  /** Frames drawn moving against the simulation's direction, in the game's units. */
  rubberBands: Tally;
  /** For predicted sources, frames drawn moving after the player stopped and let go. */
  drift: Tally;
  /** Frames drawn faster than `slideSpeed` and shorter than a snap: a jump smeared across frames. */
  slides: Tally;
  /** For interpolated sources, frames drawn outside every position the room sent in the last second. */
  overshoots: Tally;
  uneven: Unevenness;
}

export interface SmoothnessOptions {
  /** The room's tick rate. */
  tickRate: number;
  /**
   * The snap distance the game renders with: a step this long is a snap, not a slide. Infinity by
   * default, so every fast step is a slide.
   */
  snapDistance?: number;
  /** A drawn speed above this, in units a second, is a slide unless it's a snap; Infinity by default. */
  slideSpeed?: number;
  /**
   * A drawn step shorter than this, in the game's units, counts as standing still: 0.05 by
   * default, for a game in pixels. A game in metres wants about 0.002.
   */
  minStep?: number;
}

export interface PredictedSource<K extends Kind<any>> {
  /** The fields to draw, passed to `render()`: the position. */
  fields: readonly string[];
  /** The simulation's velocity, in units a second, from the predicted entity. */
  velocity: (entity: ClientEntity<K>) => Vector;
  /** The direction the player holds, in the same fields; a change to a new direction is a press. */
  input?: () => Vector;
  /**
   * For an input that speeds up or slows down rather than moves, such as a throttle or a brake,
   * the direction it pushes in the same fields: `{ z: -1 }` while braking along z. A change to
   * another direction but none is a press, which waits until it's drawn or the next press, so a
   * test shouldn't make one the game ignores, as the throttle at top speed.
   */
  throttle?: () => Vector;
  /** Drawn by `render(fields, { snapDistance })`; the probe's `snapDistance` by default. */
  snapDistance?: number;
}

export interface RemoteSource<K extends Kind<any>> {
  /** The velocity in a state the room sent, in units a second; by default the change since the last state. */
  velocity?: (entity: ClientEntity<K>) => Vector;
  /** Which entities to watch; every entity of the kind by default. */
  filter?: (entity: ClientEntity<K>) => boolean;
}

interface Track {
  at: number | undefined;
  drawn: number[] | undefined;
  result: Counts;
}

interface LocalTrack extends Track {
  dx: number[];
  vel: number[] | undefined;
  velSince: number;
  dirSince: number;
  stoppedSince: number | undefined;
  input: number[];
  throttle: number[];
  // prediction.tick at the last frame.
  tick: number;
  // The predicted entity after each recent tick: drawing goes between these.
  steps: Map<number, { pos: number[]; vel: number[] }>;
  press: Press | undefined;
}

interface Press {
  dir: number[];
  at: number;
  along: number;
  // For a throttle: the last step before it, the step into it and the change of velocity a
  // tick then, which the steps would have gone on from without the press.
  course?: { tick: number; pos: number[]; step: number[]; change: number[] };
}

interface RemoteTrack extends Track {
  /** The room's states of the entity, oldest first, with when each arrived. */
  states: { pos: number[]; vel: number[]; at: number }[];
  last: { pos: number[]; tick: number } | undefined;
  /** Reckoned frames waiting for the states around the time they drew. */
  waiting: { at: number; step: number[]; dt: number; counting: boolean }[];
}

interface Source {
  label: string;
  frame(now: number): void;
  result(): SmoothnessResult;
}

class Counter {
  count = 0;
  sum = 0;
  worst = 0;
  worstAt: number | undefined;
  add(v: number, at?: number): void {
    this.count++;
    this.sum += v;
    if (v > this.worst || this.count === 1) {
      this.worst = v;
      this.worstAt = at;
    }
  }
  get tally(): Tally {
    return { count: this.count, mean: this.count ? this.sum / this.count : 0, worst: this.worst };
  }
}

/** A source's counters, which `results` reads as a `SmoothnessResult`. */
class Counts {
  startDelay = new Counter();
  rubberBands = new Counter();
  drift = new Counter();
  slides = new Counter();
  overshoots = new Counter();
  uneven = new Counter();
  constructor(readonly kind: SmoothnessResult["kind"]) {}
  get result(): SmoothnessResult {
    const u = this.uneven.tally;
    return {
      kind: this.kind,
      startDelay: this.startDelay.tally,
      rubberBands: this.rubberBands.tally,
      drift: this.drift.tally,
      slides: this.slides.tally,
      overshoots: this.overshoots.tally,
      uneven: { frames: u.count, mean: u.mean, worst: u.worst, worstAt: this.uneven.worstAt },
    };
  }
}

const sub = (a: readonly number[], b: readonly number[]) => a.map((v, i) => v - b[i]!);
const len = (a: readonly number[]) => Math.hypot(...a);
const dot = (a: readonly number[], b: readonly number[]) => a.reduce((s, v, i) => s + v * b[i]!, 0);
const unit = (a: readonly number[]) => {
  const l = len(a);
  return l === 0 ? a.map(() => 0) : a.map((v) => v / l);
};
const same = (a: readonly number[], b: readonly number[]) => a.every((v, i) => v === b[i]);
/** `a - b`, taking angle fields the short way round. */
const diff = (a: readonly number[], b: readonly number[], angles: readonly boolean[]) =>
  a.map((v, i) => {
    const d = v - b[i]!;
    return angles[i] ? d - 2 * Math.PI * Math.round(d / (2 * Math.PI)) : d;
  });
const anglesOf = (kind: Kind<any> | undefined, fields: readonly string[]) => fields.map((f) => kind?.fields[kind.fieldIndex.get(f) ?? -1]?.type === "angle");
/**
 * How long after a reckoned frame the probe waits for the room's states of the time it drew: a
 * reckoned entity is drawn where the room will have it, the lead and a one-way trip ahead.
 */
const RECKON_WAIT_MS = 1000;
/** A time between frames this long is the page paused or hidden, not a frame rate. */
const PAUSE_MS = 100;
// Drawing trails the newest step by a tick or two, so this many is plenty to find it among.
const STEPS_KEPT = 32;
/** Equal but for rounding, as velocities worked out from f32 positions are. */
const near = (a: readonly number[], b: readonly number[]) => a.every((v, i) => Math.abs(v - b[i]!) <= 1e-3 * Math.max(1, Math.abs(v)));

/**
 * Measures, frame by frame, how drawn movement looks: a delay before the local player moves,
 * rubber bands back against the simulation's direction, drift after stopping, slides, remote
 * entities drawn past where the room had them, and uneven steps while the simulation holds a
 * speed. Register what the game draws, call `frame()` once per drawn frame, and read `results`
 * or pass the probe to `expectSmooth()`.
 */
export class SmoothnessProbe {
  /** While false, frames are followed but only slides are counted, such as while a test's link changes. */
  counting = true;
  private readonly sources: Source[] = [];
  private readonly tickMs: number;
  private readonly snap: number;
  private readonly slideSpeed: number;
  private readonly eps: number;
  private longestMs = 0;
  private lastAt: number | undefined;
  /** Whether a velocity moves more than `minStep` a tick: slower is resting, as a body about to sleep. */
  private moving(vel: readonly number[]): boolean {
    return (len(vel) * this.tickMs) / 1000 > this.eps;
  }

  constructor(private readonly opts: SmoothnessOptions) {
    if (!(opts.tickRate > 0)) throw new RangeError("tickRate must be positive");
    this.tickMs = 1000 / opts.tickRate;
    this.snap = opts.snapDistance ?? Infinity;
    this.slideSpeed = opts.slideSpeed ?? Infinity;
    this.eps = opts.minStep ?? 0.05;
  }

  /** The room's tick rate the probe was made with. */
  get tickRate(): number {
    return this.opts.tickRate;
  }

  /**
   * The longest time between frames so far, in ms, leaving out pauses of PAUSE_MS or more, as
   * while the page was hidden; 0 before the second frame.
   */
  get longestFrameInterval(): number {
    return this.longestMs;
  }

  /** What each source found so far, by label. */
  get results(): Record<string, SmoothnessResult> {
    return Object.fromEntries(this.sources.map((s) => [s.label, s.result()]));
  }

  /** Watches a prediction, drawn by `render()` once per frame. */
  predicted<K extends Kind<any>>(label: string, prediction: Prediction<any, K>, source: PredictedSource<K>): void {
    const fields = source.fields;
    const snapDistance = source.snapDistance ?? (Number.isFinite(this.snap) ? this.snap : undefined);
    const t: LocalTrack = {
      at: undefined,
      drawn: undefined,
      result: new Counts("predicted"),
      dx: fields.map(() => 0),
      vel: undefined,
      velSince: 0,
      dirSince: 0,
      stoppedSince: undefined,
      input: fields.map(() => 0),
      throttle: fields.map(() => 0),
      tick: 0,
      steps: new Map(),
      press: undefined,
    };
    const read = (v: Vector) => fields.map((f) => v[f] ?? 0);
    this.sources.push({
      label,
      result: () => t.result.result,
      frame: (now) => {
        const input = source.input ? read(source.input()) : fields.map(() => 0);
        if (len(input) > 0 && !same(input, t.input)) {
          // Counted from the frame before, when the game last sampled what's held.
          t.press = { dir: unit(input), at: t.at ?? now, along: dot(t.dx, unit(input)) };
        }
        t.input = input;
        // Hidden, a page draws nothing while the prediction steps on, so a throttle's course
        // from before says nothing of what's drawn after.
        if (t.at !== undefined && now - t.at >= PAUSE_MS) {
          t.steps.clear();
          if (t.press?.course) t.press = undefined;
        }
        const throttle = source.throttle ? read(source.throttle()) : fields.map(() => 0);
        const angles = anglesOf(prediction.entity?.kind, fields);
        if (len(throttle) > 0 && !same(throttle, t.throttle)) {
          const course = this.course(t, angles);
          if (course) t.press = { dir: unit(throttle), at: t.at!, along: 0, course };
        }
        t.throttle = throttle;
        const drawn = prediction.render(fields as never, { snapDistance }) as unknown as Vector;
        const e = prediction.entity;
        const vel = e ? read(source.velocity(e as unknown as ClientEntity<K>)) : fields.map(() => 0);
        // A tick stepped and not drawn may have gone another way, which drawing still has to
        // follow, so the simulation's direction counts as new.
        if (prediction.tick - t.tick > 1) t.dirSince = now;
        if (e) this.step(t, prediction.tick, read(e as unknown as Vector), vel, angles);
        this.local(t, now, read(drawn), vel, input, angles);
      },
    });
  }

  /** Watches the entities of an interpolator's kind, drawn by `get()` once per frame. */
  interpolated<K extends Kind<any>>(label: string, client: RoomClient<any, any>, interpolator: Interpolator<K, any>, source: RemoteSource<K> = {}): void {
    this.remote(label, "interpolated", client, interpolator.kind, interpolator.fields, (e) => interpolator.get(e) as unknown as Vector, source);
  }

  /** Watches the entities of a reckoner's kind, drawn by `get()` once per frame. */
  reckoned<K extends Kind<any>>(label: string, client: RoomClient<any, any>, reckoner: Reckoner<K, any>, source: RemoteSource<K> = {}): void {
    this.remote(label, "reckoned", client, reckoner.kind, reckoner.fields, (e) => reckoner.get(e) as unknown as Vector, source);
  }

  /** One drawn frame at `now`, in ms: draws every watched source and measures it. */
  frame(now: number): void {
    if (this.lastAt !== undefined && now - this.lastAt < PAUSE_MS) this.longestMs = Math.max(this.longestMs, now - this.lastAt);
    this.lastAt = now;
    for (const s of this.sources) s.frame(now);
  }

  /** Each source's findings, a few lines each. */
  report(): string {
    return this.sources.map((s) => describe(s.label, s.result())).join("\n");
  }

  private remote<K extends Kind<any>>(
    label: string,
    kind: "interpolated" | "reckoned",
    client: RoomClient<any, any>,
    entityKind: K,
    fields: readonly string[],
    draw: (e: ClientEntity<K>) => Vector,
    source: RemoteSource<K>,
  ): void {
    const tracks = new Map<number, RemoteTrack>();
    const result = new Counts(kind);
    // A second's states, and for a reckoned entity those that arrive after its frames too.
    const keep = Math.max(1, this.opts.tickRate) * (kind === "reckoned" ? 3 : 1);
    const angles = anglesOf(entityKind, fields);
    const read = (v: Vector) => fields.map((f) => v[f] ?? 0);
    const watched = () => [...client.entities.all(entityKind)].filter((e) => source.filter?.(e as ClientEntity<K>) ?? true) as ClientEntity<K>[];
    const track = (id: number) => {
      let t = tracks.get(id);
      if (!t) tracks.set(id, (t = { at: undefined, drawn: undefined, result, states: [], last: undefined, waiting: [] }));
      return t;
    };
    client.addEventListener("update", () => {
      const seen = new Set<number>();
      for (const e of watched()) {
        seen.add(e.id);
        const t = track(e.id);
        const pos = read(e as unknown as Vector);
        let vel: number[];
        if (source.velocity) vel = read(source.velocity(e));
        else vel = t.last && client.tick > t.last.tick ? diff(pos, t.last.pos, angles).map((d) => (d * this.opts.tickRate) / (client.tick - t.last!.tick)) : fields.map(() => 0);
        t.last = { pos, tick: client.tick };
        t.states.push({ pos, vel, at: this.lastAt ?? 0 });
        if (t.states.length > keep) t.states.shift();
      }
      for (const id of tracks.keys()) if (!seen.has(id)) tracks.delete(id);
    });
    this.sources.push({
      label,
      result: () => result.result,
      frame: (now) => {
        for (const e of watched()) this.remoteFrame(track(e.id), kind, now, read(draw(e)), angles);
      },
    });
  }

  // The course is taken from the steps rather than from frames, which land at any point of a
  // tick: a step's velocity changes by the same amount each tick while the acceleration holds.
  private course(t: LocalTrack, angles: readonly boolean[]): Press["course"] {
    const last = t.steps.get(t.tick);
    const before = t.steps.get(t.tick - 1);
    if (!last || !before) return undefined;
    const tickS = this.tickMs / 1000;
    return { tick: t.tick, pos: last.pos, step: diff(last.pos, before.pos, angles), change: sub(last.vel, before.vel).map((v) => v * tickS) };
  }

  private step(t: LocalTrack, tick: number, pos: number[], vel: number[], angles: readonly boolean[]): void {
    const from = t.steps.get(t.tick);
    // Ticks stepped between two frames are filled in at an even acceleration, which is how the
    // stepper's velocity says it went from one to the other.
    const m = tick - t.tick;
    if (from) {
      const change = sub(vel, from.vel).map((v) => v / m);
      const span = diff(pos, from.pos, angles);
      for (let i = Math.max(1, m - STEPS_KEPT); i < m; i++) {
        const bend = change.map((c) => (c * (this.tickMs / 1000) * i * (m - i)) / 2);
        t.steps.set(t.tick + i, { pos: from.pos.map((p, k) => p + (span[k]! * i) / m - bend[k]!), vel: from.vel.map((v, k) => v + change[k]! * i) });
      }
    }
    t.steps.set(tick, { pos, vel });
    for (const k of t.steps.keys()) if (k <= tick - STEPS_KEPT) t.steps.delete(k);
    t.tick = tick;
  }

  private local(t: LocalTrack, now: number, drawn: number[], vel: number[], input: number[], angles: readonly boolean[]): void {
    const r = t.result;
    const prev = t.drawn;
    const dt = t.at === undefined ? 0 : (now - t.at) / 1000;
    t.at = now;
    t.drawn = drawn;
    if (!t.vel || !same(vel, t.vel)) {
      if (!t.vel || !same(unit(vel), unit(t.vel))) t.dirSince = now;
      t.vel = vel;
      t.velSince = now;
    }
    if (!this.moving(vel) && len(input) === 0) t.stoppedSince ??= now;
    else t.stoppedSince = undefined;
    if (!prev || drawn.some(Number.isNaN)) return;
    const step = diff(drawn, prev, angles);
    t.dx = step;
    // Counted while settling too, since that's where teleports and corrections happen.
    this.slide(r.slides, step, dt);
    if (!this.counting) {
      t.press = undefined;
      return;
    }
    const frameMs = dt * 1000;
    if (t.press && this.gain(t, t.press, step, drawn, angles) > this.eps) {
      r.startDelay.add(now - t.press.at);
      t.press = undefined;
    }
    // A drawn step against the simulation's direction is a rubber band, once that direction has
    // held longer than drawing trails the simulation: up to a tick.
    const dir = unit(vel);
    const held = now - t.dirSince > this.tickMs + frameMs;
    const back = -dot(step, dir);
    if (this.moving(vel) && held && back > this.eps) r.rubberBands.add(back);
    if (t.stoppedSince !== undefined && now - t.stoppedSince > this.tickMs + frameMs && len(step) > this.eps) r.drift.add(len(step));
    // Two ticks: drawing trails the newest step by one, and by up to two while the lead falls.
    if (this.moving(vel) && dt > 0 && now - t.velSince > 2 * this.tickMs + frameMs) {
      r.uneven.add(len(sub(step.map((d) => d / dt), vel)) / len(vel), now);
    }
  }

  // How much further a press's way the frame is drawn than it would be without the press: than
  // the step at the press, or for a throttle, than the course at the point drawn between steps.
  private gain(t: LocalTrack, press: Press, step: number[], drawn: number[], angles: readonly boolean[]): number {
    const c = press.course;
    if (!c) return dot(step, press.dir) - press.along;
    // Where the course has the step at tick `k`: on at the same change of velocity each tick, and
    // back to the step before the press, which the steps drawn just after it are still between.
    const course = (k: number) => {
      const n = k - c.tick;
      return c.pos.map((p, i) => p + n * c.step[i]! + ((n * (n + 1)) / 2) * c.change[i]!);
    };
    // Drawing goes between steps on straight lines, at a time a game can't see, so the point
    // drawn is matched to the nearest point between steps.
    let nearest = Infinity;
    let gain = 0;
    for (let k = t.tick - STEPS_KEPT; k < t.tick; k++) {
      const a = t.steps.get(k);
      const b = t.steps.get(k + 1);
      if (!a || !b) continue;
      const from = diff(a.pos, drawn, angles);
      const seg = diff(b.pos, a.pos, angles);
      const l2 = dot(seg, seg);
      const f = l2 === 0 ? 0 : Math.min(1, Math.max(0, -dot(from, seg) / l2));
      const d = len(from.map((v, i) => v + f * seg[i]!));
      if (d < nearest) {
        nearest = d;
        const [ca, cb] = [course(k), course(k + 1)];
        gain = dot(
          diff(
            drawn,
            ca.map((v, i) => v + f * (cb[i]! - v)),
            angles,
          ),
          press.dir,
        );
      }
    }
    return gain;
  }

  private remoteFrame(t: RemoteTrack, kind: "interpolated" | "reckoned", now: number, drawn: number[], angles: readonly boolean[]): void {
    const r = t.result;
    const prev = t.drawn;
    const dt = t.at === undefined ? 0 : (now - t.at) / 1000;
    t.at = now;
    t.drawn = drawn;
    const window = Math.max(4, Math.ceil(0.4 * this.opts.tickRate));
    if (kind === "reckoned") this.judgeReckoned(t, now, window);
    if (!prev || drawn.some(Number.isNaN) || t.states.length < window) return;
    const step = diff(drawn, prev, angles);
    this.slide(r.slides, step, dt);
    // A reckoned entity is drawn ahead of the room's states, so its frame waits for those of the
    // time it drew, which say whether a turn the stepper knew came then.
    if (kind === "reckoned") {
      t.waiting.push({ at: now, step, dt, counting: this.counting });
      return;
    }
    if (!this.counting) return;
    // Judged by the states around what's drawn: the last 0.4 s all at one velocity is a steady
    // run it should be drawing steadily.
    this.judge(r, t.states.slice(-window), step, dt, now);
    let out = 0;
    drawn.forEach((v, i) => {
      // An angle's range wraps, so a turn across it isn't outside it.
      if (angles[i]) return;
      const lo = Math.min(...t.states.map((s) => s.pos[i]!));
      const hi = Math.max(...t.states.map((s) => s.pos[i]!));
      out = Math.max(out, lo - v, v - hi);
    });
    if (out > this.eps) r.overshoots.add(out);
  }

  /** Counts a rubber band or an uneven step against `states`, when they all share a velocity that moves. */
  private judge(r: Counts, states: RemoteTrack["states"], step: number[], dt: number, at: number): void {
    const vel = states[0]?.vel;
    if (!vel || !this.moving(vel) || !states.every((s) => near(s.vel, vel))) return;
    const back = -dot(step, unit(vel));
    if (back > this.eps) r.rubberBands.add(back);
    if (dt > 0) r.uneven.add(len(sub(step.map((d) => d / dt), vel)) / len(vel), at);
  }

  /** Judges the reckoned frames whose wait is over, by the states that arrived around them. */
  private judgeReckoned(t: RemoteTrack, now: number, window: number): void {
    while (t.waiting.length > 0 && t.waiting[0]!.at + RECKON_WAIT_MS <= now) {
      const f = t.waiting.shift()!;
      if (!f.counting) continue;
      const around = t.states.filter((s) => s.at >= f.at - 400 && s.at <= f.at + RECKON_WAIT_MS);
      if (around.length >= window) this.judge(t.result, around, f.step, f.dt, f.at);
    }
  }

  private slide(slides: Counter, step: number[], dt: number): void {
    const d = len(step);
    // A step most of the snap distance long is a correction snapped, not smeared.
    if (dt > 0 && d / dt > this.slideSpeed && d < 0.8 * this.snap) slides.add(d);
  }
}

/** The most of each artifact `expectSmooth` allows; each is 0 by default unless said otherwise. */
export interface SmoothLimits {
  /**
   * For predicted sources, in ms; a tick plus two of the longest frames by default, since a press
   * waits for the next tick's sample and shows in the frame after.
   */
  startDelay?: number;
  rubberBands?: number;
  drift?: number;
  slides?: number;
  overshoots?: number;
  /** The worst frame's share off a held speed for predicted sources; 0.15 by default, since drawing eases up to 10% to follow a change of lead. */
  uneven?: number;
  /** The same for interpolated and reckoned sources; 0.25 by default. */
  remoteUneven?: number;
}

/**
 * Fails, with every source's findings in the message, when a probe counted more of an artifact
 * than `limits` allows.
 */
export function expectSmooth(probe: SmoothnessProbe, limits: SmoothLimits = {}): void {
  const tickMs = 1000 / probe.tickRate;
  const frame = probe.longestFrameInterval;
  const failures: string[] = [];
  for (const [label, r] of Object.entries(probe.results)) {
    const over = (what: string, found: number, most: number, unit = "") => {
      if (found > most + 1e-9) failures.push(`${label}: ${what} ${+found.toFixed(3)}${unit}, at most ${+most.toFixed(3)}${unit}`);
    };
    over("rubber bands", r.rubberBands.count, limits.rubberBands ?? 0);
    over("slides", r.slides.count, limits.slides ?? 0);
    if (r.kind === "predicted") {
      over("start delay", r.startDelay.worst, limits.startDelay ?? tickMs + 2 * frame, " ms");
      over("drift after stopping", r.drift.count, limits.drift ?? 0);
      over("worst uneven frame", r.uneven.worst, limits.uneven ?? 0.15);
    } else {
      over("overshoots", r.overshoots.count, limits.overshoots ?? 0);
      over("worst uneven frame", r.uneven.worst, limits.remoteUneven ?? 0.25);
    }
  }
  if (failures.length > 0) throw new Error(`Drawn movement isn't smooth:\n  ${failures.join("\n  ")}\n\n${probe.report()}`);
}

function describe(label: string, r: SmoothnessResult): string {
  const lines = [`${label} (${r.kind})`];
  if (r.kind === "predicted") lines.push(`  start delay      ${fmt(r.startDelay, "ms")}`);
  lines.push(`  rubber bands     ${fmt(r.rubberBands, "")}`);
  if (r.kind === "predicted") lines.push(`  drift after stop ${fmt(r.drift, "")}`);
  if (r.kind === "interpolated") lines.push(`  overshoots       ${fmt(r.overshoots, "")}`);
  lines.push(`  slides           ${fmt(r.slides, "")}`);
  lines.push(
    `  uneven           ${r.uneven.frames ? `${(r.uneven.mean * 100).toFixed(0)}% off a held speed on average, worst frame ${(r.uneven.worst * 100).toFixed(0)}% at ${Math.round(r.uneven.worstAt ?? 0)} ms (${r.uneven.frames} frames)` : "no held speed yet"}`,
  );
  return lines.join("\n");
}

const fmt = (s: Tally, unit: string) => (s.count ? `${s.count}x, mean ${s.mean.toFixed(1)}${unit && ` ${unit}`}, worst ${s.worst.toFixed(1)}${unit && ` ${unit}`}` : "none");
