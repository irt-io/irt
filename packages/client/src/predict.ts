import { applyPatches, coerce, defaultValue, encodeClient, type Entity, type FieldType, INPUT_WINDOW, type Kind, type Op, type Quat, PRIVATE_ID, RECKON_BEHIND_PROTOCOL, type Stepper, type ValuesOf, type World, type WorldEntity } from "@irtio/protocol";
import type { RoomClient } from "./client.js";
import { type Drift, DriftTracker } from "./drift.js";
import { TypedEventTarget } from "./events.js";
import type { ClientEntity, Copyable, EntityEvent } from "./store.js";
import type { Clock } from "./transport.js";

/** Inputs sent with each new one, so a lost or late message costs nothing. */
const REPEAT = 4;
const MAX_UNACKED = 64;
/** The share of a misprediction left after each tick's time of smoothing. */
const SMOOTHING = 0.8;
/** Ticks ahead of the room's estimated clock an input is sent for, beyond half the round trip. */
const LEAD = 2;
/** Ticks the driver samples at once to catch up after the page was paused; the rest are skipped. */
const MAX_CATCH_UP = 4;
/**
 * After inputs arrive late, how long the lead they needed is held before falling, and then how
 * often it falls by a tick. Held long enough that late inputs that come back every few seconds,
 * as on bursty wifi, find it still there.
 */
const LATE_HOLD_MS = 10_000;
const LATE_FALL_MS = 2000;
/** How often the lead may fall by a tick, so a round trip that wavers doesn't move it back and forth. */
const LEAD_FALL_MS = 1000;
/**
 * Past this long without drawing, the page was paused or hidden, so what interpolation and
 * reckoning last drew is long gone from the screen and nothing eases from it: easing would
 * draw the whole time missed as a glide.
 */
const UNSEEN_MS = 250;
/** How fast the drawn timeline follows a change of lead, as a share of the time passing. */
const DRAW_SLEW = 0.1;
/** Ticks of stepped values `render` keeps to draw between. */
const HISTORY = 32;
/**
 * Ticks past its newest step a reckoner draws an entity at most. Drawing is up to a tick past it,
 * and up to half a tick more for a moment after a jump of the room's clock, since the lead takes
 * the jump in whole ticks and the drawn lead as it was.
 */
const RECKON_AHEAD = 1.5;
/** Ticks either side of a predicted event the room's emit may land and still confirm it, unless a handler sets its own. */
const EVENT_WINDOW = 2;
const encoder = new TextEncoder();
const EMPTY = new Uint8Array(0);
/** A scratch view's overlay, for reckoning to tell the fields a step wrote. */
const OVERLAY = Symbol("overlay");

type Predicted = WorldEntity & Copyable & { readonly values: unknown[] };

/** A copy of the predicted entity; `wrote` hears each field a step writes. */
function predictedCopy(source: Entity, wrote: (field: number) => void): Predicted {
  const kind = source.kind;
  const values = kind.fields.map((f) => {
    const v = (source as unknown as Record<string, unknown>)[f.name];
    return v instanceof Uint8Array ? v.slice() : v;
  });
  const obj = { id: source.id, kind } as unknown as Predicted;
  Object.defineProperty(obj, "values", { value: values });
  Object.defineProperty(obj, "toJSON", { value: () => plainValues(obj) });
  Object.defineProperty(obj, "patch", {
    value: (name: string, offset: number, bytes: Uint8Array) => {
      const i = bytesField(kind, name);
      values[i] = applyPatches(values[i] as Uint8Array, [{ offset, bytes }]);
      wrote(i);
    },
  });
  kind.fields.forEach((f, i) => {
    Object.defineProperty(obj, f.name, {
      get: () => values[i],
      set: (v: unknown) => {
        values[i] = coerce(f.type, v, `${kind.name}.${f.name}`, f.max);
        wrote(i);
      },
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

function plainValues(e: Entity): Record<string, unknown> {
  const out: Record<string, unknown> = { id: e.id, kind: e.kind.name };
  for (const f of e.kind.fields) out[f.name] = (e as unknown as Record<string, unknown>)[f.name];
  return out;
}

/**
 * A writable view of a remote entity; writes land in an overlay, which joins `written` so it's
 * cleared when the prediction next replays from the room's state.
 */
function scratchView(source: Entity, written: Set<Map<number, unknown>>): WorldEntity {
  const kind = source.kind;
  const overlay = new Map<number, unknown>();
  const obj = { id: source.id, kind } as unknown as WorldEntity;
  Object.defineProperty(obj, OVERLAY, { value: overlay });
  const read = (i: number) => (overlay.has(i) ? overlay.get(i) : (source as unknown as Record<string, unknown>)[kind.fields[i]!.name]);
  Object.defineProperty(obj, "patch", {
    value: (name: string, offset: number, bytes: Uint8Array) => {
      const i = bytesField(kind, name);
      overlay.set(i, applyPatches(read(i) as Uint8Array, [{ offset, bytes }]));
      written.add(overlay);
    },
  });
  kind.fields.forEach((f, i) => {
    Object.defineProperty(obj, f.name, {
      get: () => read(i),
      set: (v: unknown) => {
        overlay.set(i, coerce(f.type, v, `${kind.name}.${f.name}`, f.max));
        written.add(overlay);
      },
      enumerable: true,
    });
  });
  return obj;
}

export interface PredictOptions<I, R, K extends Kind<any> = Kind> {
  /** Picks the predicted entity from the client's view, such as the local player's. */
  find: (room: R) => Entity<K> | undefined;
  /**
   * Returns this tick's input, given the prediction it belongs to. The prediction calls it once
   * per room tick by the client's estimate of the room's clock, first at the next tick after
   * `predict` returns. `prediction.entity` is set whenever `find` finds the entity.
   */
  sample?: (prediction: Prediction<I, K>) => I;
  /**
   * Whether an input means the same as sending none, such as standing still. Such an input isn't
   * sent once the room has acknowledged every input sent before it, and both sides step that tick
   * with no input, so the stepper must treat a missing input as this one.
   */
  idle?: (input: I) => boolean;
  /** Logs a console warning each time the drift's verdict turns `diverging`, naming the fields. */
  warnOnDivergence?: boolean;
}

/** A misprediction: the room's state differed from the prediction in fields the stepper writes. */
export interface Misprediction {
  /** The room tick of the state the prediction replayed from. */
  tick: number;
  /** The fields of the predicted entity that differed. */
  fields: string[];
  /** For numeric fields, the prediction's value less the replayed one, which `render` smooths away. */
  delta: Record<string, number>;
}

/** What a prediction does with one event kind for the local player; see `Prediction.onEvent`. */
export interface EventHandlers<V> {
  /** The live step emitted it: play the effect. Replays of the step don't call it again. */
  predict?(values: V, tick: number): void;
  /** The room emitted it too, at `tick`, within the window of the prediction's tick. */
  confirm?(predicted: V, room: V, tick: number): void;
  /** The room didn't emit it within the window: undo what `predict` showed, if anything. */
  reject?(values: V, tick: number): void;
  /** The room emitted it at `tick` and the prediction didn't: play it late. */
  unpredicted?(room: V, tick: number): void;
  /**
   * Ticks either side of the predicted tick the room's emit may land and still confirm it; 2 by
   * default. With several handlers for one kind, the widest window holds for all of them.
   */
  window?: number;
}

/** An event of the local player's, predicted and awaiting the room's, or the room's awaiting a late prediction. */
interface PendingEvent {
  kind: Kind;
  tick: number;
  values: Record<string, unknown>;
}

/** A tick the prediction stepped ahead of the room: a sent input, with its sequence number, or an idle tick that wasn't sent. */
interface Step<I> {
  seq: number | undefined;
  /** Whether the input was idle, sent or not. */
  idle: boolean;
  tick: number;
  view: number;
  reckon: number;
  input: I | undefined;
  payload: Uint8Array;
  values: unknown[];
}

/**
 * Client-side prediction of one entity, usually the local player. Read `entity` for game logic
 * and `render` for drawing, which smooths mispredictions.
 *
 * The stepper runs on a prediction world: the predicted entity is writable, and every other
 * entity is a copy whose writes last until the prediction next replays from the room's state, so
 * an edit a step makes holds while its input is unacknowledged. Don't mutate `bytes` values in
 * place; use `patch`, since they are the client's own.
 */
/** The events a prediction fires, by type, for `addEventListener`. */
export interface PredictionEventMap {
  /** A replay found the room's state different from the prediction; the misprediction is in `detail`. */
  mispredict: CustomEvent<Misprediction>;
}

export class Prediction<I, K extends Kind<any> = Kind> extends TypedEventTarget<PredictionEventMap> {
  private lastTick = 0;
  /** Ticks stepped ahead of the room's state, oldest first. */
  private steps: Step<I>[] = [];
  private predicted: Predicted | undefined;
  /** Fields of the predicted entity a step has written; the room's changes to the rest are adopted as they come. */
  private readonly stepped = new Set<number>();
  private correction = new Map<string, number>();
  /** For quat fields, the rotation `render` applies to the prediction, smoothed toward none like `correction`. */
  private readonly turn = new Map<string, Quat>();
  private readonly reckoners = new Set<Reckoner<any, any>>();
  /** The time, in ticks, a reckoner last drew an entity at; undefined until one does. */
  private reckonDrawn: number | undefined;
  private timer: unknown;
  /** With `sample`, steps the ticks the room's clock has reached now rather than at the next timer. */
  private due: (() => void) | undefined;
  private stopped = false;
  private readonly handlers = new Map<Kind, Set<EventHandlers<any>>>();
  /** Events the live steps emitted that the room hasn't settled, oldest first. */
  private predictedEvents: PendingEvent[] = [];
  /** Events the room emitted that no prediction matched yet, held in case one comes a tick late. */
  private roomEvents: PendingEvent[] = [];
  private readonly drifting = new DriftTracker();
  /** Whether the warning fired since the verdict was last `matched`, so it fires once per stretch of divergence. */
  private warned = false;
  /** How many replays found the room's state different from the prediction in a field the stepper writes. */
  mispredictions = 0;
  /** Ticks ahead of the room's clock inputs are sent for; see `lead`. 0 before the first. */
  private steer = 0;
  private steerAt = 0;
  /** The room client's `clockJumps` as of the last jump `steer` and `drawLead` took up. */
  private jumpsSeen = 0;
  /** The lead the round trip and late inputs call for now, which `steer` falls to a tick at a time. */
  private want = 0;
  /**
   * Ticks of `steer` past `want` that a jump of the room's clock put there. They fall a tick in
   * the time drawing eases one back, rather than a tick each LEAD_FALL_MS: they're no wavering
   * round trip, and at 60 ticks a second a room host that stalled half a second would otherwise
   * keep every press that much later for half a minute. No faster even where a player standing
   * still lets drawing catch up at once, since the prediction steps no tick while the lead falls
   * by one, and a press then waits for every tick it fell by.
   */
  private jumpLead = 0;
  /**
   * The lead inputs that arrived after their tick lately needed: the lead they were sent with and
   * how late they were. Held LATE_HOLD_MS, then let go a tick each LATE_FALL_MS.
   */
  private lateLead = 0;
  private lateAt = 0;
  /** The last input sequence sent before the lead last rose for late inputs; later ones may raise it again. */
  private lateAfter = 0;
  private lastSeq = 0;
  /**
   * The tick each recent input was sent for and the room tick it was sent at, by sequence, to tell
   * a late ack from an on-time one; kept apart from `steps`, which a state update may drop before
   * its ack arrives. Inputs sent before the first pong aren't, being late by design while the
   * round trip is unknown.
   */
  private sent = new Map<number, { tick: number; at: number }>();
  /** The room tick the last input message went at. */
  private sentAt = 0;
  /** The predicted entity's values after each recent step, oldest first, which `render` draws between. */
  private history: { tick: number; values: unknown[] }[] = [];
  /** The lead `render` draws with, easing toward `steer` so a change of lead doesn't jump the player. */
  private drawLead: { ticks: number; at: number } | undefined;
  /** The lead reckoned entities are drawn at; see `reckonedLead`. */
  private reckonLead: { ticks: number; at: number } | undefined;
  /** The input sequence the last ack acknowledged. */
  private ackedSeq = 0;

  /** The numeric fields `render` last returned, and of which entity. */
  private shown: { id: number; values: Map<string, number> } | undefined;
  /** `shown` as of the last reset, which the next `render` goes on from. */
  private carried: { id: number; values: Map<string, number> } | undefined;
  /** Every field `render` has drawn, as a game may draw some fields with one call and some with another. */
  private readonly drawnFields = new Set<string>();
  /** When `smooth` last shrank the corrections. */
  private smoothedAt: number | undefined;
  /** The tick of the room's state the prediction last replayed from. */
  private replayedAt: number | undefined;

  /** @internal */
  constructor(
    private readonly room: RoomClient<any, any>,
    private readonly clock: Clock,
    private readonly stepper: Stepper<I>,
    private readonly find: () => Entity | undefined,
    sample: ((prediction: Prediction<I, K>) => I) | undefined,
    private readonly idle: ((input: I) => boolean) | undefined,
    private readonly warnOnDivergence = false,
  ) {
    super();
    if (sample) this.drive(() => sample(this));
  }

  /** The predicted entity, ahead of the room by the inputs it hasn't acknowledged. */
  get entity(): (Entity<K> & Copyable<K>) | undefined {
    return this.predicted as unknown as (Entity<K> & Copyable<K>) | undefined;
  }

  /**
   * Ticks stepped ahead of the room's state: inputs sent and not yet acknowledged, and idle ticks
   * not sent. With `sample` it stays around LEAD (2) plus half the round trip in ticks, because
   * inputs are sent ahead of the room's clock. Idle ticks are dropped only when a state update
   * arrives, so in a room where nothing changes it climbs to 64 and stays there.
   */
  get pending(): number {
    return this.steps.length;
  }

  /**
   * The room tick of the last input, which the predicted entity has been stepped through: the
   * local player's timeline. With `sample` it advances every tick, in a room that sends no state
   * updates too, about LEAD (2) plus half the round trip ahead of `serverTick()`. 0 before the
   * first input and after a reconnect until the next one.
   */
  get tick(): number {
    return this.lastTick;
  }

  /**
   * Whether the prediction agrees with the room: the predicted entity equals the room's last
   * state, so the unacknowledged inputs move nothing. `render` may still be smoothing away an
   * earlier misprediction. False until the predicted entity is found.
   */
  get settled(): boolean {
    const p = this.predicted;
    const source = this.find() as unknown as Record<string, unknown> | undefined;
    if (!p || !source || source.id !== p.id) return false;
    return p.kind.fields.every((f, i) => {
      const a = p.values[i];
      const b = source[f.name];
      return typeof a === "number" ? a === b : JSON.stringify(a) === JSON.stringify(b);
    });
  }

  /** A summary of recent mispredictions, as of the room's clock. */
  get drift(): Drift {
    const rate = this.room.tickRate;
    return this.drifting.read(rate > 0 ? Math.floor(this.room.serverTick()) : 0, rate);
  }

  /** Drops the mispredictions `render` is smoothing, so it draws the prediction as it is, such as after a respawn. */
  snap(): void {
    this.correction.clear();
    this.turn.clear();
    // A respawn or teleport is a misprediction by design, not drift.
    this.drifting.reset();
  }

  /**
   * Draws remote entities of `kind` as the stepper moves them on the prediction world: on this
   * prediction's timeline, where the room will have them when the local player's input arrives.
   * For entities that move without input, such as projectiles; an entity no step moves is drawn
   * as the room last sent it.
   */
  reckon<RK extends Kind<any>, F extends SmoothField<RK>>(kind: RK, fields: readonly F[]): Reckoner<RK, F> {
    const r = new Reckoner<RK, F>(
      this.room,
      kind,
      fields,
      (e) => {
        const v = this.view(e) as unknown as Record<string | symbol, unknown>;
        return { values: v, written: v[OVERLAY] as Map<number, unknown> | undefined };
      },
      () => this.lastTick && this.room.serverTick() + this.reckonedLead() - this.reckonBehind(),
      (at) => (this.reckonDrawn = at),
      () => this.clock.now(),
    );
    this.reckoners.add(r);
    return r;
  }

  /** @internal Whether it still samples or takes pushes: not stopped. */
  get running(): boolean {
    return !this.stopped;
  }

  /** Stops sampling inputs and taking pushes, and releases the stepper's world. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.clock.clearTimeout(this.timer);
    this.stepper.release?.(this.world);
  }

  /**
   * Scratch views of the entities steps reached, kept across steps since making one per entity
   * per step costs more than a physics step in a world of a few hundred entities.
   */
  private views = new WeakMap<Entity, WorldEntity>();
  /** The overlays of views written since the last replay. */
  private written = new Set<Map<number, unknown>>();
  /** One object for the life of the prediction, so a stepper can key caches by it as on the room. */
  private readonly world: World & { predicted: WorldEntity | undefined; stateTick: number; live: boolean } = {
    all: (kind) => this.viewsOf(kind),
    get: (id) => {
      // The room has a private state per player and no single one, so neither world has it.
      if (id === PRIVATE_ID) return undefined;
      const e = this.room.entities.get(id) as Entity | undefined;
      return e && this.view(e);
    },
    predicted: undefined,
    stateTick: 0,
    live: false,
    emit: (event, values, opts) => this.emit(event, values, opts.by),
  };
  /** The tick of the step running, for the events it emits. */
  private stepTick = 0;

  private *viewsOf<K extends Kind<any>>(kind: K): Iterable<WorldEntity<K>> {
    if (kind === this.room.schema.private) return;
    for (const e of this.room.entities.all(kind)) yield this.view(e) as WorldEntity<K>;
  }

  private view(e: Entity): WorldEntity {
    const p = this.predicted;
    if (p && e.id === p.id) return p;
    let v = this.views.get(e);
    if (!v) this.views.set(e, (v = scratchView(e, this.written)));
    return v;
  }

  private step(s: Step<I>, live: boolean): void {
    this.world.predicted = this.predicted;
    this.world.stateTick = this.room.tick;
    this.world.live = live;
    this.stepTick = s.tick;
    const inputs = s.input === undefined ? new Map<string, I>() : new Map([[this.room.player, s.input]]);
    this.stepper.step(this.world, inputs, 1 / this.room.tickRate, s.tick);
    for (const r of this.reckoners) r.stepped(s.tick);
    this.remember(s.tick);
  }

  private remember(tick: number): void {
    const p = this.predicted;
    if (!p) return;
    while (this.history.length > 0 && this.history[this.history.length - 1]!.tick >= tick) this.history.pop();
    this.history.push({ tick, values: p.values.slice() });
    if (this.history.length > HISTORY) this.history.shift();
  }

  /**
   * Ticks ahead of the room's estimated clock an input sent now is for: LEAD and half the latest
   * round trips, or the lead inputs that lately arrived late needed, whichever is more. It rises
   * at once and falls a tick at a time.
   */
  private lead(): number {
    this.takeJumps();
    const now = this.clock.now();
    if (this.lateLead > 0 && now - this.lateAt >= LATE_HOLD_MS) {
      this.lateLead--;
      this.lateAt = now - LATE_HOLD_MS + LATE_FALL_MS;
    }
    const want = Math.max(LEAD + Math.ceil(this.room.recentRtt() / 2 / (1000 / this.room.tickRate)), this.lateLead);
    this.want = want;
    if (want >= this.steer) {
      this.steer = want;
      this.steerAt = now;
      this.jumpLead = 0;
    } else if (now - this.steerAt >= (this.jumpLead > 0 ? 1000 / this.room.tickRate / DRAW_SLEW : LEAD_FALL_MS) && (this.drawLead?.ticks ?? 0) <= this.steer - 1) {
      // Only once render's timeline has eased a tick back, or it would run past the last step
      // and hold the player still for the tick with none.
      this.steer--;
      this.steerAt = now;
      if (this.jumpLead > 0) this.jumpLead--;
    }
    return this.steer;
  }

  /**
   * The tick `render` draws at, a tick behind the prediction's present so there's a step either
   * side of it; undefined before the first step. With `peek`, as for a replay's correction, the
   * drawn lead's easing isn't moved on: only drawing does that.
   */
  private drawTick(peek = false): number | undefined {
    if (this.steer === 0 || this.history.length === 0) return undefined;
    return this.room.serverTick() + this.drawnLead(peek) - 1;
  }

  /**
   * The lead drawing goes by: `steer` eased by DRAW_SLEW, so a change of lead speeds up or
   * slows down what's drawn rather than jumping it a tick; at once where the predicted entity
   * stands still from one to the other, since then nothing drawn jumps.
   */
  private drawnLead(peek = false): number {
    this.takeJumps();
    if (this.steer === 0) return 0;
    const now = this.clock.now();
    const d = this.drawLead;
    // While the lead falls, a tick under it at most, so the player isn't drawn further behind
    // its own steps than that before the lead's next tick down; and only once that's nearly due,
    // since drawn a tick under the lead every press shows a tick later.
    const tickMs = 1000 / this.room.tickRate;
    const target = this.drawnLeadTarget(now);
    let ticks = target;
    if (d) {
      ticks = eased(d, target, now, tickMs);
      // Eased, a rise of the lead after late inputs draws the player that many ticks late for
      // seconds, a delay on every press, though a player standing still could have caught up.
      const from = this.room.serverTick() - 1;
      if (ticks !== target && this.still(from + Math.min(d.ticks, target), from + Math.max(d.ticks, target))) ticks = target;
      // Never past the newest step while the prediction waits for the room's clock, as after a
      // jump past what the room holds inputs for: drawn there anyway, and eased down from past it,
      // the player would be drawn a step a tick at a time. Not while it's yet to catch up, as in a
      // frame drawn after a hitch before its timer runs, whose newest step is behind.
      const st = this.room.serverTick();
      if (this.lastTick >= Math.floor(st) + this.steer) ticks = Math.min(ticks, this.lastTick + 1 - st);
    }
    // Eased only from what was drawn: replays between frames, or before the first, would
    // otherwise start the easing from a lead nothing showed, and a press then shows late.
    if (!peek) this.drawLead = { ticks, at: now };
    return ticks;
  }

  /** The lead `drawnLead` eases toward. */
  private drawnLeadTarget(now: number): number {
    const due = this.jumpLead > 0 || now - this.steerAt >= LEAD_FALL_MS - 1000 / this.room.tickRate / DRAW_SLEW;
    return due ? Math.max(Math.min(this.steer, this.want), this.steer - 1) : this.steer;
  }

  /**
   * How many ticks behind its lead reckoned entities are drawn: one, as `render` draws the local
   * player, so there's a step either side of the time drawn and nothing is drawn past where the
   * stepper turns or stops it. A room older than RECKON_BEHIND_PROTOCOL reads the reckon fraction
   * from a tick later, so for it they're drawn at the lead.
   */
  private reckonBehind(): number {
    return this.room.protocol >= RECKON_BEHIND_PROTOCOL ? 1 : 0;
  }

  /**
   * The lead reckoned entities are drawn at: `drawnLead`'s target, only ever eased. They move
   * on their own, so catching up at once while the local player stands still, or holding at the
   * newest step, would jump them.
   */
  private reckonedLead(): number {
    this.takeJumps();
    if (this.steer === 0) return 0;
    const now = this.clock.now();
    const target = this.drawnLeadTarget(now);
    const d = this.reckonLead;
    const ticks = d ? eased(d, target, now, 1000 / this.room.tickRate) : target;
    this.reckonLead = { ticks, at: now };
    return ticks;
  }

  /**
   * Whether every step of the history from tick `from` to `to` draws the same, in every field
   * `render` has drawn, and the history reaches `to`.
   */
  private still(from: number, to: number): boolean {
    const h = this.history;
    const kind = this.predicted?.kind;
    if (!kind || this.drawnFields.size === 0 || h.length === 0 || h[h.length - 1]!.tick < to) return false;
    const fields = [...this.drawnFields].map((f) => kind.fieldIndex.get(f)!);
    let first: unknown[] | undefined;
    for (const step of h) {
      if (step.tick < Math.floor(from)) continue;
      if (step.tick > Math.ceil(to)) break;
      if (!first) first = step.values;
      else if (fields.some((i) => !same(step.values[i], first![i]))) return false;
    }
    return first !== undefined;
  }

  /**
   * Carries a jump in the estimate of the room's clock in the lead, so the inputs' ticks and what's
   * drawn go on from where they were; the lead then falls back as fast as drawing eases, or rises at once,
   * as for a change of round trip. A stalled room host that skipped ticks would otherwise draw the
   * player back by them.
   */
  private takeJumps(): void {
    const jump = this.room.clockJumps - this.jumpsSeen;
    if (jump === 0) return;
    this.jumpsSeen = this.room.clockJumps;
    if (this.steer === 0) return;
    // Rounded down, so the lead stays at or past the drawn lead, which takes the jump exactly;
    // past the lead, the player is drawn at its newest step for part of each tick.
    // No further ahead than the room holds inputs for, or it would drop every one until the lead
    // fell back; past that, the prediction waits for the room's clock.
    this.steer = Math.min(Math.max(1, this.steer - Math.floor(jump)), Math.max(this.want, INPUT_WINDOW));
    const past = Math.max(0, this.steer - this.want);
    this.jumpLead = jump < 0 ? past : Math.min(this.jumpLead, past);
    if (this.drawLead) this.drawLead.ticks -= jump;
    if (this.reckonLead) this.reckonLead.ticks -= jump;
  }

  /** The room tick an input sent now should be for, so it arrives before the room runs it. */
  private targetTick(): number {
    return Math.floor(this.room.serverTick()) + this.lead();
  }

  private drive(sample: () => I): void {
    const next = () => {
      const interval = this.room.tickRate > 0 ? 1000 / this.room.tickRate : 50;
      const frac = this.room.tickRate > 0 ? this.room.serverTick() % 1 : 0;
      this.timer = this.clock.setTimeout(run, Math.max(1, (1 - frac) * interval));
    };
    const run = () => {
      if (this.stopped || this.room.readyState === "closed") return;
      if (this.room.readyState === "open" && this.room.tickRate > 0) {
        const target = this.targetTick();
        // The first input starts the timeline. The room steps the ticks from its state up to it
        // with no input, so the prediction does too, or the world it steps would be those ticks
        // behind; past MAX_UNACKED behind, as after a long pause, they're left for the room alone.
        let first = 0;
        if (this.lastTick === 0 || this.lastTick < target - MAX_UNACKED) {
          this.lastTick = Math.min(target - 1, Math.max(this.room.tick, target - MAX_UNACKED));
          first = target;
        }
        try {
          // Every tick in order: a tick the room steps and the prediction doesn't is a
          // misprediction. Ticks the room has already run, past MAX_CATCH_UP behind, as after a
          // pause, are stepped with no input, as the room steps them; ticks still to come, as when
          // the lead rises, are sampled.
          const now = Math.floor(this.room.serverTick());
          while (this.lastTick < target) {
            // Before sample, so that it can steer by the entity from its first call.
            this.findPredicted();
            const tick = this.lastTick + 1;
            const missed = tick <= now && target - this.lastTick > MAX_CATCH_UP;
            this.advance(tick < first || missed ? undefined : sample(), tick);
          }
        } catch (e) {
          // No later tick is scheduled after a throw, so say so rather than leave it looking live.
          this.stop();
          throw e;
        }
      }
      next();
    };
    this.due = () => {
      if (this.stopped || this.lastTick === 0 || this.room.readyState !== "open" || this.room.tickRate === 0 || this.targetTick() <= this.lastTick) return;
      this.clock.clearTimeout(this.timer);
      run();
    };
    next();
  }

  /**
   * Sends an input for the next room tick and steps the prediction with it. With `sample`, the
   * prediction calls this itself; otherwise call it once per room tick.
   */
  push(input: I): void {
    if (this.stopped || this.room.readyState !== "open") return;
    this.advance(input, Math.max(this.lastTick + 1, this.targetTick()));
  }

  /** Steps the prediction through `tick` with `input`, sending it, or with none and unsent. */
  private advance(input: I | undefined, tick: number): void {
    const kind = this.room.schema.input;
    let payload = EMPTY;
    let values: unknown[] = [];
    if (input !== undefined && kind) {
      if (typeof input !== "object" || input === null) throw new TypeError(`input ${kind.name} must be an object`);
      values = kind.fields.map((f) => coerce(f.type, (input as Record<string, unknown>)[f.name], `input ${kind.name}.${f.name}`, f.max));
      // Steps with the values as the room decodes them, so an f32 rounds the same on both.
      input = Object.fromEntries(kind.fields.map((f, i) => [f.name, values[i]])) as I;
    } else if (input !== undefined) {
      payload = encoder.encode(JSON.stringify(input));
    }
    this.findPredicted();
    this.lastTick = tick;
    const view = this.room.viewTick();
    // reckonTick on the room is tick - 1 - reckonBehind() plus this, so it's when reckoned entities were drawn.
    const reckon = this.reckonDrawn === undefined ? 0 : Math.min(255 / 256, Math.max(0, this.reckonDrawn - (tick - 1 - this.reckonBehind())));
    // While a sent input that wasn't idle awaits its ack, idle ones go too, so the repeats still
    // carry the inputs before the player stopped past a lost message.
    const idle = input === undefined || this.idle?.(input) === true;
    const skip = input === undefined || (idle && !this.steps.some((x) => x.seq !== undefined && !x.idle));
    const s: Step<I> = { seq: skip ? undefined : this.room.nextInputSeq(), idle, tick, view, reckon, input: skip ? undefined : input, payload, values };
    if (s.seq !== undefined) {
      this.lastSeq = s.seq;
      const at = Math.floor(this.room.serverTick());
      if (this.room.rttKnown) this.sent.set(s.seq, { tick, at });
      this.sent.delete(s.seq - MAX_UNACKED);
    }
    this.steps.push(s);
    if (this.steps.length > MAX_UNACKED) this.steps.shift();
    if (this.predicted) this.step(s, true);
    this.expireEvents();
    if (skip) return;
    const recent = this.steps.filter((x) => x.seq !== undefined).slice(-REPEAT);
    const now = Math.floor(this.room.serverTick());
    if (now - this.sentAt > REPEAT) {
      // After a silence, as when the player stood still, an input still unacknowledged whose
      // message was lost goes again only if it's among the repeats, and that copy is the one to
      // arrive; one that isn't is lost. Timed from its first send, an ack covering it would make
      // it look late by however long the player stood still.
      for (const [seq, sent] of this.sent) {
        if (seq < recent[0]!.seq!) this.sent.delete(seq);
        else sent.at = now;
      }
    }
    this.sentAt = now;
    const message = kind
      ? encodeClient({ type: "typedInput", inputs: recent.map((i) => ({ seq: i.seq!, tick: i.tick, view: i.view, reckon: i.reckon, values: i.values })) }, kind)
      : encodeClient({ type: "input", inputs: recent.map((i) => ({ seq: i.seq!, tick: i.tick, view: i.view, reckon: i.reckon, payload: i.payload })) });
    this.room.sendRaw(message, true);
  }

  private findPredicted(): void {
    if (this.predicted) return;
    const source = this.find();
    if (source) this.predicted = predictedCopy(source, this.wrote);
  }

  private readonly wrote = (field: number) => {
    this.stepped.add(field);
  };

  /**
   * Values of numeric, angle and quat fields for drawing: the prediction plus a decaying share of
   * the last mispredictions. Before the first input it's the room's state of the entity, and NaN
   * for each field while the client doesn't see the entity. With `snapDistance`, a misprediction
   * of the numeric fields longer than it, as a Euclidean distance, is dropped rather than smoothed,
   * with the listed quat fields', as after a teleport.
   */
  render<F extends SmoothField<K>>(fields: readonly F[], opts?: { snapDistance?: number }): Pick<ValuesOf<K>, F> {
    // The tick drawn is one behind the newest step, so a step the room's clock has reached but
    // whose timer hasn't fired yet, as when the clock's estimate eased, would hold the entity a frame.
    this.due?.();
    for (const f of fields) this.drawnFields.add(f);
    this.smooth();
    if (opts?.snapDistance !== undefined && Math.hypot(...fields.map((f) => this.correction.get(f) ?? 0)) > opts.snapDistance) {
      for (const f of fields) {
        this.correction.delete(f);
        this.turn.delete(f);
      }
      this.drifting.reset();
    }
    const out: Record<string, unknown> = {};
    const p = (this.predicted ?? this.find()) as unknown as (Record<string, unknown> & { id: number }) | undefined;
    const drawn = this.predicted && this.drawn(fields, opts?.snapDistance);
    const base = (f: string) => (drawn ? drawn[f] : p?.[f]);
    const carried = this.carried?.id === p?.id ? this.carried : undefined;
    if (!carried) this.carried = undefined;
    // Until the prediction draws again, the picture holds where it was.
    if (carried && !drawn) {
      for (const f of fields) out[f] = carried.values.get(f) ?? base(f);
      return out as Pick<ValuesOf<K>, F>;
    }
    if (carried && p) {
      this.carried = undefined;
      // Where it was last drawn before the reset becomes a misprediction to smooth away, unless
      // it's further than the snap distance.
      const kind = (p as unknown as Entity).kind;
      const gap = (f: string) => {
        const v = base(f);
        if (typeof v !== "number" || !carried.values.has(f)) return 0;
        const d = carried.values.get(f)! - v;
        return kind.fields[kind.fieldIndex.get(f)!]!.type === "angle" ? shortArc(d) : d;
      };
      const d = fields.map(gap);
      if (d.length > 0 && (opts?.snapDistance === undefined || Math.hypot(...d) <= opts.snapDistance)) {
        fields.forEach((f, i) => d[i] !== 0 && this.correction.set(f, d[i]!));
      }
    }
    const shown = new Map<string, number>();
    for (const f of fields) {
      const v = base(f);
      const turn = this.turn.get(f);
      if (typeof v === "object") out[f] = turn ? multiply(turn, v as Quat) : v;
      else {
        out[f] = p ? (v as number) + (this.correction.get(f) ?? 0) : NaN;
        if (p) shown.set(f, out[f] as number);
      }
    }
    if (p) this.shown = { id: p.id, values: shown };
    return out as Pick<ValuesOf<K>, F>;
  }

  /**
   * Shrinks the corrections being smoothed by SMOOTHING for each tick's time since last, so they
   * fade at the same pace however many steps run at once, as when the lead rises, and between
   * ticks as well as at them.
   */
  private smooth(): void {
    const now = this.clock.now();
    const ticks = this.smoothedAt === undefined || this.room.tickRate === 0 ? 0 : (now - this.smoothedAt) / (1000 / this.room.tickRate);
    this.smoothedAt = now;
    if (ticks <= 0) return;
    const keep = SMOOTHING ** ticks;
    for (const [k, v] of this.correction) this.correction.set(k, Math.abs(v * keep) < 1e-4 ? 0 : v * keep);
    for (const [k, q] of this.turn) {
      const next = nlerp(IDENTITY, q, keep);
      if (next.w > 1 - 1e-8) this.turn.delete(k);
      else this.turn.set(k, next);
    }
  }

  /**
   * The fields between the two steps either side of the draw tick, so the entity moves smoothly
   * at any frame rate rather than a tick at a time; the later step's alone past a jump longer
   * than `snapDistance`.
   */
  private drawn(fields: readonly string[], snapDistance: number | undefined): Record<string, unknown> | undefined {
    const at = this.drawTick();
    const h = this.history;
    if (at === undefined || h.length === 0) return undefined;
    const { a, b, t } = around(h, at);
    const kind = this.predicted!.kind;
    const out: Record<string, unknown> = {};
    let jump = 0;
    for (const f of fields) {
      const j = kind.fieldIndex.get(f)!;
      out[f] = blend(kind, j, a, b, t);
      const to = b?.values[j];
      if (typeof to === "number") {
        const d = kind.fields[j]!.type === "angle" ? shortArc(to - (a.values[j] as number)) : to - (a.values[j] as number);
        jump += d * d;
      }
    }
    if (b && snapDistance !== undefined && Math.sqrt(jump) > snapDistance) {
      for (const f of fields) out[f] = b.values[kind.fieldIndex.get(f)!];
    }
    return out;
  }

  /** @internal The room processed inputs up to `seq` in `tick`, whose state the client now holds. */
  ack(tick: number, seq: number): void {
    // The room acks, in order, at the end of each tick it got inputs in. So every input since the
    // last ack arrived after the tick before this one ran, and one for that tick or earlier came
    // after its tick: then inputs need sending further ahead. All of them, not just the newest:
    // inputs held up together, as on bursty wifi, arrive at once, and the newest may be in time.
    // It needed a tick more lead than it was sent with for each tick it was late, and one more,
    // since it landed somewhere in the tick before the ack's: the ticks from its sending to then.
    let needed = 0;
    for (let s = Math.max(this.ackedSeq, this.lateAfter) + 1; s <= seq; s++) {
      const sent = this.sent.get(s);
      if (sent !== undefined && sent.tick < tick) needed = Math.max(needed, tick - sent.at + 1);
    }
    this.ackedSeq = Math.max(this.ackedSeq, seq);
    if (needed > 0) {
      this.lateLead = Math.max(this.lateLead, needed);
      this.lateAt = this.clock.now();
      this.lateAfter = this.lastSeq;
    }
    // An input for this tick or before that the ack didn't cover is late, and the room drops it,
    // so the replay mustn't step the world through it again.
    const kept = this.steps.filter((s) => s.tick > tick && (s.seq === undefined || s.seq > seq));
    // The update of this tick, if one came, replayed from the same state with the same steps.
    const changed = this.replayedAt !== this.room.tick || this.steps.some((s) => s.tick > this.room.tick && !kept.includes(s));
    this.steps = kept;
    if (changed) this.replay(tick);
    this.settleEvents(tick);
  }

  /**
   * @internal The client applied the state update of `tick`. With idle inputs skipped, while every
   * sent input is acknowledged no ack comes, so the prediction replays here; otherwise the coming
   * ack replays, and replaying now would apply its input twice.
   */
  updated(tick: number): void {
    this.settleEvents(tick);
    if (this.idle) {
      // The ack for an earlier tick comes before this update, so a sent input still waiting from
      // before it was lost, or arrived late and was dropped unacknowledged.
      this.steps = this.steps.filter((s) => s.seq === undefined || s.tick >= tick);
      if (!this.steps.some((s) => s.seq !== undefined)) this.steps = this.steps.filter((s) => s.tick > tick);
    }
    // At once rather than at the coming ack, so an entity that just entered, or that the room
    // moved, is stepped onto the prediction's timeline now. Only the steps after the update's
    // tick replay, which the room can't have run.
    this.replay(tick);
  }

  private replay(tick: number): void {
    for (const r of this.reckoners) r.replaying(this.room.tick);
    for (const overlay of this.written) overlay.clear();
    this.written.clear();
    const source = this.find();
    if (!source) {
      this.predicted = undefined;
      return;
    }
    const before = this.predicted;
    this.smooth();
    // The draw tick and the steps around it as they were, so the correction is what the replay
    // moved there: what's drawn, rather than the newest step, which can differ from it by much
    // more, as when a dropped jump is back on the ground by then but in the air where it's drawn.
    const at = before && this.history.length > 0 ? this.drawTick(true) : undefined;
    const old = this.history;
    this.predicted = predictedCopy(source, this.wrote);
    this.history = [];
    this.remember(this.room.tick);
    this.replayedAt = this.room.tick;
    for (const s of this.steps) if (s.tick > this.room.tick) this.step(s, false);
    for (const r of this.reckoners) r.replayed();
    if (!before || before.id !== this.predicted.id) return;
    const fields: string[] = [];
    const delta: Record<string, number> = {};
    let size = 0;
    const kind = this.predicted.kind;
    for (const idx of this.stepped) {
      const f = kind.fields[idx]!;
      const a = before.values[idx];
      const b = this.predicted.values[idx];
      const drawnWas = at === undefined ? a : valueAt(kind, idx, old, at);
      const drawnNow = at === undefined ? b : valueAt(kind, idx, this.history, at);
      if (typeof drawnWas === "number" && typeof drawnNow === "number" && drawnWas !== drawnNow) {
        const d = f.type === "angle" ? shortArc(drawnWas - drawnNow) : drawnWas - drawnNow;
        this.correction.set(f.name, (this.correction.get(f.name) ?? 0) + d);
      } else if (f.type === "quat" && JSON.stringify(drawnWas) !== JSON.stringify(drawnNow)) {
        // Drawn as turn * value: keep drawing what was drawn, before the replay moved the value.
        const drawn = multiply(this.turn.get(f.name) ?? IDENTITY, drawnWas as Quat);
        this.turn.set(f.name, multiply(drawn, conjugate(drawnNow as Quat)));
      }
      if (typeof a === "number" && typeof b === "number") {
        if (a === b) continue;
        const d = f.type === "angle" ? shortArc(a - b) : a - b;
        delta[f.name] = d;
        size = Math.max(size, Math.abs(d));
      } else if (JSON.stringify(a) === JSON.stringify(b)) continue;
      else if (f.type === "quat") size = Math.max(size, quatAngle(a as Quat, b as Quat));
      fields.push(f.name);
    }
    this.drifting.fold(tick, this.room.tickRate, fields, size);
    if (this.warnOnDivergence) this.warnIfDiverging(tick);
    if (fields.length === 0) return;
    this.mispredictions++;
    this.dispatchEvent(new CustomEvent<Misprediction>("mispredict", { detail: { tick, fields, delta } }));
  }

  private warnIfDiverging(tick: number): void {
    const d = this.drifting.read(tick, this.room.tickRate);
    if (d.verdict === "matched") this.warned = false;
    if (d.verdict !== "diverging" || this.warned) return;
    this.warned = true;
    console.warn(
      `irt: prediction is diverging at room tick ${tick}: ${Math.round(d.rate * 100)}% of replays mispredicted ${d.fields.join(", ")}, ` +
        `by ${d.average.toPrecision(3)} on average. The stepper and the room disagree: usually a step that reads something besides ` +
        `world, inputs, dt and tick, room code that moves the predicted entity outside the stepper, or a rule only onTick applies.`,
    );
  }

  /** @internal Drops prediction state, on reconnect and on a change of generation. */
  reset(): void {
    this.steps = [];
    this.lastTick = 0;
    this.steer = 0;
    this.jumpLead = 0;
    this.jumpsSeen = this.room.clockJumps;
    this.lateLead = 0;
    this.lateAfter = this.lastSeq;
    this.ackedSeq = this.lastSeq;
    this.sent.clear();
    this.history = [];
    this.drawLead = undefined;
    this.reckonLead = undefined;
    this.reckonDrawn = undefined;
    this.replayedAt = undefined;
    this.predicted = undefined;
    this.correction.clear();
    this.turn.clear();
    this.carried = this.shown;
    this.stepped.clear();
    for (const overlay of this.written) overlay.clear();
    this.written.clear();
    this.predictedEvents = [];
    this.roomEvents = [];
    this.drifting.reset();
    this.warned = false;
    for (const r of this.reckoners) r.reset();
  }

  /**
   * Handles one event kind from the schema's `events` for the local player: `predict` when the
   * live step emits it, then `confirm` or `reject` once the room's state shows whether the room
   * emitted it too, or `unpredicted` for one the room emitted alone. Returns an unsubscribe.
   */
  onEvent<E extends Kind<any>>(event: E, handlers: EventHandlers<ValuesOf<E>>): () => void {
    this.room.schema.eventIndex(event);
    let set = this.handlers.get(event);
    if (!set) this.handlers.set(event, (set = new Set()));
    set.add(handlers);
    return () => set.delete(handlers);
  }

  /** @internal The events the room emitted for this player in the update of `tick`. */
  received(tick: number, ops: readonly Op[]): void {
    for (const op of ops) {
      if (op.op !== "event") continue;
      const kind = this.room.schema.event(op.event);
      const values = Object.fromEntries(kind.fields.map((f, i) => [f.name, op.values[i]]));
      const i = closest(this.predictedEvents, kind, tick, this.eventWindow(kind));
      if (i < 0) {
        this.roomEvents.push({ kind, tick, values });
        continue;
      }
      const [predicted] = this.predictedEvents.splice(i, 1);
      for (const h of this.handlers.get(kind) ?? []) h.confirm?.(predicted!.values, values, tick);
    }
    // Rejects what this update settles before the room's unmatched events go as unpredicted.
    this.settleEvents(tick);
    this.expireEvents();
  }

  private emit(event: Kind, values: Record<string, unknown>, by: string): void {
    this.room.schema.eventIndex(event);
    if (!this.world.live || by !== this.room.player) return;
    for (const name of Object.keys(values)) {
      if (!event.fieldIndex.has(name)) throw new TypeError(`${event.name} has no field ${JSON.stringify(name)}`);
    }
    // As the room will encode them, so confirm can compare like with like.
    const coerced = Object.fromEntries(
      event.fields.map((f) => [f.name, values[f.name] === undefined ? defaultValue(f) : coerce(f.type, values[f.name], `${event.name}.${f.name}`, f.max)]),
    );
    const tick = this.stepTick;
    const handlers = this.handlers.get(event) ?? [];
    for (const h of handlers) h.predict?.(coerced, tick);
    const i = closest(this.roomEvents, event, tick, this.eventWindow(event));
    if (i < 0) {
      this.predictedEvents.push({ kind: event, tick, values: coerced });
      return;
    }
    const [room] = this.roomEvents.splice(i, 1);
    for (const h of handlers) h.confirm?.(coerced, room!.values, room!.tick);
  }

  private eventWindow(kind: Kind): number {
    let w: number | undefined;
    for (const h of this.handlers.get(kind) ?? []) w = Math.max(w ?? 0, h.window ?? EVENT_WINDOW);
    return w ?? EVENT_WINDOW;
  }

  /**
   * Rejects predicted events the room's state at `tick` has passed by their window: an emit by
   * the room within it would have come in that update or an earlier one.
   */
  private settleEvents(tick: number): void {
    this.rejectEvents((e) => e.tick + this.eventWindow(e.kind) <= tick);
  }

  /**
   * Gives up on the room's events no prediction can still match, and on predicted events in a
   * room that has sent no state for as long as the prediction keeps unacknowledged steps.
   */
  private expireEvents(): void {
    if (this.roomEvents.length > 0) {
      const late = this.roomEvents.filter((e) => this.lastTick >= e.tick + this.eventWindow(e.kind));
      this.roomEvents = this.roomEvents.filter((e) => !late.includes(e));
      for (const e of late) for (const h of this.handlers.get(e.kind) ?? []) h.unpredicted?.(e.values, e.tick);
    }
    this.rejectEvents((e) => this.lastTick - e.tick >= MAX_UNACKED);
  }

  private rejectEvents(done: (e: PendingEvent) => boolean): void {
    if (this.predictedEvents.length === 0) return;
    const rejected = this.predictedEvents.filter(done);
    if (rejected.length === 0) return;
    this.predictedEvents = this.predictedEvents.filter((e) => !rejected.includes(e));
    for (const e of rejected) for (const h of this.handlers.get(e.kind) ?? []) h.reject?.(e.values, e.tick);
  }
}

/** The index of the event of `kind` nearest `tick` within `window`, the oldest on a tie, or -1. */
function closest(events: readonly PendingEvent[], kind: Kind, tick: number, window: number): number {
  let best = -1;
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    if (e.kind !== kind) continue;
    const d = Math.abs(e.tick - tick);
    if (d <= window && (best < 0 || d < Math.abs(events[best]!.tick - tick))) best = i;
  }
  return best;
}

interface Sample {
  tick: number;
  values: unknown[];
}


/** The names of a kind's numeric, angle and quat fields, which interpolate and render take. */
export type SmoothField<K extends Kind<any>> = { [N in keyof ValuesOf<K>]: ValuesOf<K>[N] extends number | Quat ? N : never }[keyof ValuesOf<K>] & string;

/** Interpolated numeric, angle and quat fields of remote entities of one kind. */
export class Interpolator<K extends Kind<any> = Kind, F extends string = string> {
  private readonly samples = new Map<number, Sample[]>();
  private readonly types: FieldType[];
  /** Entities last drawn past their newest sample, holding it, by the tick of that sample. */
  private readonly held = new Map<number, number>();
  /** What `get` last returned for each entity's fields. */
  private shown = new Map<number, unknown[]>();
  /** `shown` as of the last reset, which the entity's next `get` eases from. */
  private carried = new Map<number, unknown[]>();
  /**
   * For each entity, what `get` adds to hide the jump when updates that were late fill in a time
   * it drew holding the newest: a number for numeric and angle fields, a rotation for quat ones.
   */
  private readonly offsets = new Map<number, unknown[]>();
  private smoothedAt: number | undefined;
  /** When `get` last ran. */
  private gotAt: number | undefined;

  /** @internal */
  constructor(
    private readonly room: RoomClient<any, any>,
    readonly kind: K,
    readonly fields: readonly F[],
    private readonly now: () => number,
  ) {
    this.types = smoothTypes(kind, fields, "interpolate");
    // Entities already in view get no enter event, so without this their first change would jump.
    for (const e of room.entities.all(kind)) this.sample(e, room.tick);
  }

  /** @internal `gap` says the client heard nothing since its last update, as across a reconnect. */
  record(tick: number, events: readonly EntityEvent[], gap = false): void {
    // A resume sends a changed entity whole, which leaves and enters again: the same entity.
    const back = new Set(events.filter((e) => e.type === "enter" && e.entity.kind === this.kind).map((e) => e.entity.id));
    for (const e of events) {
      if (e.entity.kind !== this.kind) continue;
      if (e.type === "leave") {
        if (back.has(e.entity.id)) continue;
        this.samples.delete(e.entity.id);
        this.held.delete(e.entity.id);
        this.shown.delete(e.entity.id);
        this.offsets.delete(e.entity.id);
        continue;
      }
      if (e.type !== "enter" && e.type !== "change") continue;
      if (e.type === "change" && !e.changed.some((c) => (this.fields as readonly string[]).includes(c))) continue;
      this.sample(e.entity, tick, gap);
    }
  }

  private sample(entity: ClientEntity, tick: number, gap = false): void {
    const values = this.fields.map((f) => (entity as unknown as Record<string, unknown>)[f]);
    let list = this.samples.get(entity.id);
    if (!list) this.samples.set(entity.id, (list = []));
    const last = list[list.length - 1];
    // The value held since the last sample, so motion starts from where it rested.
    if (last && last.tick < tick - 1 && !gap) list.push({ tick: tick - 1, values: last.values });
    if (last && last.tick === tick) last.values = values;
    else list.push({ tick, values });
    // Back to a little before where it last drew, which slow updates put further back, but no
    // more than a few seconds while nothing draws.
    const drawn = this.room.drawnAt ?? tick;
    const horizon = Math.max(tick - 4 * this.room.tickRate, Math.min(tick - 8, drawn - 2));
    while (list.length > 2 && list[1]!.tick < horizon) list.shift();
  }

  /** @internal */
  reset(): void {
    this.samples.clear();
    this.held.clear();
    // A reconnect resets at the welcome and again at its first update, with nothing drawn between.
    if (this.shown.size > 0) this.carried = this.shown;
    this.shown = new Map();
    this.offsets.clear();
  }

  /** Shrinks the offsets by SMOOTHING for each tick's time since last, as `render` shrinks its corrections. */
  private smooth(): void {
    const now = this.now();
    const rate = this.room.tickRate;
    const ticks = this.smoothedAt === undefined || rate === 0 ? 0 : (now - this.smoothedAt) / (1000 / rate);
    this.smoothedAt = now;
    if (ticks <= 0 || this.offsets.size === 0) return;
    const keep = SMOOTHING ** ticks;
    for (const [id, offset] of this.offsets) {
      let left = false;
      this.types.forEach((type, j) => {
        if (type === "quat") {
          const q = nlerp(IDENTITY, offset[j] as Quat, keep);
          offset[j] = q.w > 1 - 1e-8 ? IDENTITY : q;
          left ||= offset[j] !== IDENTITY;
        } else {
          const v = (offset[j] as number) * keep;
          offset[j] = Math.abs(v) < 1e-4 ? 0 : v;
          left ||= offset[j] !== 0;
        }
      });
      if (!left) this.offsets.delete(id);
    }
  }

  /** The entity's fields at the client's render time, a little behind the newest state update it expects. */
  get(entity: ClientEntity<K>): Pick<ValuesOf<K>, F & keyof ValuesOf<K>> {
    const now = this.now();
    if (this.gotAt !== undefined && now - this.gotAt > UNSEEN_MS) {
      this.shown.clear();
      this.carried.clear();
      this.offsets.clear();
    }
    this.gotAt = now;
    const at = this.room.drawTick();
    // Past the last state update it draws that update's values, so the player saw its tick.
    this.room.drawnAt = Math.min(this.room.tick, at);
    const list = this.samples.get(entity.id);
    const out: Record<string, unknown> = {};
    if (!list || list.length === 0) {
      // Where it was drawn before a reset, until there's something to ease from it to.
      const carried = this.carried.get(entity.id);
      this.fields.forEach((f, j) => (out[f] = carried ? carried[j] : (entity as unknown as Record<string, unknown>)[f]));
      return out as Pick<ValuesOf<K>, F & keyof ValuesOf<K>>;
    }
    this.smooth();
    let i = 0;
    while (i < list.length - 1 && list[i + 1]!.tick <= at) i++;
    const a = list[i]!;
    const b = list[i + 1];
    const t = b && at > a.tick ? Math.min(1, (at - a.tick) / (b.tick - a.tick)) : 0;
    const values = this.fields.map((_, j) => {
      const from = a.values[j];
      if (!b) return from;
      if (this.types[j] === "quat") return nlerp(from as Quat, b.values[j] as Quat, t);
      const d = (b.values[j] as number) - (from as number);
      return (from as number) + (this.types[j] === "angle" ? shortArc(d) : d) * t;
    });
    const id = entity.id;
    const newest = list[list.length - 1]!.tick;
    const heldAt = this.held.get(id);
    const carried = this.carried.get(id);
    this.carried.delete(id);
    const shown = carried ?? this.shown.get(id);
    // Updates that were late have filled in a time it drew holding the newest, or the room's state
    // came again after a reconnect: it eases from what it drew rather than jumping.
    if (shown && (carried || (heldAt !== undefined && newest > heldAt))) {
      const offset = this.offsets.get(id) ?? this.fields.map((_, k) => (this.types[k] === "quat" ? IDENTITY : 0));
      this.types.forEach((type, j) => {
        if (type === "quat") offset[j] = multiply(shown[j] as Quat, conjugate(values[j] as Quat));
        else offset[j] = type === "angle" ? shortArc((shown[j] as number) - (values[j] as number)) : (shown[j] as number) - (values[j] as number);
      });
      this.offsets.set(id, offset);
    }
    if (at > newest) this.held.set(id, newest);
    else this.held.delete(id);
    const offset = this.offsets.get(id);
    this.fields.forEach((f, j) => (out[f] = this.withOffset(this.types[j]!, values[j], offset?.[j])));
    this.shown.set(id, this.fields.map((f) => out[f]));
    return out as Pick<ValuesOf<K>, F & keyof ValuesOf<K>>;
  }

  private withOffset(type: FieldType, v: unknown, offset: unknown): unknown {
    if (offset === undefined) return v;
    return type === "quat" ? multiply(offset as Quat, v as Quat) : (v as number) + (offset as number);
  }
}

interface Reckoned {
  /** The values after each recent step, oldest first, without gaps. */
  steps: { tick: number; values: unknown[] }[];
  /** Which fields a step wrote; the others are the room's, read from the entity as it is. */
  written: boolean[];
}

/** Remote entities of one kind drawn as the stepper moves them on a prediction's world; made with `prediction.reckon`. */
export class Reckoner<K extends Kind<any> = Kind, F extends string = string> {
  private readonly types: FieldType[];
  private readonly indices: number[];
  private tracks = new Map<number, Reckoned>();
  /**
   * For each entity, what `get` adds to the values to hide a replay's jump, fading with time:
   * a number for numeric and angle fields, and for quat fields a rotation applied first.
   */
  private readonly offsets = new Map<number, unknown[]>();
  private drawn: Map<number, Reckoned> | undefined;
  /** When `smooth` last shrank the offsets. */
  private smoothedAt: number | undefined;
  /** What `get` last returned for each entity's fields, and whether from a track or the room's state. */
  private shown = new Map<number, { values: unknown[]; tracked: boolean }>();
  /** `shown` as of the last reset, which `get` holds until the entity is stepped again, then eases from. */
  private carried = new Map<number, unknown[]>();
  /** When `get` last ran. */
  private gotAt: number | undefined;

  /** @internal */
  constructor(
    private readonly room: RoomClient<any, any>,
    readonly kind: K,
    readonly fields: readonly F[],
    private readonly view: (e: Entity) => { values: Record<string, unknown>; written: Map<number, unknown> | undefined },
    /** The tick being drawn, fractional, or 0 before the prediction's first input. */
    private readonly drawTick: () => number,
    private readonly drew: (at: number) => void,
    private readonly now: () => number,
  ) {
    this.types = smoothTypes(kind, fields, "reckon");
    this.indices = fields.map((f) => kind.fieldIndex.get(f)!);
  }

  /** @internal The prediction stepped tick `tick`. */
  stepped(tick: number): void {
    const next = new Map<number, Reckoned>();
    for (const e of this.room.entities.all(this.kind)) {
      const { values, written } = this.view(e);
      // The old map is dropped, so its step lists are extended in place.
      const steps = this.tracks.get(e.id)?.steps ?? [];
      while (steps.length > 0 && steps[steps.length - 1]!.tick >= tick) steps.pop();
      if (steps.length > 0 && steps[steps.length - 1]!.tick !== tick - 1) steps.length = 0;
      steps.push({ tick, values: this.fields.map((f) => values[f]) });
      if (steps.length > HISTORY) steps.shift();
      next.set(e.id, { steps, written: this.indices.map((i) => written?.has(i) === true) });
    }
    this.tracks = next;
    for (const id of this.offsets.keys()) if (!next.has(id)) this.offsets.delete(id);
    for (const id of this.shown.keys()) if (!next.has(id)) this.shown.delete(id);
  }

  /** @internal The prediction is about to replay from the room's state of `stateTick`. */
  replaying(stateTick: number): void {
    this.drawn = this.tracks;
    this.tracks = new Map();
    // The room's state is the prediction world's at its tick, so the first replayed step has a tick before it.
    for (const e of this.room.entities.all(this.kind)) {
      const values = e as unknown as Record<string, unknown>;
      this.tracks.set(e.id, { steps: [{ tick: stateTick, values: this.fields.map((f) => values[f]) }], written: this.fields.map(() => false) });
    }
  }

  /**
   * @internal The replay is done. Where it moved a field a step wrote, at the time being drawn,
   * the difference goes into the entity's offset; the room's changes to fields no step writes are
   * taken as they come.
   */
  replayed(): void {
    const drawn = this.drawn;
    this.drawn = undefined;
    if (!drawn) return;
    this.smooth();
    const at = this.drawTick();
    for (const [id, now] of this.tracks) {
      const was = drawn.get(id);
      if (!was) continue;
      let offset = this.offsets.get(id);
      const before = this.valuesAt(was, at);
      const after = this.valuesAt(now, at);
      this.types.forEach((type, j) => {
        if (!now.written[j]) return;
        const a = before[j];
        const b = after[j];
        if (type === "quat") {
          if (JSON.stringify(a) === JSON.stringify(b)) return;
          offset ??= this.fields.map((_, k) => (this.types[k] === "quat" ? IDENTITY : 0));
          // Drawn as offset * value: keep drawing what was drawn, before the replay moved the value.
          offset[j] = multiply(multiply(offset[j] as Quat, a as Quat), conjugate(b as Quat));
          return;
        }
        if (a === b) return;
        const d = (a as number) - (b as number);
        offset ??= this.fields.map((_, k) => (this.types[k] === "quat" ? IDENTITY : 0));
        offset[j] = (offset[j] as number) + (type === "angle" ? shortArc(d) : d);
      });
      if (offset) this.offsets.set(id, offset);
    }
  }

  /**
   * Shrinks the offsets by SMOOTHING for each tick's time since last, as `render` shrinks its
   * corrections, so they fade at the same pace however many steps run at once.
   */
  private smooth(): void {
    const now = this.now();
    const rate = this.room.tickRate;
    const ticks = this.smoothedAt === undefined || rate === 0 ? 0 : (now - this.smoothedAt) / (1000 / rate);
    this.smoothedAt = now;
    if (ticks <= 0 || this.offsets.size === 0) return;
    const keep = SMOOTHING ** ticks;
    for (const [id, offset] of this.offsets) {
      let left = false;
      this.types.forEach((type, j) => {
        if (type === "quat") {
          const q = nlerp(IDENTITY, offset[j] as Quat, keep);
          offset[j] = q.w > 1 - 1e-8 ? IDENTITY : q;
          left ||= offset[j] !== IDENTITY;
        } else {
          const v = (offset[j] as number) * keep;
          offset[j] = Math.abs(v) < 1e-4 ? 0 : v;
          left ||= offset[j] !== 0;
        }
      });
      if (!left) this.offsets.delete(id);
    }
  }

  /** @internal */
  reset(): void {
    this.tracks.clear();
    this.offsets.clear();
    this.drawn = undefined;
    this.carried = new Map([...this.shown].map(([id, s]) => [id, s.values]));
    this.shown = new Map();
  }

  /**
   * Where `get` draws a track at tick `at`: between the steps either side, or past the newest
   * carried on at its velocity. Before the oldest step it's the oldest.
   */
  private valuesAt(track: Reckoned, at: number): unknown[] {
    const steps = track.steps;
    const newest = steps[steps.length - 1]!;
    if (at > newest.tick) {
      const prev = steps[steps.length - 2];
      if (!prev) return newest.values;
      const t = 1 + at - newest.tick;
      return this.types.map((type, j) => mix(type, prev.values[j], newest.values[j], t));
    }
    const { a, b, t } = around(steps, at);
    return this.types.map((type, j) => (b ? mix(type, a.values[j], b.values[j], t) : a.values[j]));
  }

  /**
   * The entity's fields as the prediction world has them at the time being drawn: between the
   * steps either side, or past the last step carried on at its velocity, at most a tick. A field
   * no step wrote, and every field before the prediction steps, is the room's state of it.
   */
  get(entity: ClientEntity<K>): Pick<ValuesOf<K>, F & keyof ValuesOf<K>> {
    const now = this.now();
    if (this.gotAt !== undefined && now - this.gotAt > UNSEEN_MS) {
      this.shown.clear();
      this.carried.clear();
      this.offsets.clear();
    }
    this.gotAt = now;
    this.smooth();
    const out: Record<string, unknown> = {};
    const source = entity as unknown as Record<string, unknown>;
    const carried = this.carried.get(entity.id);
    const drawTick = this.drawTick();
    // Until a reconnected prediction steps again, the entity holds where it was drawn.
    const track = carried && drawTick === 0 ? undefined : this.tracks.get(entity.id);
    let values: unknown[] | undefined;
    if (track) {
      const steps = track.steps;
      // Behind the last step too, while drawing eases toward a lead that rose.
      const at = Math.max(steps[0]!.tick, Math.min(steps[steps.length - 1]!.tick + RECKON_AHEAD, drawTick));
      this.drew(at);
      values = this.valuesAt(track, at);
    }
    if (carried && !track) {
      this.fields.forEach((f, j) => (out[f] = carried[j]));
      return out as Pick<ValuesOf<K>, F & keyof ValuesOf<K>>;
    }
    // Where it was drawn from the room's state until now, such as before the prediction's first
    // steps, or held across a reconnect, eases onto the track rather than jumping to it.
    const last = this.shown.get(entity.id);
    const from = carried ?? (last && !last.tracked ? last.values : undefined);
    if (from && track) {
      this.carried.delete(entity.id);
      const offset: unknown[] = this.fields.map((_, k) => (this.types[k] === "quat" ? IDENTITY : 0));
      this.types.forEach((type, j) => {
        if (!track.written[j]) return;
        if (type === "quat") offset[j] = multiply(from[j] as Quat, conjugate(values![j] as Quat));
        else offset[j] = (from[j] as number) - (values![j] as number);
        if (type === "angle") offset[j] = shortArc(offset[j] as number);
      });
      this.offsets.set(entity.id, offset);
    }
    const offset = this.offsets.get(entity.id);
    this.fields.forEach((f, j) => {
      if (!track?.written[j]) {
        out[f] = source[f];
        return;
      }
      const v = values![j];
      if (this.types[j] === "quat") out[f] = offset ? multiply(offset[j] as Quat, v as Quat) : v;
      else out[f] = (v as number) + ((offset?.[j] as number | undefined) ?? 0);
    });
    this.shown.set(entity.id, { values: this.fields.map((f) => out[f]), tracked: track !== undefined && drawTick !== 0 });
    return out as Pick<ValuesOf<K>, F & keyof ValuesOf<K>>;
  }
}

/** A field of `type` a share `t` of the way from `a` to `b`, and on past `b` for `t` over 1. */
function mix(type: FieldType, a: unknown, b: unknown, t: number): unknown {
  if (t === 0) return a;
  // The stored value as it is where nothing moved, rather than one a blend renormalised.
  if (JSON.stringify(a) === JSON.stringify(b)) return b;
  if (type === "quat") return nlerp(a as Quat, b as Quat, t);
  const d = type === "angle" ? shortArc((b as number) - (a as number)) : (b as number) - (a as number);
  return (a as number) + d * t;
}

/** The types of `fields`, which must be numeric, angle or quat fields of `kind`. */
function smoothTypes(kind: Kind<any>, fields: readonly string[], what: string): FieldType[] {
  return fields.map((name) => {
    const i = kind.fieldIndex.get(name);
    if (i === undefined) throw new TypeError(`${kind.name} has no field ${JSON.stringify(name)} to ${what}`);
    const type = kind.fields[i]!.type;
    if (!INTERPOLATED.has(type)) throw new TypeError(`${kind.name}.${name} is a ${type} field; ${what} takes numeric, angle and quat fields`);
    return type;
  });
}

const INTERPOLATED = new Set<FieldType>(["u8", "u16", "u32", "i8", "i16", "i32", "f32", "f64", "angle", "quat"]);
const IDENTITY: Quat = { x: 0, y: 0, z: 0, w: 1 };

/** A drawn lead moved toward `target` by DRAW_SLEW of the ticks' worth of time since it was last. */
function eased(d: { ticks: number; at: number }, target: number, now: number, tickMs: number): number {
  const by = ((now - d.at) / tickMs) * DRAW_SLEW;
  return d.ticks + Math.max(-by, Math.min(by, target - d.ticks));
}

/** The steps either side of `at` in a history, oldest first, and how far between them it is. */
function around(h: readonly { tick: number; values: unknown[] }[], at: number) {
  let i = h.length - 1;
  while (i > 0 && h[i]!.tick > at) i--;
  const a = h[i]!;
  const b = h[i + 1];
  const t = b && at > a.tick ? Math.min(1, (at - a.tick) / (b.tick - a.tick)) : 0;
  return { a, b, t };
}

/**
 * Whether two values of a field draw the same: numbers within a ten-thousandth of their size, as
 * a physics engine nudges a body at rest by its rounding, and others equal.
 */
function same(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= 1e-4 * Math.max(1, Math.abs(a), Math.abs(b));
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/** Field `j` a share `t` of the way from step `a` to step `b`. */
function blend(kind: Kind<any>, j: number, a: { values: unknown[] }, b: { values: unknown[] } | undefined, t: number): unknown {
  const from = a.values[j];
  const to = b?.values[j];
  // The stored value as it is where nothing moved, rather than one a blend renormalised.
  if (to === undefined || t === 0 || JSON.stringify(from) === JSON.stringify(to)) return from;
  if (kind.fields[j]!.type === "quat") return nlerp(from as Quat, to as Quat, t);
  const d = kind.fields[j]!.type === "angle" ? shortArc((to as number) - (from as number)) : (to as number) - (from as number);
  return (from as number) + d * t;
}

/** Field `j` at tick `at` of a history, between the steps either side. */
function valueAt(kind: Kind<any>, j: number, h: readonly { tick: number; values: unknown[] }[], at: number): unknown {
  const { a, b, t } = around(h, at);
  return blend(kind, j, a, b, t);
}

/** Normalised lerp from `a` to `b`, the short way round: `b` with its sign flipped if that's nearer `a`. */
function nlerp(a: Quat, b: Quat, t: number): Quat {
  const s = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w < 0 ? -1 : 1;
  const x = a.x + (s * b.x - a.x) * t;
  const y = a.y + (s * b.y - a.y) * t;
  const z = a.z + (s * b.z - a.z) * t;
  const w = a.w + (s * b.w - a.w) * t;
  const n = Math.hypot(x, y, z, w);
  return { x: x / n, y: y / n, z: z / n, w: w / n };
}

/** The rotation `b` then `a`. */
function multiply(a: Quat, b: Quat): Quat {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

/** The angle in radians of the rotation from `b` to `a`, the short way round. */
function quatAngle(a: Quat, b: Quat): number {
  return 2 * Math.acos(Math.min(1, Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w)));
}

function conjugate(q: Quat): Quat {
  return { x: -q.x, y: -q.y, z: -q.z, w: q.w };
}

/** An angle difference in radians, taken the short way round: from -π to π. */
function shortArc(d: number): number {
  return d - 2 * Math.PI * Math.round(d / (2 * Math.PI));
}
