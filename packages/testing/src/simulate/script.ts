import type { Calls, ClientEntity, Entity, EntityJSON, Kind, OwnedEntity, Prediction, RoomClient, Stepper, ValuesOf, WritableOf } from "@irtio/client";
import type { NetworkConditions } from "@irtio/client/dev";
import type { Room, RoomDefinition } from "@irtio/room";

// This module has no runtime imports: `irt simulate` bundles a project's script with it, so a
// script needs nothing installed beyond the CLI.

/** One simulated player: a real @irtio/client connection to the room, driven by behaviours and the script. */
export interface Bot<S extends Kind<any> = Kind, P extends Kind<any> = Kind, C extends Calls<any> = Calls> {
  /** The order the bot joined in, from 0. */
  readonly index: number;
  readonly player: string;
  readonly client: RoomClient<S, P, C>;
  /** The room's stepper, when it has one, to predict with. */
  readonly stepper: Stepper<any> | undefined;
  /** The bot's own state for behaviours and the script, as `conn.data` is for a room. */
  readonly data: Record<string, any>;
  /** Messages from the room, with the tick the client was at when each arrived, 0 in a room without ticks. */
  readonly messages: readonly { message: unknown; tick: number }[];
  /** Uniform in [0, 1), from the bot's own stream of the simulation's seed. */
  random(): number;
  send(message: unknown, opts?: { unreliable?: boolean }): void;
  calls: RoomClient<S, P, C>["calls"];
  /**
   * Sets writable fields of an entity the bot owns, or of its private state, and checks that each
   * write is applied or corrected by the room, rather than silently lost.
   */
  write<K extends Kind<any>>(entity: OwnedEntity<K>, values: { [N in WritableOf<K>]?: ValuesOf<K>[N] }): void;
  /**
   * Sets writable fields of an entity the bot owns, or of its private state, to values the room
   * should refuse, as a modified client would, and fails the cheats invariant when the room applies one.
   */
  cheat<K extends Kind<any>>(entity: OwnedEntity<K>, values: { [N in WritableOf<K>]?: ValuesOf<K>[N] }): void;
  /**
   * Predicts an entity with a stepper, sampling an input each room tick. `find` defaults to `own`.
   * The simulation counts the prediction's mispredictions, leaving out those the bot snaps, as
   * after a respawn, in the tick they land.
   */
  predict<I, K extends Kind<any> = Kind>(
    stepper: Stepper<I>,
    opts: { sample: (prediction: Prediction<I, K>) => I; find?: (client: RoomClient<S, P, C>) => Entity<K> | undefined },
  ): Prediction<I, K>;
  /** The entity this player controls: the first it owns, or else the first whose `owner` field is its player ID. */
  own(): Entity | undefined;
  /** Entities of a kind the bot sees, as plain objects sorted by ID. */
  view<K extends Kind<any>>(kind: K): EntityJSON<K>[];
  /** Resolves after `ticks` more ticks, of the 20 Hz clock in a room without ticks. */
  wait(ticks: number): Promise<void>;
  /** Resolves true once `test` passes, checked each tick, or false after `maxTicks` (default 10 seconds of ticks). */
  until(test: () => boolean, maxTicks?: number): Promise<boolean>;
  /** Drops the network connection; the client reconnects with backoff, and the simulation checks what it restores. */
  drop(): void;
  close(): void;
}

/**
 * What a bot does: `start` once it has joined, which may await, and `tick` each room tick while
 * it's connected, or every 50 ms in a room without ticks.
 */
export interface Behaviour<S extends Kind<any> = Kind, P extends Kind<any> = Kind, C extends Calls<any> = Calls> {
  readonly name: string;
  start?(bot: Bot<S, P, C>): void | Promise<void>;
  tick?(bot: Bot<S, P, C>): void;
}

export interface SpawnOptions<S extends Kind<any> = Kind, P extends Kind<any> = Kind, C extends Calls<any> = Calls> {
  /** The player ID. Defaults to `bot-<n>`. */
  player?: string;
  /** The `meta` claim of the player's token. */
  meta?: unknown;
  /** This bot's network, instead of the simulation's. */
  network?: NetworkConditions;
  /** This bot's behaviours, instead of the simulation's. */
  behaviour?: Behaviour<S, P, C> | readonly Behaviour<S, P, C>[];
}

/** The scenario's handle on the simulation, passed to `run`. */
export interface Sim<S extends Kind<any> = Kind, P extends Kind<any> = Kind, D extends object = Record<string, any>, C extends Calls<any> = Calls> {
  /** The running room, as room code sees it. Read it; changing it from the script isn't checked. */
  readonly room: Room<S, P, D>;
  /** The bots connected now, in the order they joined. */
  readonly bots: readonly Bot<S, P, C>[];
  /** The room's tick, or the 20 Hz clock's in a room without ticks. */
  readonly tick: number;
  random(): number;
  /** Connects one more bot, which then runs its behaviours. */
  spawn(opts?: SpawnOptions<S, P, C>): Promise<Bot<S, P, C>>;
  wait(ticks: number): Promise<void>;
  until(test: () => boolean, maxTicks?: number): Promise<boolean>;
  /** Crashes the room host; the room restarts from its room state and every bot reconnects. */
  crash(): Promise<void>;
  /** Writes a note into the trace. */
  log(message: string, data?: unknown): void;
}

export interface Check<S extends Kind<any> = Kind, P extends Kind<any> = Kind, D extends object = Record<string, any>, C extends Calls<any> = Calls> {
  tick: number;
  room: Room<S, P, D>;
  bots: readonly Bot<S, P, C>[];
}

/**
 * Runs after every tick, or every 50 ms in a room without ticks. Return false or a message to
 * fail; return nothing or true to pass. Throwing fails too.
 */
export type Invariant<S extends Kind<any> = Kind, P extends Kind<any> = Kind, D extends object = Record<string, any>, C extends Calls<any> = Calls> = (
  check: Check<S, P, D, C>,
) => boolean | string | void;

export interface SimulationSpec<S extends Kind<any> = Kind, P extends Kind<any> = Kind, D extends object = Record<string, any>, C extends Calls<any> = Calls> {
  /** Bots that join before the first tick. Default 8. */
  players?: number;
  /**
   * Ticks to run once they have joined. Default 30 seconds of ticks. A room without ticks is
   * counted on a 20 Hz clock.
   */
  ticks?: number;
  /** Seconds to run once they have joined, in place of `ticks`. */
  seconds?: number;
  /** The room's ID, which room code reads as `room.id`. Default "sim". */
  roomId?: string;
  /** Creates the room with a join code before the bots join, as a client's `createRoom({ joinCode: true })` does. Default false. */
  joinCode?: boolean;
  /** Seeds every bot's `random`, the network and `Math.random` in room code. Default 1. */
  seed?: number;
  /** Every bot's network, unless `spawn` gives one its own. Default none: messages arrive at once. */
  network?: NetworkConditions;
  /**
   * What each bot does. Default `walk()`, or `idle()` with a hint when the room's stepper takes
   * an input kind `walk()` can't fill.
   */
  behaviour?: Behaviour<S, P, C> | readonly Behaviour<S, P, C>[];
  /** Connections to drop at seeded random ticks, to check what reconnects restore. Default 0. */
  drops?: number;
  /**
   * Mispredictions each bot's predictions may have within any minute before the prediction
   * invariant fails, leaving out those the bot snaps and, with a stepper that has `disturbed()`,
   * those from contact with other players' entities. Default 10.
   */
  maxMispredictions?: number;
  /** Room state bytes the limits invariant allows. Default what the room's size holds, 8 MB for a standard room. */
  maxRoomState?: number;
  /** How many of the first bots to join also run `cheat()`. Default 0. */
  cheaters?: number;
  /**
   * Bytes the room may send one connection in a tick, or in 50 ms in a room without ticks, leaving
   * out full state updates, before the bandwidth invariant fails. Default none: the invariant is
   * skipped.
   */
  maxTickBytes?: number;
  /** The scenario, run beside the bots' behaviours from the first tick. */
  run?(sim: Sim<S, P, D, C>): void | Promise<void>;
  invariants?: Record<string, Invariant<S, P, D, C>>;
}

export interface Simulation<S extends Kind<any> = Kind, P extends Kind<any> = Kind, D extends object = Record<string, any>, C extends Calls<any> = Calls>
  extends SimulationSpec<S, P, D, C> {
  room: RoomDefinition<S, P, D, C>;
}

/** Declares a simulation of `room`, as the default export of `irt.sim.ts`. */
export function defineSimulation<S extends Kind<any>, P extends Kind<any>, D extends object, C extends Calls<any>>(
  room: RoomDefinition<S, P, D, C>,
  // Only the room infers the types: a behaviour typed for any room, such as a plain `Behaviour`,
  // would widen S to Kind, and a room's hooks and interest don't take a room of any state.
  spec: NoInfer<SimulationSpec<S, P, D, C>> = {},
): Simulation<S, P, D, C> {
  return { ...spec, room };
}

const SPEC_FIELDS: Record<keyof Simulation, true> = {
  room: true, players: true, ticks: true, seconds: true, roomId: true, joinCode: true, seed: true, network: true, behaviour: true, drops: true,
  maxMispredictions: true, maxRoomState: true, cheaters: true, maxTickBytes: true, run: true, invariants: true,
};

/** What a room ID may be, as the router takes it. */
const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Why a simulation's fields can't run, or undefined when they can.
 * @internal
 */
export function specProblem(sim: object): string | undefined {
  const unknown = Object.keys(sim).filter((k) => !Object.hasOwn(SPEC_FIELDS, k));
  if (unknown.length) {
    const names = unknown.map((k) => JSON.stringify(k)).join(", ");
    return `defineSimulation() has no field ${names}; its fields are ${Object.keys(SPEC_FIELDS).filter((k) => k !== "room").join(", ")}`;
  }
  const { ticks, seconds, roomId, joinCode } = sim as SimulationSpec;
  if (roomId !== undefined && !(typeof roomId === "string" && ROOM_ID.test(roomId))) return `roomId is ${JSON.stringify(roomId)}; give 1 to 64 characters of A-Z, a-z, 0-9, _ and -`;
  if (joinCode !== undefined && typeof joinCode !== "boolean") return `joinCode is ${JSON.stringify(joinCode)}; give true or false`;
  if (ticks !== undefined && seconds !== undefined) return "defineSimulation() takes ticks or seconds, not both";
  if (ticks !== undefined && !(Number.isInteger(ticks) && ticks > 0)) return `ticks is ${String(ticks)}; give a whole number of ticks above 0`;
  if (seconds !== undefined && !(typeof seconds === "number" && seconds > 0 && Number.isFinite(seconds))) return `seconds is ${String(seconds)}; give a number of seconds above 0`;
  return undefined;
}

/** Does nothing; the bot stays connected. */
export function idle(): Behaviour<any, any, any> {
  return { name: "idle" };
}

/**
 * The ticks a second a simulation counts in a room without ticks: @irtio/room's
 * UNTICKED_REPLAY_RATE, which this module can't import.
 * @internal
 */
export const UNTICKED_RATE = 20;

/** Ticks a second the bot's behaviours run at. */
function rate(bot: Bot<any, any, any>): number {
  return bot.client.tickRate || UNTICKED_RATE;
}

interface Direction {
  dx: number;
  dy: number;
}

/** Field types that hold -1, 0 and 1. */
const SIGNED: readonly string[] = ["i8", "i16", "i32", "f32", "f64"];

/**
 * Why `walk()` can't predict with an input kind, naming the fields it can't fill, or undefined
 * when it can.
 * @internal
 */
export function walkMisfit(input: Kind | undefined): string | undefined {
  const misfits = input?.fields.filter((f) => !["dx", "dy"].includes(f.name) || !SIGNED.includes(f.type)).map((f) => `${f.name} ${f.type}`) ?? [];
  if (!input || misfits.length === 0) return undefined;
  return `walk() predicts with { dx, dy } of -1, 0 or 1, which the input kind ${input.name} can't hold (${misfits.join(", ")})`;
}

function direction(bot: Bot<any, any, any>): Direction {
  const step = () => Math.floor(bot.random() * 3) - 1;
  return { dx: step(), dy: step() };
}

/** The integer types and the ends of their ranges; the floats have none worth writing. */
const RANGES: Record<string, [number, number]> = {
  u8: [0, 0xff],
  u16: [0, 0xffff],
  u32: [0, 0xffffffff],
  i8: [-0x80, 0x7f],
  i16: [-0x8000, 0x7fff],
  i32: [-0x80000000, 0x7fffffff],
};

function writable(e: Entity, field: string): boolean {
  return e.kind.fields.some((f) => f.name === field && f.writable && typeof (e as unknown as Record<string, unknown>)[field] === "number");
}

/**
 * Moves in a random direction `{ dx, dy }`, each -1, 0 or 1, turning about every `turnEvery`
 * seconds (default 1). With a stepper, the direction is the input the bot predicts with; else, on
 * an owned entity with writable `x` and `y`, the bot writes them; else it calls `move` with the
 * direction when the schema declares it, as the `irt init` room does, or sends it as a message.
 */
export function walk(opts: { turnEvery?: number } = {}): Behaviour<any, any, any> {
  const turnEvery = opts.turnEvery ?? 1;
  return {
    name: "walk",
    start(bot) {
      bot.data.walk = direction(bot);
      if (!bot.stepper) return;
      const misfit = walkMisfit(bot.client.schema.input);
      if (misfit) throw new Error(`${misfit}; give the bots a behaviour that calls bot.predict with your input`);
      bot.predict(bot.stepper, { sample: () => bot.data.walk as Direction });
    },
    tick(bot) {
      if (bot.random() < 1 / (turnEvery * rate(bot))) bot.data.walk = direction(bot);
      if (bot.stepper) return;
      const { dx, dy } = bot.data.walk as Direction;
      if (dx === 0 && dy === 0) return;
      const own = bot.own() as (ClientEntity & { x: number; y: number }) | undefined;
      if (own && bot.client.entities.ownerOf(own) === bot.player && writable(own, "x") && writable(own, "y")) {
        // A cheat may have left a field at its type's range end, past which the client throws.
        const step = (field: string, v: number) => {
          const range = RANGES[own.kind.fields.find((f) => f.name === field)!.type];
          return range ? Math.min(range[1], Math.max(range[0], v)) : v;
        };
        const values: Record<string, number> = {};
        if (dx !== 0) values.x = step("x", own.x + dx);
        if (dy !== 0) values.y = step("y", own.y + dy);
        bot.write(own as unknown as OwnedEntity, values as never);
        return;
      }
      if (Object.hasOwn(bot.client.schema.calls.parse, "move")) {
        // A move refused while the connection is down is dropped, as a player's key press would be.
        if (bot.client.readyState === "open") (bot.calls as { move(args: Direction): Promise<unknown> }).move({ dx, dy }).catch(() => {});
        return;
      }
      bot.send({ dx, dy });
    },
  };
}

/**
 * Sends `{ type: "chat", text }` about every `every` seconds (default 5), or what `message`
 * returns instead.
 */
export function chat(opts: { every?: number; message?: (bot: Bot<any, any, any>) => unknown } = {}): Behaviour<any, any, any> {
  const every = opts.every ?? 5;
  const message = opts.message ?? ((bot) => ({ type: "chat", text: `hello from ${bot.player}` }));
  return {
    name: "chat",
    tick(bot) {
      if (bot.random() < 1 / (every * rate(bot))) bot.send(message(bot));
    },
  };
}

/** How far a cheating write moves a float field: past any board or speed limit a room would set. */
const CHEAT_JUMP = 1e6;

/**
 * About once a second, writes one writable number field of an entity the bot owns, or of its
 * private state, to a value of the field's type that no room should accept: an integer's range end farther from its
 * value, or a float a million away. The cheats invariant then fails if the room applies it.
 */
export function cheat(): Behaviour<any, any, any> {
  return {
    name: "cheat",
    tick(bot) {
      if (bot.random() >= 1 / rate(bot)) return;
      const targets: { entity: Entity; field: string; type: string }[] = [];
      const numbers = (kind: Kind) => kind.fields.filter((f) => f.writable && (f.type in RANGES || f.type === "f32" || f.type === "f64"));
      for (const kind of bot.client.schema.entities) {
        for (const e of bot.client.entities.mine(kind)) for (const f of numbers(kind)) targets.push({ entity: e as unknown as Entity, field: f.name, type: f.type });
      }
      const own = bot.client.private as unknown as Entity | undefined;
      if (own && bot.client.schema.private) for (const f of numbers(bot.client.schema.private)) targets.push({ entity: own, field: f.name, type: f.type });
      if (targets.length === 0) return;
      const { entity, field, type } = targets[Math.floor(bot.random() * targets.length)]!;
      const now = (entity as unknown as Record<string, number>)[field]!;
      const range = RANGES[type];
      const value = range ? (now - range[0] > range[1] - now ? range[0] : range[1]) : now + (bot.random() < 0.5 ? -CHEAT_JUMP : CHEAT_JUMP);
      bot.cheat(entity as unknown as OwnedEntity, { [field]: value } as never);
    },
  };
}

/** The built-in behaviours by the names `irt simulate --behaviour` takes. */
export const BEHAVIOURS: Record<string, () => Behaviour<any, any, any>> = { idle, walk, chat };
