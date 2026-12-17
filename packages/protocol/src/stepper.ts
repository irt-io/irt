import type { Entity, Kind, ValuesOf } from "./entity.js";

/** The names of a kind's `bytes` fields. */
export type BytesField<K extends Kind<any>> = {
  [N in keyof ValuesOf<K>]: ValuesOf<K>[N] extends Uint8Array ? N : never;
}[keyof ValuesOf<K>];

/** An entity a stepper reads and writes, on the room or in a client's prediction. */
export type WorldEntity<K extends Kind<any> = Kind> = Entity<K> & {
  /** Writes `bytes` into a bytes field at `offset`, growing it if needed; clients get only the range. */
  patch(field: BytesField<K>, offset: number, bytes: Uint8Array): void;
};

/**
 * The entities a stepper reads and writes: the room's on the room, the client's view on a client.
 * Both include the shared state, as `get(SHARED_ID)` and `all(schema.state)`, and neither the
 * private state, of which the room has one per player.
 */
export interface World {
  all<K extends Kind<any>>(kind: K): Iterable<WorldEntity<K>>;
  get(id: number): WorldEntity | undefined;
  /** On a client's prediction world, the entity it predicts; absent on the room. */
  readonly predicted?: WorldEntity;
  /**
   * On a client's prediction world, the IDs of the entities the local player's input drives and
   * the prediction steps with it, its roots, `predicted` first; absent on the room.
   */
  readonly roots?: readonly number[];
  /** On a client's prediction world, the room tick of the state the client holds; absent on the room. */
  readonly stateTick?: number;
  /**
   * On a client's prediction world in a room whose schema declares `held`, the other players
   * whose held inputs this step's `inputs` carry with the local player's; absent otherwise.
   */
  readonly held?: ReadonlySet<string>;
  /**
   * On a client's prediction world, whether this is the first step of its tick: true on the step
   * that sends the input, false when the prediction replays it. Absent on the room.
   */
  readonly live?: boolean;
  /**
   * Emits an event of a kind in the schema's `events` for player `by`, in a step. On the room it
   * goes to that player's connections. On a client's prediction it fires once, on the live step,
   * when `by` is the local player, and is settled by the room's own emit; for a held player it
   * does nothing.
   */
  emit<K extends Kind<any>>(event: K, values: Partial<ValuesOf<K>>, opts: { by: string }): void;
  /**
   * Creates an entity in a step, made by the input of player `by`, which must be in this step's
   * `inputs`; with `owner`, a player owns it from the start. On a client's prediction it's a
   * predicted spawn, with a provisional ID, until the room's state shows the entity the room made
   * from the same input, or that it made none; for a held player it's an entity outside the
   * world, which the step may write and nothing draws. Throws for an `id`, a hidden kind, or the
   * 65th creation by one input in a step.
   */
  create<K extends Kind<any>>(kind: K, values: Partial<ValuesOf<K>> | undefined, opts: { by: string; owner?: string }): WorldEntity<K>;
  /**
   * Deletes an entity in a step. On a client's prediction the entity is hidden until the
   * prediction next replays from the room's state, as a step's writes are.
   */
  delete(entity: Entity): void;
}

/**
 * A simulation step shared by a room and its clients. `inputs` maps player IDs to their input
 * for this tick. On a client it holds the local player's, and in a room whose schema declares
 * `held`, each other player's held input, as `world.held` lists them. `tick` is the room tick being
 * stepped: `room.tick` on the room, and in a prediction the tick of the input being stepped,
 * which the room runs that input at.
 */
export interface Stepper<I = unknown> {
  step(world: World, inputs: ReadonlyMap<string, I>, dt: number, tick: number): void;
  /**
   * Validates an input decoded from a client, on the room only; throw to drop it. Inputs are
   * JSON, or with the schema's `input` kind an object of its fields with their types. Without
   * it, the room passes the decoded input as is, so `step` must not trust it.
   */
  parseInput?(raw: unknown): I;
  /**
   * Returns the stepper's own caches for the room whose `world` it gets, such as a physics
   * world, as bytes or JSON. Runs on hibernate and checkpoints, never per tick. One stepper
   * serves every room in a room host, so keep caches per room keyed by `world`, the object
   * `step` gets for that room.
   */
  save?(world: World): Uint8Array | unknown;
  /** Gets back what `save` returned, on wake before the room's first step, with that room's `world`. */
  load?(saved: Uint8Array | unknown, world: World): void;
  /**
   * Frees the caches kept for `world` once it's gone: on the room when the room leaves its room
   * host, hibernated, stopped or failed, and on a client when its prediction stops. For caches
   * the garbage collector can't free promptly, such as a physics engine's Wasm memory.
   */
  release?(world: World): void;
  /**
   * A line on what the stepper does for `world` now, for development tools: `<irt-drift>` shows
   * it under its prediction. Undefined for none. Runs only when a tool reads it.
   */
  status?(world: World): string | undefined;
  /**
   * On a client's prediction world, after a step, the entities that follow its roots exactly, as
   * a physics body attached to one does. `TestRoom.checkDeterminism` compares them with the
   * room's as it compares the roots.
   */
  attached?(world: World): readonly number[];
  /**
   * On a client's prediction world, after a step, the entities other than the roots whose step
   * followed from the roots alone, as a body only a root pulled and that touched nothing else
   * does. `TestRoom.checkDeterminism` compares them with the room's as it compares the roots.
   */
  pulled?(world: World): readonly number[];
  /**
   * On a client's prediction world, after a live step, the entities other than the roots that
   * the roots touched in it: hit, pushed, pulled or joined to, and what those touched in turn,
   * as far as the client predicts them. They join the prediction's bubble. Without it, the
   * bubble takes the entities the step wrote.
   */
  touching?(world: World): readonly number[];
  /**
   * On a client's prediction world, after a live step, those of `members` that touched in it
   * something the client doesn't predict, such as another player's body: their prediction
   * goes wrong, so they leave the bubble. `irt simulate` also calls it after every step of a
   * bot's prediction, live or replayed, with the roots among `members`, and counts a
   * misprediction near a step that returns a root as one from contact.
   */
  disturbed?(world: World, members: ReadonlySet<number>): readonly number[];
}

export function defineStepper<I>(stepper: Stepper<I>): Stepper<I> {
  return stepper;
}
