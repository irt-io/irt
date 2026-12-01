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
  /** On a client's prediction world, the room tick of the state the client holds; absent on the room. */
  readonly stateTick?: number;
  /**
   * On a client's prediction world, whether this is the first step of its tick: true on the step
   * that sends the input, false when the prediction replays it. Absent on the room.
   */
  readonly live?: boolean;
  /**
   * Emits an event of a kind in the schema's `events` for player `by`, in a step. On the room it
   * goes to that player's connections. On a client's prediction it fires once, on the live step,
   * when `by` is the local player, and is settled by the room's own emit.
   */
  emit<K extends Kind<any>>(event: K, values: Partial<ValuesOf<K>>, opts: { by: string }): void;
}

/**
 * A simulation step shared by a room and its clients. `inputs` maps player IDs to their input
 * for this tick; on a client it holds only the local player's. `tick` is the room tick being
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
}

export function defineStepper<I>(stepper: Stepper<I>): Stepper<I> {
  return stepper;
}
