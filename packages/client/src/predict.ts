import {
  applyPatches,
  coerce,
  defaultValue,
  encodeClient,
  encodedSize,
  type Entity,
  type FieldType,
  FIRST_PROVISIONAL_ID,
  INPUT_WINDOW,
  type Kind,
  MAX_ENTITY,
  MAX_SPAWNS,
  type Op,
  PRESENCE,
  type Quat,
  PRIVATE_ID,
  refuseWrite,
  type Stepper,
  type ValuesOf,
  type World,
  type WorldEntity,
} from "@irtio/protocol";
import type { RoomClient } from "./client.js";
import { type BubbleDrift, type Drift, DriftTracker, verdict } from "./drift.js";
import { report } from "./error.js";
import { TypedEventTarget } from "./events.js";
import type { ClientEntity, Copyable, EntityEvent } from "./store.js";
import type { Clock } from "./transport.js";
import { developmentHost } from "./url.js";

/** Inputs sent with each new one, so a lost or late message costs nothing. */
const REPEAT = 4;
const MAX_UNACKED = 64;
/** The share of a misprediction left after each tick's time of smoothing. */
const SMOOTHING = 0.8;
/** Seconds a member of the bubble stays after the roots last touched it, before it may leave at rest. */
const LINGER_SECONDS = 1;
const MEMBER_TIME = 5;
const MEMBER_LIMIT = 32;
const BUBBLE_TOLERANCE = 0.05;
/** The share of the clock's speed at which an entity leaving the bubble while moving is drawn, until it reaches the room's timeline. */
const SLIDE = 0.5;
/** Field values this close are the same place, for whether an entity moves between two times it could be drawn at. */
const STILL = 1e-3;
/** The field types a member's misprediction is a distance over: positions, not angles, counters or IDs. */
const DISTANCE = new Set(["f32", "f64"]);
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
/**
 * How recently late inputs raised the lead for a jump back of the room's clock to take it back:
 * the inputs a stalled room held are acknowledged as it ends, and the jump comes with the pong
 * of the ping sent 100 ms after the slow one that waited out the stall.
 */
const STALL_LATE_MS = 1000;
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
/**
 * How many ticks behind its lead reckoned entities are drawn: one, as `render` draws the local
 * player, so there's a step either side of the time drawn and nothing is drawn past where the
 * stepper turns or stops it.
 */
const RECKON_BEHIND = 1;
/** Ticks either side of a predicted event the room's emit may land and still confirm it, unless a handler sets its own. */
const EVENT_WINDOW = 2;
const encoder = new TextEncoder();
const EMPTY = new Uint8Array(0);
/** A scratch view's overlay, for reckoning to tell the fields a step wrote. */
const OVERLAY = Symbol("overlay");

type Predicted = WorldEntity & Copyable & { readonly values: unknown[] };

/** The highest u32, the top of the provisional IDs. */
const MAX_U32 = 0xffff_ffff;
/** A set that has every field, for a predicted spawn, every field of which steps made. */
const EVERY_FIELD = { has: () => true };

/** A copy of the predicted entity; `wrote` hears each field a step writes. */
function predictedCopy(source: Entity, wrote: (field: number) => void): Predicted {
  const kind = source.kind;
  const values = kind.fields.map((f) => {
    const v = (source as unknown as Record<string, unknown>)[f.name];
    return v instanceof Uint8Array ? v.slice() : v;
  });
  return entityOf(source.id, kind, values, wrote);
}

/** A writable entity over `values`; `wrote` hears each field written. */
function entityOf(id: number, kind: Kind, values: unknown[], wrote: (field: number) => void): Predicted {
  const obj = { id, kind } as unknown as Predicted;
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
        try {
          values[i] = coerce(f.type, v, `${kind.name}.${f.name}`, f.max);
        } catch (e) {
          // Refused as the room refuses it, so the prediction steps on as the room does.
          refuseWrite(kind, i, e, "it keeps its value");
          return;
        }
        wrote(i);
      },
      enumerable: true,
    });
  });
  return obj;
}

// JSON where a value has some, so a string keeps its quotes in an error message.
function shown(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

function bytesField(kind: Kind, name: string): number {
  const i = kind.fieldIndex.get(name);
  if (i === undefined || kind.fields[i]!.type !== "bytes") throw new TypeError(`${kind.name} has no bytes field ${JSON.stringify(name)}`);
  return i;
}

/** A field's value kept apart from the entity, which may change a bytes value in place. */
function copyValue(v: unknown): unknown {
  return v instanceof Uint8Array ? v.slice() : v;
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
function scratchView(source: Entity, written: Set<Map<number, unknown>>, wrote: (id: number) => void): WorldEntity {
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
      wrote(source.id);
    },
  });
  kind.fields.forEach((f, i) => {
    Object.defineProperty(obj, f.name, {
      get: () => read(i),
      set: (v: unknown) => {
        let value: unknown;
        try {
          value = coerce(f.type, v, `${kind.name}.${f.name}`, f.max);
        } catch (e) {
          refuseWrite(kind, i, e, "it keeps its value");
          return;
        }
        // A step that writes every entity's field, as `x += speed * dt` with no input does, moved
        // only those whose value changed, which is what joins the bubble.
        if (value !== read(i)) wrote(source.id);
        overlay.set(i, value);
        written.add(overlay);
      },
      enumerable: true,
    });
  });
  return obj;
}

export interface PredictOptions<I, R, K extends Kind<any> = Kind> {
  /**
   * Picks the entities the local player's input drives from the client's view, its roots: one,
   * such as the local player's, or several, such as a tank's hull and turret. The first is the
   * primary root, which `entity` and `render` give.
   */
  find: (room: R) => Entity<K> | readonly (Entity | undefined)[] | undefined;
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
  /**
   * Changes the bubble's members after each live step: given the IDs the bubble's rules chose,
   * returns the IDs to have. Return more to add entities, such as the local player's rockets;
   * leave some out to remove them. The roots are always in the bubble. Entities it adds join
   * first, within `memberLimit`. It may read anything on the client, such as the camera.
   */
  members?: (auto: readonly number[], prediction: Prediction<I, K>) => Iterable<number>;
  /**
   * The most members the bubble takes, 32 by default. Past it, an entity that would join stays
   * on the room's timeline; none is made to leave. Bodies attached to the roots and predicted
   * spawns don't count.
   */
  memberLimit?: number;
  /**
   * The longest a member stays in the bubble after the roots last touched it, in seconds: 5 by
   * default. It leaves sooner once at rest, or on touching what this client doesn't predict.
   */
  memberTime?: number;
  /**
   * How far off a member can be drawn before `bubbleDrift` reads `diverging`, in the units of
   * the fields drawn: 0.05 by default, 5 cm for a stepper in metres. A stepper in pixels sets
   * 5 cm in its pixels, such as 1.6 at 32 pixels a metre.
   */
  bubbleTolerance?: number;
}

/** What `predict` passes a prediction from its options for the bubble. */
interface BubbleOptions<I, K extends Kind<any>> {
  members?: (auto: readonly number[], prediction: Prediction<I, K>) => Iterable<number>;
  memberLimit?: number;
  memberTime?: number;
  bubbleTolerance?: number;
}

/** A member of a prediction's bubble. */
interface Member {
  /** The prediction tick of the live step whose roots last touched it. */
  touched: number;
  /** The room's state of it, its fields' values, and the room tick that state last changed at. */
  room: unknown[];
  changed: number;
}

/** A misprediction: the room's state differed from the prediction in fields the stepper writes. */
export interface Misprediction {
  /** The room tick of the state the prediction replayed from. */
  tick: number;
  /** The fields of the primary root that differed; empty when only other roots or `entities` did. */
  fields: string[];
  /** For numeric fields, the prediction's value less the replayed one, which `render` smooths away. */
  delta: Record<string, number>;
  /** The other roots that differed, each with its fields and deltas as `fields` and `delta` are. */
  roots: RootMisprediction[];
  /**
   * The bubble's members whose fields the replay moved, each with its fields and deltas as
   * `fields` and `delta` are. They're counted in `bubbleDrift`, not in `drift` or
   * `mispredictions`, and a replay that moved only members fires no event: members of a crate
   * pile mispredict by millimetres whenever another player touches it.
   */
  members: MemberMisprediction[];
  /**
   * Entities the prediction got wrong: provisional IDs of predicted spawns the room didn't make,
   * IDs of entities the room made from the local player's input that the prediction didn't, and
   * IDs of entities a step deleted that the room kept.
   */
  entities: number[];
}

/** How one root other than the primary one differed in a misprediction. */
export interface RootMisprediction {
  id: number;
  fields: string[];
  delta: Record<string, number>;
}

/** How one member of the bubble differed in a misprediction. */
export interface MemberMisprediction {
  id: number;
  fields: string[];
  delta: Record<string, number>;
}

/**
 * A root other than the primary one: its copy on the prediction world, the fields steps wrote,
 * and what `render` draws it from and smooths, as the primary root's are kept on the prediction.
 */
interface Root {
  entity: Predicted;
  stepped: Set<number>;
  history: { tick: number; values: unknown[] }[];
  correction: Map<string, number>;
  turn: Map<string, Quat>;
}

/** What became of a predicted spawn, once the room's state shows it; see `Prediction.onSpawnResolved`. */
export interface SpawnResolved {
  /** The predicted spawn's provisional ID. */
  predicted: number;
  /** The ID of the entity the room made from the same input, or undefined when it made none, or the client will never learn of one. */
  id: number | undefined;
  /** The room's entity, when the client sees it. */
  entity: ClientEntity | undefined;
}

/**
 * An entity a step created from the local player's input, with a provisional ID, until the
 * room's state shows the entity the room made from the same input, or that it made none.
 */
interface Spawn<I> {
  /** The input's sequence number, the kind's index and `n`, which the room's `spawn` op names. */
  key: string;
  entity: Predicted;
  /** The step that made it. */
  step: Step<I>;
  /** Whether a step made it since the prediction last replayed. */
  made: boolean;
  /** Whether a step deleted it since the prediction last replayed. */
  deleted: boolean;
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
  /** The room entities the step deleted when it last ran. */
  deleted: Set<number>;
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
  /** A replay found the room's state different from the prediction, or a spawn or delete the room didn't make; the misprediction is in `detail`. */
  mispredict: CustomEvent<Misprediction>;
}

export class Prediction<I, K extends Kind<any> = Kind> extends TypedEventTarget<PredictionEventMap> {
  private lastTick = 0;
  /** Ticks stepped ahead of the room's state, oldest first. */
  private steps: Step<I>[] = [];
  private predicted: Predicted | undefined;
  /** The roots after the primary one, in the order `find` returns them. */
  private others = new Map<number, Root>();
  private members = new Map<number, Member>();
  /** The bubble's size after each of about the last second of live steps, newest last. */
  private readonly sizes: number[] = [];
  /** The entities the live step being run wrote; undefined outside a live step. */
  private liveWrites: Set<number> | undefined;
  private readonly noteWrite = (id: number) => this.liveWrites?.add(id);
  private readonly bubbleDrifting = new DriftTracker();
  private readonly drawers = new Set<Drawer<any, any>>();
  /** `sizedFields` of each kind, until another drawer is made. */
  private readonly sized = new Map<Kind<any>, ReadonlySet<string>>();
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
  /** `lateLead` before it last rose. */
  private lateBefore = 0;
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
  /** Predicted spawns, by the key the room's `spawn` op names, in the order steps first made them. */
  private readonly spawns = new Map<string, Spawn<I>>();
  /** The same, by provisional ID. */
  private readonly spawnIds = new Map<number, Spawn<I>>();
  private nextProvisional = FIRST_PROVISIONAL_ID;
  private readonly resolvers = new Set<(r: SpawnResolved) => void>();
  /** Room entities steps deleted since the last replay, hidden from the prediction world until it. */
  private readonly hidden = new Set<number>();
  /** Entities the next misprediction lists; see `Misprediction.entities`. */
  private wrong: number[] = [];
  /** The step running, and its creations by kind and in all, for `create`. */
  private stepping: { step: Step<I>; kinds: Map<Kind, number>; total: number } | undefined;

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
  /** Whether input messages were held back since the last one sent, while the connection was backed up. */
  private heldBack = false;
  /** Whether to check the inputs sent against the stepper's parseInput, until one differs. */
  private checkParse: boolean;

  /** @internal */
  constructor(
    private readonly room: RoomClient<any, any>,
    private readonly clock: Clock,
    private readonly stepper: Stepper<I>,
    private readonly find: () => Entity | readonly (Entity | undefined)[] | undefined,
    sample: ((prediction: Prediction<I, K>) => I) | undefined,
    private readonly idle: ((input: I) => boolean) | undefined,
    private readonly warnOnDivergence = false,
    private readonly bubbling: BubbleOptions<I, K> = {},
  ) {
    super();
    this.checkParse = stepper.parseInput !== undefined && developmentHost(room.url);
    if (sample) this.drive(() => sample(this));
  }

  /** The primary root, ahead of the room by the inputs it hasn't acknowledged; undefined while a step has deleted it. */
  get entity(): (Entity<K> & Copyable<K>) | undefined {
    if (this.predicted && this.hidden.has(this.predicted.id)) return undefined;
    return this.predicted as unknown as (Entity<K> & Copyable<K>) | undefined;
  }

  /** Every root as the prediction has it, the primary one first, less those a step has deleted. */
  get roots(): readonly (Entity & Copyable)[] {
    const out: (Entity & Copyable)[] = [];
    if (this.entity) out.push(this.entity);
    for (const [id, r] of this.others) if (!this.hidden.has(id)) out.push(r.entity);
    return out;
  }

  /** What `find` returns, as a list without repeats. */
  private sources(): Entity[] {
    const found = this.find();
    if (!found) return [];
    if (!Array.isArray(found)) return [found as Entity];
    const seen = new Set<number>();
    // An entry is undefined while the client doesn't hold that entity yet, as `entities.get` gives.
    return (found as readonly (Entity | undefined)[]).filter((e): e is Entity => e !== undefined && !seen.has(e.id) && !!seen.add(e.id));
  }

  /** Copies the roots after the primary one from `sources`, keeping what each root that stays had. */
  private copyOthers(sources: readonly Entity[]): void {
    const before = this.others;
    this.others = new Map();
    for (const e of sources) {
      const root: Root = before.get(e.id) ?? { entity: undefined as unknown as Predicted, stepped: new Set(), history: [], correction: new Map(), turn: new Map() };
      root.entity = predictedCopy(e, (f) => root.stepped.add(f));
      this.others.set(e.id, root);
    }
  }

  /**
   * The entities of a kind as the prediction has them, for drawing: the room's, less those steps
   * deleted, then predicted spawns, with steps' writes. Read them each frame; don't write them.
   */
  *all<EK extends Kind<any>>(kind: EK): Iterable<Readonly<Entity<EK>>> {
    yield* this.viewsOf(kind) as Iterable<Readonly<Entity<EK>>>;
  }

  /** An entity as the prediction has it, by ID or a predicted spawn's provisional ID; undefined when a step deleted it. */
  get(id: number): Readonly<Entity> | undefined {
    return this.world.get(id);
  }

  /** Calls `fn` when the room's state shows what became of a predicted spawn; returns an unsubscribe. */
  onSpawnResolved(fn: (r: SpawnResolved) => void): () => void {
    this.resolvers.add(fn);
    return () => this.resolvers.delete(fn);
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
    if (this.spawns.size > 0) return false;
    const [primary, ...rest] = this.sources();
    const p = this.predicted;
    if (!p || !primary || primary.id !== p.id || rest.length !== this.others.size) return false;
    return equal(p, primary) && rest.every((e) => this.others.has(e.id) && equal(this.others.get(e.id)!.entity, e));
  }

  /** The stepper's `status` for this prediction's world, as `<irt-drift>` shows it. */
  get stepperStatus(): string | undefined {
    return this.stepper.status?.(this.world);
  }

  /** A summary of recent mispredictions, as of the room's clock. */
  get drift(): Drift {
    const rate = this.room.tickRate;
    return this.drifting.read(rate > 0 ? Math.floor(this.room.clockTick()) : 0, rate);
  }

  /**
   * The bubble's members' mispredictions, as `drift` summarises the roots', with the number of
   * members now and the most over about the last second. Its verdict is by size: `diverging`
   * once a member was drawn more than `bubbleTolerance` off lately, `jitter` while members
   * mispredict by less, and `matched` while they don't.
   */
  get bubbleDrift(): BubbleDrift {
    const rate = this.room.tickRate;
    const d = this.bubbleDrifting.read(rate > 0 ? Math.floor(this.room.clockTick()) : 0, rate);
    const tolerance = this.bubbling.bubbleTolerance ?? BUBBLE_TOLERANCE;
    const v = d.peak > tolerance ? "diverging" : verdict(d.rate) === "matched" ? "matched" : "jitter";
    return { ...d, verdict: v, members: this.members.size, membersPeak: Math.max(this.members.size, ...this.sizes) };
  }

  /**
   * The IDs of the entities in the prediction's bubble, which it predicts and `draw` draws on the
   * local player's timeline: the roots, and the members the roots touched lately, attached to
   * them, spawned by the local input or added by `predict`'s `members`.
   */
  get bubble(): ReadonlySet<number> {
    return new Set([...this.roots.map((e) => e.id), ...this.members.keys()]);
  }

  /**
   * Draws entities of `kind` each on its own timeline: members of the bubble on the local
   * player's, as `reckon` does, and the rest on the room's, as `room.interpolate` does. An entity
   * that leaves the bubble while moving slides back to the room's timeline over about half a
   * second rather than jumping. Other players' bodies join the bubble only if the stepper's
   * `touching` names them, which the physics stepper's never does; draw them with `reckon`, which
   * steps them with their held inputs.
   */
  draw<DK extends Kind<any>, F extends SmoothField<DK>>(kind: DK, fields: readonly F[]): Drawer<DK, F> {
    const d = new Drawer<DK, F>(
      this.room,
      fields,
      this.room.interpolate(kind, fields),
      this.reckon(kind, fields),
      (id) => this.members.has(id),
      (id) => ((this.predicted?.id === id || this.others.has(id)) && !this.hidden.has(id) ? (this.render(fields as never, { root: id }) as Record<string, unknown>) : undefined),
      () => this.clock.now(),
      () => this.room.schema.held.length > 0 && (this.predicted?.kind === kind || [...this.others.values()].some((r) => r.entity.kind === kind)),
    );
    this.drawers.add(d);
    this.sized.clear();
    return d;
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
        if (this.spawnIds.get(e.id)?.entity === e) return { values: e as unknown as Record<string, unknown>, written: EVERY_FIELD };
        const v = this.view(e) as unknown as Record<string | symbol, unknown>;
        return { values: v, written: v[OVERLAY] as Map<number, unknown> | undefined };
      },
      (k) => this.entitiesOf(k),
      () => this.lastTick && this.room.clockTick() + this.reckonedLead() - RECKON_BEHIND,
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
    this.leaveBubble();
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
  private readonly world: World & { predicted: WorldEntity | undefined; roots: readonly number[]; stateTick: number; live: boolean; held: ReadonlySet<string> | undefined } = {
    all: (kind) => this.viewsOf(kind),
    get: (id) => {
      // The room has a private state per player and no single one, so neither world has it.
      if (id === PRIVATE_ID || this.hidden.has(id)) return undefined;
      const spawn = this.spawnIds.get(id);
      if (spawn) return this.present(spawn) ? spawn.entity : undefined;
      const e = this.room.entities.get(id) as Entity | undefined;
      return e && this.view(e);
    },
    predicted: undefined,
    roots: [],
    stateTick: 0,
    live: false,
    held: undefined,
    emit: (event, values, opts) => this.emit(event, values, opts.by),
    create: (kind, values, opts) => this.create(kind, values as Record<string, unknown> | undefined, opts) as WorldEntity<any>,
    delete: (e) => this.delete(e),
  };
  /** The tick of the step running, for the events it emits. */
  private stepTick = 0;

  private *viewsOf<K extends Kind<any>>(kind: K): Iterable<WorldEntity<K>> {
    for (const e of this.entitiesOf(kind)) yield (this.spawnIds.get(e.id)?.entity === e ? e : this.view(e)) as WorldEntity<K>;
  }

  /** The prediction world's entities of a kind before views: the room's, less those steps deleted, then predicted spawns. */
  private *entitiesOf(kind: Kind): Iterable<Entity> {
    if (kind === this.room.schema.private) return;
    for (const e of this.room.entities.all(kind)) if (!this.hidden.has(e.id)) yield e as Entity;
    for (const spawn of this.spawns.values()) if (spawn.entity.kind === kind && this.present(spawn)) yield spawn.entity;
  }

  /**
   * Whether a predicted spawn is in the prediction world now: not deleted, and made since the last
   * replay, or by a step the replay didn't run again, which the room's state is past.
   */
  private present(spawn: Spawn<I>): boolean {
    return !spawn.deleted && (spawn.made || spawn.step.tick <= this.room.tick);
  }

  private create(kind: Kind, values: Record<string, unknown> | undefined, opts: { by: string; owner?: string; id?: number }): Predicted {
    const what = `new ${kind.name} in a step`;
    const running = this.stepping;
    if (!running) throw new Error(`${what}: create is for a stepper's step`);
    const index = this.room.schema.indexOf(kind);
    if (index < 2) throw new Error(`${kind.name} is the room's shared or private state kind, not an entity kind`);
    if (kind.name === PRESENCE.name) throw new Error(`${kind.name} is the built-in presence kind; set a player's presence with room.presence.set`);
    const by = opts?.by;
    // Another player's spawn shows when the room's state does: a held input repeats, and so
    // would whatever it fires.
    if (typeof by === "string" && this.world.held?.has(by)) return entityOf(0, kind, kind.fields.map((f) => (values?.[f.name] === undefined ? defaultValue(f) : values[f.name])), () => {}) as Predicted;
    // The step's own inputs are the local player's, and only when it sent one.
    if (typeof by !== "string" || by !== this.room.player || running.step.input === undefined) {
      const which = by === undefined ? "it's missing" : `${JSON.stringify(by)} has no input this tick`;
      throw new Error(`${what}: by must be the player whose input made it, one of the step's inputs, and ${which}. Create what no input makes, such as from a timer, in onTick`);
    }
    if (opts.id !== undefined) throw new Error(`${what}: id can't be given, since a client's prediction couldn't make the same; leave it out`);
    if (kind.hidden) throw new Error(`${what}: ${kind.name} is hidden, so no client could predict it; create it in onTick`);
    const owner = opts.owner;
    if (owner !== undefined && (typeof owner !== "string" || owner === "" || owner.length > 256)) {
      throw new TypeError(`new ${kind.name}: the owner must be a player ID, a non-empty string of at most 256 characters`);
    }
    if (running.total >= MAX_SPAWNS) throw new Error(`${what}: ${JSON.stringify(by)}'s input already made ${MAX_SPAWNS} entities this step, the most one input may`);
    for (const name of Object.keys(values ?? {})) {
      if (!kind.fieldIndex.has(name)) throw new TypeError(`${kind.name} has no field ${JSON.stringify(name)}`);
    }
    const initial = kind.fields.map((f, i) => {
      const v = values?.[f.name];
      if (v === undefined) return defaultValue(f);
      let c: unknown;
      try {
        c = coerce(f.type, v, `${kind.name}.${f.name}`, f.max);
      } catch (e) {
        refuseWrite(kind, i, e, "it starts with its default value");
        return defaultValue(f);
      }
      return f.type === "bytes" ? (c as Uint8Array).slice() : c;
    });
    const size = encodedSize(kind, initial);
    if (size > MAX_ENTITY) {
      throw new RangeError(`new ${kind.name}: the entity is ${size} bytes encoded; an entity must fit in ${MAX_ENTITY} bytes so it can enter a view in one state update part. Split its data across several entities.`);
    }
    if (kind.key !== undefined) {
      const key = initial[kind.fieldIndex.get(kind.key)!];
      if (key === "") throw new Error(`new ${kind.name}: ${kind.key} is its key, so it must be set to a non-empty string`);
      for (const e of this.viewsOf(kind)) {
        if ((e as unknown as Record<string, unknown>)[kind.key] === key) {
          throw new Error(`new ${kind.name}: key ${JSON.stringify(key)} is taken by live ${kind.name} ${e.id}; delete it first or pick another key`);
        }
      }
    }
    const n = running.kinds.get(kind) ?? 0;
    running.kinds.set(kind, n + 1);
    running.total++;
    const key = `${running.step.seq}/${index}/${n}`;
    let spawn = this.spawns.get(key);
    if (spawn) {
      // Made again by a replay: the same object, so whatever draws it sees one entity throughout.
      initial.forEach((v, i) => (spawn!.entity.values[i] = v));
      spawn.step = running.step;
    } else {
      const entity = entityOf(this.provisionalId(), kind, initial, () => {});
      spawn = { key, entity, step: running.step, made: true, deleted: false };
      this.spawns.set(key, spawn);
      this.spawnIds.set(entity.id, spawn);
    }
    spawn.made = true;
    spawn.deleted = false;
    return spawn.entity;
  }

  /** The next provisional ID in turn, wrapping within the range, that no spawn or room entity holds. */
  private provisionalId(): number {
    for (;;) {
      const id = this.nextProvisional;
      this.nextProvisional = id === MAX_U32 ? FIRST_PROVISIONAL_ID : id + 1;
      if (!this.spawnIds.has(id) && !this.room.entities.get(id)) return id;
    }
  }

  private delete(e: Entity): void {
    if (!this.stepping) throw new Error(`delete of ${e.kind.name} ${e.id}: delete is for a stepper's step`);
    const spawn = this.spawnIds.get(e.id);
    if (spawn && spawn.entity === e) {
      spawn.deleted = true;
      return;
    }
    if (!this.room.entities.get(e.id) || this.hidden.has(e.id)) return;
    this.hidden.add(e.id);
    this.stepping.step.deleted.add(e.id);
    if (this.predicted?.id === e.id) this.world.predicted = undefined;
    this.world.roots = this.world.roots.filter((id) => id !== e.id);
  }

  /** Tells `onSpawnResolved` what became of a predicted spawn, which leaves the prediction world. */
  private resolve(spawn: Spawn<I>, id: number | undefined): void {
    this.spawns.delete(spawn.key);
    this.spawnIds.delete(spawn.entity.id);
    const entity = id === undefined ? undefined : this.room.entities.get(id);
    if (id !== undefined) {
      for (const r of this.reckoners) r.moved(spawn.entity.id, id);
      for (const d of this.drawers) d.moved(spawn.entity.id, id);
      const m = this.members.get(spawn.entity.id);
      if (m) this.members.set(id, m);
    }
    this.members.delete(spawn.entity.id);
    for (const fn of this.resolvers) contained(() => fn({ predicted: spawn.entity.id, id, entity }));
  }

  /**
   * Replaces the unacknowledged steps with `next`. A step that leaves them retires its spawns the
   * room's state hasn't matched, which the room didn't make, and lists the room entities it
   * deleted that the room kept.
   */
  private keepSteps(next: Step<I>[]): void {
    const gone = this.steps.filter((s) => !next.includes(s));
    this.steps = next;
    if (gone.length === 0) return;
    for (const s of gone) {
      for (const id of s.deleted) if (this.room.entities.get(id)) this.wrong.push(id);
    }
    for (const spawn of [...this.spawns.values()]) {
      if (!gone.includes(spawn.step)) continue;
      this.wrong.push(spawn.entity.id);
      this.resolve(spawn, undefined);
    }
  }

  /** @internal The room's `spawn` ops in a whole state update: which of the local player's spawns it made. */
  spawned(ops: readonly Op[]): void {
    for (const op of ops) {
      if (op.op !== "spawn") continue;
      const spawn = this.spawns.get(`${op.seq}/${op.kind}/${op.n}`);
      // The room made something the prediction didn't.
      if (!spawn) this.wrong.push(op.id);
      else this.resolve(spawn, op.id);
    }
  }

  private view(e: Entity): WorldEntity {
    const p = this.predicted;
    if (p && e.id === p.id) return p;
    const root = this.others.size > 0 ? this.others.get(e.id) : undefined;
    if (root) return root.entity;
    let v = this.views.get(e);
    if (!v) this.views.set(e, (v = scratchView(e, this.written, this.noteWrite)));
    return v;
  }

  private step(s: Step<I>, live: boolean): void {
    this.world.predicted = this.predicted && !this.hidden.has(this.predicted.id) ? this.predicted : undefined;
    const primary = this.world.predicted?.id;
    if (this.others.size > 0) this.world.roots = [...(primary === undefined ? [] : [primary]), ...[...this.others.keys()].filter((id) => !this.hidden.has(id))];
    // The same array while the one root stays, so a stepper can cache by it.
    else if (this.world.roots.length !== (primary === undefined ? 0 : 1) || this.world.roots[0] !== primary) this.world.roots = primary === undefined ? [] : [primary];
    this.world.stateTick = this.room.tick;
    this.world.live = live;
    this.stepTick = s.tick;
    this.world.held = this.room.schema.held.length > 0 ? this.room.heldPlayers : undefined;
    const inputs = s.input === undefined ? new Map<string, I>() : new Map([[this.room.player, s.input]]);
    if (this.world.held) for (const [player, input] of this.room.heldInputs) inputs.set(player, input as I);
    s.deleted = new Set();
    this.stepping = { step: s, kinds: new Map(), total: 0 };
    try {
      this.stepper.step(this.world, inputs, 1 / this.room.tickRate, s.tick);
    } catch (e) {
      // A live step throws to push or sample. A replay runs while the client applies a state
      // update, and the rest of the update and the replay's later steps still have to run.
      if (live) throw e;
      report(e);
    } finally {
      this.stepping = undefined;
    }
    for (const r of this.reckoners) r.stepped(s.tick);
    this.remember(s.tick);
  }

  private remember(tick: number): void {
    const p = this.predicted;
    if (!p) return;
    keep(this.history, tick, p.values);
    for (const r of this.others.values()) keep(r.history, tick, r.entity.values);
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
    return this.room.clockTick() + this.drawnLead(peek) - 1;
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
      const from = this.room.clockTick() - 1;
      if (ticks !== target && this.still(from + Math.min(d.ticks, target), from + Math.max(d.ticks, target))) ticks = target;
      // Never past the newest step while the prediction waits for the room's clock, as after a
      // jump past what the room holds inputs for: drawn there anyway, and eased down from past it,
      // the player would be drawn a step a tick at a time. Not while it's yet to catch up, as in a
      // frame drawn after a hitch before its timer runs, whose newest step is behind.
      const st = this.room.clockTick();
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
    const kind = this.predicted?.kind;
    if (!kind || this.drawnFields.size === 0 || !stillIn(this.history, kind, this.drawnFields, from, to)) return false;
    for (const r of this.others.values()) if (!stillIn(r.history, r.entity.kind, this.drawnFields, from, to)) return false;
    return true;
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
    if (jump > 0) return;
    // Inputs the stalled room held, or sent by the clock as it was, may have reached it after
    // their ticks, but a slower link didn't make them late. Their acks come as the stall ends,
    // before the pong that shows the jump, so a rise they made just now is taken back.
    this.lateAfter = this.lastSeq;
    if (this.clock.now() - this.lateAt < STALL_LATE_MS) this.lateLead = this.lateBefore;
  }

  /** The room tick an input sent now should be for, so it arrives before the room runs it. */
  private targetTick(): number {
    return Math.floor(this.room.clockTick()) + this.lead();
  }

  private drive(sample: () => I): void {
    const next = () => {
      const interval = this.room.tickRate > 0 ? 1000 / this.room.tickRate : 50;
      const frac = this.room.tickRate > 0 ? this.room.clockTick() % 1 : 0;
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
          const now = Math.floor(this.room.clockTick());
          while (this.lastTick < target) {
            // Before sample, so that it can steer by the entity from its first call.
            this.findPredicted();
            const tick = this.lastTick + 1;
            const missed = tick <= now && target - this.lastTick > MAX_CATCH_UP;
            this.advance(tick < first || missed ? undefined : sample(), tick, "the input sample() returned");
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
    this.advance(input, Math.max(this.lastTick + 1, this.targetTick()), "the input passed to push()");
  }

  /**
   * Steps the prediction through `tick` with `input`, sending it, or with none and unsent. Errors
   * name `from`, where the input came from, since one thrown from the prediction's own loop has no
   * stack frame in the game's code.
   */
  private advance(input: I | undefined, tick: number, from: string): void {
    const kind = this.room.schema.input;
    let payload = EMPTY;
    let values: unknown[] = [];
    if (input !== undefined && kind) {
      if (typeof input !== "object" || input === null) throw new TypeError(`input kind ${kind.name}: ${from} is ${shown(input)}; it must be an object`);
      values = kind.fields.map((f) => {
        const v = (input as Record<string, unknown>)[f.name];
        try {
          return coerce(f.type, v, f.name, f.max);
        } catch (e) {
          const Thrown = e instanceof RangeError ? RangeError : TypeError;
          throw new Thrown(`input kind ${kind.name}: ${from} has ${f.name}: ${shown(v)}; ${(e as Error).message}`);
        }
      });
      // Steps with the values as the room decodes them, so an f32 rounds the same on both.
      input = Object.fromEntries(kind.fields.map((f, i) => [f.name, values[i]])) as I;
    } else if (input !== undefined) {
      payload = encoder.encode(JSON.stringify(input));
    }
    if (input !== undefined && this.checkParse) this.checkParseInput(input, kind !== undefined);
    this.findPredicted();
    this.lastTick = tick;
    const view = this.room.viewTick();
    // reckonTick on the room is tick - 2 plus this, so it's when reckoned entities were drawn.
    const reckon = this.reckonDrawn === undefined ? 0 : Math.min(255 / 256, Math.max(0, this.reckonDrawn - (tick - 1 - RECKON_BEHIND)));
    // While a sent input that wasn't idle awaits its ack, idle ones go too, so the repeats still
    // carry the inputs before the player stopped past a lost message.
    const idle = input === undefined || this.idle?.(input) === true;
    const skip = input === undefined || (idle && !this.steps.some((x) => x.seq !== undefined && !x.idle));
    const s: Step<I> = { seq: skip ? undefined : this.room.nextInputSeq(), idle, tick, view, reckon, input: skip ? undefined : input, payload, values, deleted: new Set() };
    if (s.seq !== undefined) {
      this.lastSeq = s.seq;
      const at = Math.floor(this.room.clockTick());
      if (this.room.rttKnown) this.sent.set(s.seq, { tick, at });
      this.sent.delete(s.seq - MAX_UNACKED);
    }
    this.keepSteps([...this.steps.slice(this.steps.length >= MAX_UNACKED ? 1 : 0), s]);
    if (this.predicted) {
      this.liveWrites = new Set();
      try {
        this.step(s, true);
      } finally {
        const writes = this.liveWrites;
        this.liveWrites = undefined;
        this.updateBubble(tick, writes);
      }
    }
    this.report(this.room.tick);
    this.expireEvents();
    if (skip) return;
    // In a stall that leaves the connection open, messages sent meanwhile would reach the room
    // together once it ends, too late to use and past its message rate. The next message carries
    // the inputs held back that the room can still use.
    if (this.room.backedUp()) {
      this.heldBack = true;
      return;
    }
    const now = Math.floor(this.room.clockTick());
    const sending = this.steps.filter((x) => x.seq !== undefined);
    const recent = sending.slice(-(this.heldBack ? Math.max(REPEAT, sending.filter((x) => x.tick > now).length) : REPEAT));
    this.heldBack = false;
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
    const [primary, ...rest] = this.sources();
    if (!primary) return;
    this.predicted = predictedCopy(primary, this.wrote);
    this.copyOthers(rest);
  }

  private readonly wrote = (field: number) => {
    this.stepped.add(field);
  };

  /**
   * Values of numeric, angle and quat fields for drawing: the prediction plus a decaying share of
   * the last mispredictions. Before the first input it's the room's state of the entity, and NaN
   * for each field while the client doesn't see the entity. With `snapDistance`, a misprediction
   * of the numeric fields longer than it, as a Euclidean distance, is dropped rather than smoothed,
   * with the listed quat fields', as after a teleport. With `root`, an ID or entity, draws that
   * root rather than the primary one, the same way.
   */
  render<F extends SmoothField<K>>(fields: readonly F[], opts?: { snapDistance?: number; root?: number | Entity }): Pick<ValuesOf<K>, F> {
    // The tick drawn is one behind the newest step, so a step the room's clock has reached but
    // whose timer hasn't fired yet, as when the clock's estimate eased, would hold the entity a frame.
    this.due?.();
    const id = typeof opts?.root === "object" ? opts.root.id : opts?.root;
    if (id !== undefined && id !== (this.predicted ?? this.sources()[0])?.id) return this.renderOther(id, fields, opts?.snapDistance) as Pick<ValuesOf<K>, F>;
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
    const p = (this.predicted ?? this.sources()[0]) as unknown as (Record<string, unknown> & { id: number }) | undefined;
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

  /** Draws a root other than the primary one as `render` draws the primary, without carrying what was drawn across a reset. */
  private renderOther(id: number, fields: readonly string[], snapDistance: number | undefined): Record<string, unknown> {
    for (const f of fields) this.drawnFields.add(f);
    this.smooth();
    const root = this.others.get(id);
    const out: Record<string, unknown> = {};
    if (!root) {
      const source = this.sources().find((e) => e.id === id) as unknown as Record<string, unknown> | undefined;
      for (const f of fields) out[f] = source ? source[f] : NaN;
      return out;
    }
    const kind = root.entity.kind;
    for (const f of fields) if (!kind.fieldIndex.has(f)) throw new TypeError(`render: ${kind.name} has no field ${f}`);
    if (snapDistance !== undefined && Math.hypot(...fields.map((f) => root.correction.get(f) ?? 0)) > snapDistance) {
      for (const f of fields) {
        root.correction.delete(f);
        root.turn.delete(f);
      }
      this.drifting.reset();
    }
    const at = this.drawTick();
    const drawn = at === undefined ? undefined : drawnFrom(root.history, kind, fields, at, snapDistance);
    const values = root.entity as unknown as Record<string, unknown>;
    for (const f of fields) {
      const v = drawn ? drawn[f] : values[f];
      const turn = root.turn.get(f);
      out[f] = typeof v === "object" ? (turn ? multiply(turn, v as Quat) : v) : (v as number) + (root.correction.get(f) ?? 0);
    }
    return out;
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
    shrink(this.correction, this.turn, keep);
    for (const r of this.others.values()) shrink(r.correction, r.turn, keep);
  }

  /**
   * The fields between the two steps either side of the draw tick, so the entity moves smoothly
   * at any frame rate rather than a tick at a time; the later step's alone past a jump longer
   * than `snapDistance`.
   */
  private drawn(fields: readonly string[], snapDistance: number | undefined): Record<string, unknown> | undefined {
    const at = this.drawTick();
    return at === undefined ? undefined : drawnFrom(this.history, this.predicted!.kind, fields, at, snapDistance);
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
      if (needed > this.lateLead) this.lateBefore = this.lateLead;
      this.lateLead = Math.max(this.lateLead, needed);
      this.lateAt = this.clock.now();
      this.lateAfter = this.lastSeq;
    }
    // An input for this tick or before that the ack didn't cover is late, and the room drops it,
    // so the replay mustn't step the world through it again.
    const kept = this.steps.filter((s) => s.tick > tick && (s.seq === undefined || s.seq > seq));
    // The update of this tick, if one came, replayed from the same state with the same steps.
    const changed = this.replayedAt !== this.room.tick || this.steps.some((s) => s.tick > this.room.tick && !kept.includes(s));
    this.keepSteps(kept);
    if (changed) this.replay(tick);
    this.report(tick);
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
      let kept = this.steps.filter((s) => s.seq === undefined || s.tick >= tick);
      if (!kept.some((s) => s.seq !== undefined)) kept = kept.filter((s) => s.tick > tick);
      this.keepSteps(kept);
    }
    // At once rather than at the coming ack, so an entity that just entered, or that the room
    // moved, is stepped onto the prediction's timeline now. Only the steps after the update's
    // tick replay, which the room can't have run.
    this.replay(tick);
  }

  /** Empties the bubble, as when there are no roots to touch anything. */
  private leaveBubble(): void {
    this.members.clear();
    this.sizes.length = 0;
  }

  /** An entity of the prediction world by ID: the room's, or a predicted spawn; undefined once a step deleted it. */
  private entityById(id: number): Entity | undefined {
    if (this.hidden.has(id)) return undefined;
    return this.spawnIds.get(id)?.entity ?? (this.room.entities.get(id) as Entity | undefined);
  }

  /**
   * Updates the bubble after the live step of `tick`, which wrote `writes`. A member stays while
   * the roots touch it, and for LINGER_SECONDS after, so one losing contact for a tick doesn't
   * leave and join again. Then it leaves once at rest, at the latest `memberTime` after, or at
   * once on touching what this client doesn't predict.
   */
  private updateBubble(tick: number, writes: ReadonlySet<number>): void {
    const rate = this.room.tickRate;
    const roots = new Set(this.world.roots);
    const touched = new Set<number>(this.stepper.touching ? this.stepper.touching(this.world) : writes);
    // Attached bodies and spawns are the input's own doing, never past the limit.
    const exempt = new Set<number>(this.stepper.attached?.(this.world) ?? []);
    for (const spawn of this.spawns.values()) exempt.add(spawn.entity.id);
    for (const id of exempt) touched.add(id);
    // What joins now is predicted too, so touching it doesn't disturb a member.
    const near = new Set([...this.members.keys(), ...touched]);
    for (const id of roots) near.delete(id);
    const disturbed = new Set(this.members.size > 0 ? (this.stepper.disturbed?.(this.world, near) ?? []) : []);
    const linger = LINGER_SECONDS * rate;
    const longest = (this.bubbling.memberTime ?? MEMBER_TIME) * rate;
    const auto: number[] = [];
    for (const [id, m] of this.members) {
      const e = this.entityById(id);
      if (!e || roots.has(id)) continue;
      const room = this.roomValues(e);
      if (room.some((v, i) => v !== m.room[i])) {
        m.room = room;
        m.changed = this.room.tick;
      }
      if (touched.has(id)) {
        m.touched = tick;
        auto.push(id);
        continue;
      }
      const since = tick - m.touched;
      if (since >= longest || disturbed.has(id)) continue;
      if (since >= linger && this.atRest(e, m, writes)) continue;
      auto.push(id);
    }
    for (const id of touched) if (!this.members.has(id) && !roots.has(id) && this.entityById(id)) auto.push(id);
    let chosen: readonly number[] = auto;
    if (this.bubbling.members) {
      const picked = [...this.bubbling.members(auto, this)];
      const ruled = new Set(auto);
      chosen = [...picked.filter((id) => !ruled.has(id)), ...picked.filter((id) => ruled.has(id))];
    }
    const limit = this.bubbling.memberLimit ?? MEMBER_LIMIT;
    const next = new Map<number, Member>();
    let counted = 0;
    // Members that stay come first, so the limit never makes one leave.
    for (const id of chosen) {
      const m = this.members.get(id);
      if (!m || next.has(id) || roots.has(id) || !this.entityById(id)) continue;
      next.set(id, m);
      if (!exempt.has(id)) counted++;
    }
    for (const id of chosen) {
      if (next.has(id) || roots.has(id)) continue;
      const e = this.entityById(id);
      if (!e) continue;
      if (!exempt.has(id)) {
        if (counted >= limit) continue;
        counted++;
      }
      next.set(id, { touched: tick, room: this.roomValues(e), changed: this.room.tick });
    }
    this.members = next;
    for (const d of this.drawers) d.prune((id) => this.entityById(id) !== undefined);
    this.sizes.push(next.size);
    if (this.sizes.length > Math.max(1, rate)) this.sizes.shift();
  }

  /** The room's state of an entity, by reference, so a change is one comparison a field; none for a spawn. */
  private roomValues(e: Entity): unknown[] {
    if (this.spawnIds.has(e.id)) return [];
    const source = e as unknown as Record<string, unknown>;
    return e.kind.fields.map((f) => source[f.name]);
  }

  /**
   * Whether a member is drawn in the same place on both timelines: the steps since the last
   * replay left it where the room has it, within STILL, as physics writes every awake body, and
   * the room's state of it hasn't changed since the room's timeline was last drawn.
   */
  private atRest(e: Entity, m: Member, writes: ReadonlySet<number>): boolean {
    if (this.spawnIds.has(e.id) || m.changed > this.room.lastDrawTick()) return false;
    const overlay = (this.views.get(e) as unknown as Record<symbol, Map<number, unknown>> | undefined)?.[OVERLAY];
    if (!overlay || overlay.size === 0) return !writes.has(e.id);
    const source = e as unknown as Record<string, unknown>;
    for (const [i, v] of overlay) {
      const f = e.kind.fields[i]!;
      const was = source[f.name];
      // A quat is a new object each time it's set, as physics sets an awake body's.
      if ((typeof v === "number" && typeof was === "number") || f.type === "quat" ? !near(v, was) : v !== was) return false;
    }
    return true;
  }

  /** The members' fields on the prediction world, before a replay moves them. */
  private memberValues(): Map<number, unknown[]> {
    const out = new Map<number, unknown[]>();
    for (const id of this.members.keys()) {
      if (this.spawnIds.has(id)) continue;
      const e = this.room.entities.get(id) as Entity | undefined;
      if (!e) continue;
      const v = this.view(e) as unknown as Record<string, unknown>;
      out.set(id, e.kind.fields.map((f) => copyValue(v[f.name])));
    }
    return out;
  }

  /** Which members a replay moved, from their fields before it, and the largest move. */
  private membersMoved(was: Map<number, unknown[]>): { members: MemberMisprediction[]; fields: string[]; size: number } {
    const members: MemberMisprediction[] = [];
    let size = 0;
    let largest: string[] = [];
    for (const [id, before] of was) {
      const e = this.room.entities.get(id) as Entity | undefined;
      if (!e) continue;
      const v = this.view(e) as unknown as Record<string, unknown>;
      const sized = this.sizedFields(e.kind);
      const fields: string[] = [];
      const delta: Record<string, number> = {};
      let square = 0;
      e.kind.fields.forEach((f, i) => {
        const a = before[i];
        const b = v[f.name];
        if (typeof a === "number" && typeof b === "number") {
          if (a === b) return;
          const d = f.type === "angle" ? shortArc(a - b) : a - b;
          delta[f.name] = d;
          if (sized.has(f.name)) square += d * d;
        } else if (equalValue(a, b)) return;
        fields.push(f.name);
      });
      if (fields.length === 0) continue;
      members.push({ id, fields, delta });
      if (Math.sqrt(square) >= size) {
        size = Math.sqrt(square);
        largest = fields;
      }
    }
    return { members, fields: largest, size };
  }

  /**
   * The fields a member's misprediction is measured over, as a distance: the f32 and f64 fields
   * a drawer of its kind draws, or, with none, all its f32 and f64 fields.
   */
  private sizedFields(kind: Kind<any>): ReadonlySet<string> {
    let out = this.sized.get(kind);
    if (out) return out;
    const drawn = new Set<string>();
    for (const d of this.drawers) if (d.kind === kind) for (const f of d.fields) if (DISTANCE.has(kind.fields[kind.fieldIndex.get(f)!]!.type)) drawn.add(f);
    out = drawn.size > 0 ? drawn : new Set(kind.fields.filter((f) => DISTANCE.has(f.type)).map((f) => f.name));
    this.sized.set(kind, out);
    return out;
  }

  private replay(tick: number): void {
    const memberWas = this.members.size > 0 ? this.memberValues() : undefined;
    for (const r of this.reckoners) r.replaying(this.room.tick);
    for (const overlay of this.written) overlay.clear();
    this.written.clear();
    this.hidden.clear();
    for (const spawn of this.spawns.values()) {
      spawn.made = false;
      spawn.deleted = false;
    }
    const [source, ...rest] = this.sources();
    if (!source) {
      this.predicted = undefined;
      this.others.clear();
      this.leaveBubble();
      return;
    }
    const before = this.predicted;
    const othersBefore = new Map([...this.others].map(([id, r]) => [id, { values: r.entity.values, history: r.history }]));
    this.smooth();
    // The draw tick and the steps around it as they were, so the correction is what the replay
    // moved there: what's drawn, rather than the newest step, which can differ from it by much
    // more, as when a dropped jump is back on the ground by then but in the air where it's drawn.
    const at = before && this.history.length > 0 ? this.drawTick(true) : undefined;
    const old = this.history;
    this.predicted = predictedCopy(source, this.wrote);
    this.history = [];
    this.copyOthers(rest);
    for (const r of this.others.values()) r.history = [];
    this.remember(this.room.tick);
    this.replayedAt = this.room.tick;
    for (const s of this.steps) if (s.tick > this.room.tick) this.step(s, false);
    // A spawn a replayed step didn't make again, as the room's state made the step go another way.
    for (const spawn of [...this.spawns.values()]) {
      if (spawn.made || spawn.step.tick <= this.room.tick) continue;
      this.wrong.push(spawn.entity.id);
      this.resolve(spawn, undefined);
    }
    for (const r of this.reckoners) r.replayed();
    const moved = memberWas ? this.membersMoved(memberWas) : { members: [], fields: [], size: 0 };
    this.bubbleDrifting.fold(tick, this.room.tickRate, moved.fields, moved.size, moved.members.length > 0);
    // Each root that stays is smoothed, even when the primary changed and nothing is reported.
    const roots: RootMisprediction[] = [];
    let largest = 0;
    for (const [id, r] of this.others) {
      const was = othersBefore.get(id);
      if (!was) continue;
      const m = corrected(r.entity.kind, r.stepped, was.values, r.entity.values, was.history, r.history, at, r.correction, r.turn);
      if (m.fields.length === 0) continue;
      roots.push({ id, fields: m.fields, delta: m.delta });
      largest = Math.max(largest, m.size);
    }
    if (!before || before.id !== this.predicted.id) return;
    const { fields, delta, size } = corrected(this.predicted.kind, this.stepped, before.values, this.predicted.values, old, this.history, at, this.correction, this.turn);
    this.mispredicted(tick, fields, delta, Math.max(size, largest), roots, moved.members);
  }

  /**
   * Counts a replay's misprediction in `drift` and, with fields or entities wrong, in
   * `mispredictions` and a `mispredict` event. An entity counts as a miss of size 0.
   */
  private mispredicted(tick: number, fields: string[], delta: Record<string, number>, size: number, roots: RootMisprediction[] = [], members: MemberMisprediction[] = []): void {
    const entities = this.wrong;
    this.wrong = [];
    const missed = fields.length > 0 || roots.length > 0 || entities.length > 0;
    // A replay counts once in drift, however many roots it found wrong, so its rate stays a share of replays.
    const named = fields.length > 0 ? fields : (roots[0]?.fields ?? []);
    this.drifting.fold(tick, this.room.tickRate, named, size, missed);
    if (this.warnOnDivergence) this.warnIfDiverging(tick);
    if (!missed) return;
    this.mispredictions++;
    this.dispatchEvent(new CustomEvent<Misprediction>("mispredict", { detail: { tick, fields, delta, roots, members, entities } }));
  }

  /** Reports the entities a misprediction lists that no replay has reported yet. */
  private report(tick: number): void {
    if (this.wrong.length > 0) this.mispredicted(tick, [], {}, 0);
  }

  /**
   * Warns once if parseInput changes an input the client sends. The room steps with what it
   * returns and the prediction with the input as sent, so a parseInput that transforms, as one
   * normalising a diagonal move does, mispredicts every tick with no error anywhere.
   */
  private checkParseInput(input: I, typed: boolean): void {
    // As the room decodes it, the input kind's fields as coerced or the JSON, in a copy of its
    // own, so a parseInput that changes its argument and returns it shows too.
    const json = typed ? "" : JSON.stringify(input);
    const decoded = (): unknown => (typed ? { ...(input as object) } : JSON.parse(json));
    let parsed: unknown;
    try {
      parsed = this.stepper.parseInput!(decoded());
    } catch {
      return;
    }
    const field = difference(decoded(), parsed, "input");
    if (field === undefined) return;
    this.checkParse = false;
    console.warn(
      `irt: the stepper's parseInput() changed an input this client sent: ${field.path} was ${shown(field.sent)} and parseInput returned ${shown(field.parsed)}. ` +
        `The room steps with what parseInput returns and the prediction with the input as sent, so every such tick mispredicts. ` +
        `parseInput must only validate; transform input inside step(), which both sides run.`,
    );
  }

  private warnIfDiverging(tick: number): void {
    const d = this.drifting.read(tick, this.room.tickRate);
    if (d.verdict === "matched") this.warned = false;
    if (d.verdict !== "diverging" || this.warned) return;
    this.warned = true;
    console.warn(
      `irt: prediction is diverging at room tick ${tick}: ${Math.round(d.rate * 100)}% of replays mispredicted ${d.fields.join(", ")}, ` +
        `by ${d.average.toPrecision(3)} on average. The stepper and the room disagree: usually a step that reads something besides ` +
        `world, inputs, dt and tick, room code that moves the predicted entity outside the stepper, or a rule only onTick applies. ` +
        `A physics stepper can also mispredict around contacts, less so with physics({ contacts: "accurate" }).`,
    );
  }

  /** @internal Drops prediction state, on reconnect and on a change of generation. */
  reset(): void {
    // The room's entity, if it made one, comes in the full update; nothing says which it was.
    for (const spawn of [...this.spawns.values()]) this.resolve(spawn, undefined);
    this.hidden.clear();
    this.wrong = [];
    this.steps = [];
    this.lastTick = 0;
    this.steer = 0;
    this.jumpLead = 0;
    this.jumpsSeen = this.room.clockJumps;
    this.lateLead = 0;
    this.lateBefore = 0;
    this.lateAfter = this.lastSeq;
    this.ackedSeq = this.lastSeq;
    this.sent.clear();
    this.history = [];
    this.drawLead = undefined;
    this.reckonLead = undefined;
    this.reckonDrawn = undefined;
    this.replayedAt = undefined;
    this.predicted = undefined;
    this.others.clear();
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
    this.leaveBubble();
    this.bubbleDrifting.reset();
    for (const d of this.drawers) d.reset();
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
      for (const h of this.handlers.get(kind) ?? []) contained(() => h.confirm?.(predicted!.values, values, tick));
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
      event.fields.map((f, i) => {
        if (values[f.name] === undefined) return [f.name, defaultValue(f)];
        try {
          return [f.name, coerce(f.type, values[f.name], `${event.name}.${f.name}`, f.max)];
        } catch (e) {
          refuseWrite(event, i, e, "it starts with its default value");
          return [f.name, defaultValue(f)];
        }
      }),
    );
    const tick = this.stepTick;
    const handlers = this.handlers.get(event) ?? [];
    for (const h of handlers) contained(() => h.predict?.(coerced, tick));
    const i = closest(this.roomEvents, event, tick, this.eventWindow(event));
    if (i < 0) {
      this.predictedEvents.push({ kind: event, tick, values: coerced });
      return;
    }
    const [room] = this.roomEvents.splice(i, 1);
    for (const h of handlers) contained(() => h.confirm?.(coerced, room!.values, room!.tick));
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
      for (const e of late) for (const h of this.handlers.get(e.kind) ?? []) contained(() => h.unpredicted?.(e.values, e.tick));
    }
    this.rejectEvents((e) => this.lastTick - e.tick >= MAX_UNACKED);
  }

  private rejectEvents(done: (e: PendingEvent) => boolean): void {
    if (this.predictedEvents.length === 0) return;
    const rejected = this.predictedEvents.filter(done);
    if (rejected.length === 0) return;
    this.predictedEvents = this.predictedEvents.filter((e) => !rejected.includes(e));
    for (const e of rejected) for (const h of this.handlers.get(e.kind) ?? []) contained(() => h.reject?.(e.values, e.tick));
  }
}

/** The first place `parsed` differs from `sent`, by value, or undefined when it doesn't. */
function difference(sent: unknown, parsed: unknown, path: string): { path: string; sent: unknown; parsed: unknown } | undefined {
  if (sent === parsed || (Number.isNaN(sent) && Number.isNaN(parsed))) return undefined;
  if (sent instanceof Uint8Array && parsed instanceof Uint8Array) {
    return sent.length === parsed.length && sent.every((b, i) => b === parsed[i]) ? undefined : { path, sent, parsed };
  }
  if (typeof sent !== "object" || typeof parsed !== "object" || sent === null || parsed === null || Array.isArray(sent) !== Array.isArray(parsed)) {
    return { path, sent, parsed };
  }
  const a = sent as Record<string, unknown>;
  const b = parsed as Record<string, unknown>;
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const d = difference(a[key], b[key], Array.isArray(sent) ? `${path}[${key}]` : `${path}.${key}`);
    if (d) return d;
  }
  return undefined;
}

function contained(fn: () => void): void {
  try {
    fn();
  } catch (e) {
    report(e);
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

  /** @internal The entity's fields from the room's states at tick `at`, between those either side; undefined with none. */
  at(id: number, at: number): unknown[] | undefined {
    const list = this.samples.get(id);
    if (!list || list.length === 0) return undefined;
    const { a, b, t } = around(list, at);
    return this.types.map((type, j) => (b ? mix(type, a.values[j], b.values[j], Math.min(1, t)) : a.values[j]));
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
  /** The tick `get` last drew each entity at, from its track. */
  private readonly drawnAt = new Map<number, number>();

  /** @internal */
  constructor(
    private readonly room: RoomClient<any, any>,
    readonly kind: K,
    readonly fields: readonly F[],
    private readonly view: (e: Entity) => { values: Record<string, unknown>; written: { has(field: number): boolean } | undefined },
    /** The prediction world's entities of a kind: the room's, less those steps deleted, then predicted spawns. */
    private readonly entities: (kind: K) => Iterable<Entity>,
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
    for (const e of this.entities(this.kind)) {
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
    for (const id of this.drawnAt.keys()) if (!next.has(id)) this.drawnAt.delete(id);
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
          if (equalValue(a, b)) return;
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

  /** @internal The tick `get` last drew an entity at from its track, or undefined. */
  lastDrawn(id: number): number | undefined {
    return this.drawnAt.get(id);
  }

  /**
   * @internal The entity's fields at tick `at` from its track, with the offset hiding replays'
   * jumps, and which a step wrote; undefined before the track starts.
   */
  at(id: number, at: number): { values: unknown[]; written: boolean[] } | undefined {
    const track = this.tracks.get(id);
    if (!track || at < track.steps[0]!.tick) return undefined;
    const offset = this.offsets.get(id);
    const values = this.valuesAt(track, at).map((v, j) => {
      if (!offset) return v;
      return this.types[j] === "quat" ? multiply(offset[j] as Quat, v as Quat) : (v as number) + (offset[j] as number);
    });
    return { values, written: track.written };
  }

  /** @internal A predicted spawn resolved to the room's entity `to`, whose track and offsets it carries on. */
  moved(from: number, to: number): void {
    for (const map of [this.tracks, this.offsets, this.shown, this.carried, this.drawn, this.drawnAt]) {
      const v = (map as Map<number, unknown> | undefined)?.get(from);
      if (v === undefined) continue;
      map!.delete(from);
      (map as Map<number, unknown>).set(to, v);
    }
  }

  /** @internal */
  reset(): void {
    this.tracks.clear();
    this.offsets.clear();
    this.drawnAt.clear();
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
   * Takes a room entity, or a predicted spawn from `prediction.all`.
   */
  get(entity: Readonly<Entity<K>>): Pick<ValuesOf<K>, F & keyof ValuesOf<K>> {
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
      this.drawnAt.set(entity.id, at);
      values = this.valuesAt(track, at);
    } else this.drawnAt.delete(entity.id);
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

/**
 * Entities of one kind each drawn on its own timeline, made with `prediction.draw`: members of
 * the bubble on the local player's, from the prediction's steps, the rest on the room's, from
 * its states. The two meet at the room's tick, whose state each replay starts from, so an
 * entity's history runs on from one into the other, and one leaving the bubble while moving is
 * drawn along it from the player's time back to the room's.
 */
export class Drawer<K extends Kind<any> = Kind, F extends string = string> {
  readonly kind: K;
  /** The entities last drawn as members. */
  private readonly members = new Set<number>();
  /** Entities that left the bubble while moving, with the tick each is drawn at and the clock's time then. */
  private readonly sliding = new Map<number, { at: number; time: number }>();
  /** When `get` last ran. */
  private gotAt: number | undefined;
  /** Whether `get` warned that it drew another player's entity on the room's timeline. */
  private warned = false;

  /** @internal */
  constructor(
    private readonly room: RoomClient<any, any>,
    readonly fields: readonly F[],
    private readonly interpolator: Interpolator<K, F>,
    private readonly reckoner: Reckoner<K, F>,
    private readonly member: (id: number) => boolean,
    /** A root's fields as `render` draws it, or undefined for an entity that isn't a root. */
    private readonly root: (id: number) => Record<string, unknown> | undefined,
    private readonly now: () => number,
    /** Whether the room holds inputs and the kind is a root's, so its other entities are other players'. */
    private readonly playersKind: () => boolean,
  ) {
    this.kind = interpolator.kind;
  }

  /**
   * The entity's fields: on the local player's timeline while it's in the bubble, else on the
   * room's. Takes a room entity, or a predicted spawn from `prediction.all`.
   */
  get(entity: Readonly<Entity<K>>): Pick<ValuesOf<K>, F & keyof ValuesOf<K>> {
    const now = this.now();
    const last = this.gotAt;
    if (last !== undefined && now - last > UNSEEN_MS) this.sliding.clear();
    this.gotAt = now;
    const id = entity.id;
    // Every entity, so what it draws on the room's timeline eases on from where it last did.
    const onRoom = this.interpolator.get(entity as unknown as ClientEntity<K>);
    const root = this.root(id);
    if (root) return root as Pick<ValuesOf<K>, F & keyof ValuesOf<K>>;
    if (this.member(id)) {
      this.members.add(id);
      this.sliding.delete(id);
      return this.reckoner.get(entity);
    }
    if (!this.warned && this.playersKind()) {
      this.warned = true;
      console.warn(
        `irt: draw(${this.kind.name}) draws other players' ${this.kind.name} entities on the room's timeline, a round trip and more behind, ` +
          `since only what the local player's input drives or touches joins the bubble. The room holds inputs, so draw them where the room ` +
          `will have them with reckon(${this.kind.name}, fields), which steps them with their held inputs.`,
      );
    }
    const roomAt = this.room.drawTick();
    if (this.members.delete(id)) {
      const from = this.reckoner.lastDrawn(id);
      // From the last frame's time, so it goes on moving this frame rather than stopping for one.
      if (from !== undefined && from > roomAt && !this.still(entity, roomAt, from)) this.sliding.set(id, { at: from, time: last ?? now });
    }
    const slide = this.sliding.get(id);
    if (!slide) return onRoom;
    const rate = this.room.tickRate;
    slide.at += rate > 0 ? ((now - slide.time) / (1000 / rate)) * SLIDE : 0;
    slide.time = now;
    if (slide.at <= roomAt) {
      this.sliding.delete(id);
      return onRoom;
    }
    return (this.valuesAt(entity, slide.at) ?? onRoom) as Pick<ValuesOf<K>, F & keyof ValuesOf<K>>;
  }

  /**
   * The entity's fields at tick `at` on its one history: the prediction's steps from the room's
   * tick on, the room's states before. A field no step wrote is the room's.
   */
  private valuesAt(entity: Readonly<Entity<K>>, at: number): Record<string, unknown> | undefined {
    const stepped = this.reckoner.at(entity.id, at);
    const states = this.interpolator.at(entity.id, at);
    if (!stepped && !states) return undefined;
    const source = entity as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    this.fields.forEach((f, j) => (out[f] = stepped?.written[j] ? stepped.values[j] : states ? states[j] : source[f]));
    return out;
  }

  /** Whether the entity is in the same place at every tick from `from` to `to` of its history. */
  private still(entity: Readonly<Entity<K>>, from: number, to: number): boolean {
    const first = this.valuesAt(entity, from);
    if (!first) return true;
    for (let at = Math.ceil(from); at <= to + 1; at++) {
      const v = this.valuesAt(entity, Math.min(at, to))!;
      for (const f of this.fields) if (!near(first[f], v[f])) return false;
    }
    return true;
  }

  /** @internal Forgets the entities `exists` says are gone. */
  prune(exists: (id: number) => boolean): void {
    for (const id of this.members) if (!exists(id)) this.members.delete(id);
    for (const id of this.sliding.keys()) if (!exists(id)) this.sliding.delete(id);
  }

  /** @internal A predicted spawn resolved to the room's entity `to`. */
  moved(from: number, to: number): void {
    if (this.members.delete(from)) this.members.add(to);
    const slide = this.sliding.get(from);
    this.sliding.delete(from);
    if (slide) this.sliding.set(to, slide);
  }

  /** @internal */
  reset(): void {
    this.members.clear();
    this.sliding.clear();
  }
}

/** Whether two values of a drawn field are the same place, within STILL. */
function near(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= STILL;
  const p = a as Quat;
  const q = b as Quat;
  return Math.abs(p.x - q.x) <= STILL && Math.abs(p.y - q.y) <= STILL && Math.abs(p.z - q.z) <= STILL && Math.abs(p.w - q.w) <= STILL;
}

/** A field of `type` a share `t` of the way from `a` to `b`, and on past `b` for `t` over 1. */
function mix(type: FieldType, a: unknown, b: unknown, t: number): unknown {
  if (t === 0) return a;
  // The stored value as it is where nothing moved, rather than one a blend renormalised.
  if (equalValue(a, b)) return b;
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
  return equalValue(a, b);
}

/**
 * Whether two values of a field are equal: bytes byte by byte, and quat and json values by
 * their contents. It runs for every field of every member on every replay, so it builds no
 * strings: a bytes field's JSON has a key for every byte.
 */
function equalValue(a: unknown, b: unknown): boolean {
  if (a === b || (a !== a && b !== b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    if (!(a instanceof Uint8Array && b instanceof Uint8Array) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!(Array.isArray(a) && Array.isArray(b)) || a.length !== b.length) return false;
    return a.every((v, i) => equalValue(v, b[i]));
  }
  const p = a as Record<string, unknown>;
  const q = b as Record<string, unknown>;
  const keys = Object.keys(p);
  return keys.length === Object.keys(q).length && keys.every((k) => Object.hasOwn(q, k) && equalValue(p[k], q[k]));
}

/** Field `j` a share `t` of the way from step `a` to step `b`; a field that doesn't blend, such as bytes, is step `a`'s. */
function blend(kind: Kind<any>, j: number, a: { values: unknown[] }, b: { values: unknown[] } | undefined, t: number): unknown {
  const from = a.values[j];
  const to = b?.values[j];
  // The stored value as it is where nothing moved, rather than one a blend renormalised.
  if (to === undefined || t === 0 || !INTERPOLATED.has(kind.fields[j]!.type) || equalValue(from, to)) return from;
  if (kind.fields[j]!.type === "quat") return nlerp(from as Quat, to as Quat, t);
  const d = kind.fields[j]!.type === "angle" ? shortArc((to as number) - (from as number)) : (to as number) - (from as number);
  return (from as number) + d * t;
}

/** Field `j` at tick `at` of a history, between the steps either side. */
function valueAt(kind: Kind<any>, j: number, h: readonly { tick: number; values: unknown[] }[], at: number): unknown {
  const { a, b, t } = around(h, at);
  return blend(kind, j, a, b, t);
}

/**
 * A root's fields at tick `at`, between the steps of `h` around it, or the later step's where the
 * move between them is longer than `snapDistance`, as at a teleport. Undefined for no history.
 */
function drawnFrom(h: readonly { tick: number; values: unknown[] }[], kind: Kind<any>, fields: readonly string[], at: number, snapDistance: number | undefined): Record<string, unknown> | undefined {
  if (h.length === 0) return undefined;
  const { a, b, t } = around(h, at);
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

/**
 * Whether every step of a root's history from tick `from` to `to` draws the same, in each of
 * `fields` its kind has, and the history reaches `to`.
 */
function stillIn(h: readonly { tick: number; values: unknown[] }[], kind: Kind<any>, fields: ReadonlySet<string>, from: number, to: number): boolean {
  if (h.length === 0 || h[h.length - 1]!.tick < to) return false;
  const idx = [...fields].flatMap((f) => kind.fieldIndex.get(f) ?? []);
  let first: unknown[] | undefined;
  for (const step of h) {
    if (step.tick < Math.floor(from)) continue;
    if (step.tick > Math.ceil(to)) break;
    if (!first) first = step.values;
    else if (idx.some((i) => !same(step.values[i], first![i]))) return false;
  }
  return first !== undefined;
}

/** Whether a root's copy holds what the room's state of it does. */
function equal(p: Predicted, source: Entity): boolean {
  const s = source as unknown as Record<string, unknown>;
  return p.kind.fields.every((f, i) => {
    const a = p.values[i];
    const b = s[f.name];
    return typeof a === "number" ? a === b : equalValue(a, b);
  });
}

/** Adds a step's values to a root's history, past any later steps a replay runs again. */
function keep(history: { tick: number; values: unknown[] }[], tick: number, values: unknown[]): void {
  while (history.length > 0 && history[history.length - 1]!.tick >= tick) history.pop();
  history.push({ tick, values: values.slice() });
  if (history.length > HISTORY) history.shift();
}

/** Shrinks a root's corrections and turns to `share` of what they were. */
function shrink(correction: Map<string, number>, turn: Map<string, Quat>, share: number): void {
  for (const [k, v] of correction) correction.set(k, Math.abs(v * share) < 1e-4 ? 0 : v * share);
  for (const [k, q] of turn) {
    const next = nlerp(IDENTITY, q, share);
    if (next.w > 1 - 1e-8) turn.delete(k);
    else turn.set(k, next);
  }
}

/**
 * How a replay moved a root, in the fields steps wrote: the fields that differ from what the
 * prediction had, their deltas and the largest. What it moved at the draw tick `at` goes into
 * `correction` and `turn`, so what's drawn doesn't jump.
 */
function corrected(
  kind: Kind,
  stepped: ReadonlySet<number>,
  was: readonly unknown[],
  now: readonly unknown[],
  oldHistory: readonly { tick: number; values: unknown[] }[],
  history: readonly { tick: number; values: unknown[] }[],
  at: number | undefined,
  correction: Map<string, number>,
  turn: Map<string, Quat>,
): { fields: string[]; delta: Record<string, number>; size: number } {
  const fields: string[] = [];
  const delta: Record<string, number> = {};
  let size = 0;
  for (const idx of stepped) {
    const f = kind.fields[idx]!;
    const a = was[idx];
    const b = now[idx];
    const drawnWas = at === undefined || oldHistory.length === 0 ? a : valueAt(kind, idx, oldHistory, at);
    const drawnNow = at === undefined ? b : valueAt(kind, idx, history, at);
    if (typeof drawnWas === "number" && typeof drawnNow === "number" && drawnWas !== drawnNow) {
      const d = f.type === "angle" ? shortArc(drawnWas - drawnNow) : drawnWas - drawnNow;
      correction.set(f.name, (correction.get(f.name) ?? 0) + d);
    } else if (f.type === "quat" && !equalValue(drawnWas, drawnNow)) {
      // Drawn as turn * value: keep drawing what was drawn, before the replay moved the value.
      const drawn = multiply(turn.get(f.name) ?? IDENTITY, drawnWas as Quat);
      turn.set(f.name, multiply(drawn, conjugate(drawnNow as Quat)));
    }
    if (typeof a === "number" && typeof b === "number") {
      if (a === b) continue;
      const d = f.type === "angle" ? shortArc(a - b) : a - b;
      delta[f.name] = d;
      size = Math.max(size, Math.abs(d));
    } else if (equalValue(a, b)) continue;
    else if (f.type === "quat") size = Math.max(size, quatAngle(a as Quat, b as Quat));
    fields.push(f.name);
  }
  return { fields, delta, size };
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
