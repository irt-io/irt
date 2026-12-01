import { BOT_PREFIX, presenceName, presenceStatus } from "@irtio/protocol";
import { PRESENCE_GRACE } from "./presence.js";
import type { HookContext, Room, TickContext } from "./room.js";

/** The most bots a room holds. */
export const MAX_BOTS = 64;
/** The largest `bot.data`, serialized as JSON, in UTF-8 bytes. */
export const MAX_BOT_DATA = 4096;

/** A player that room code drives: in presence and in a seat, with no connection. */
export interface Bot {
  readonly player: string;
  /** The name of the behaviour it runs, in the room definition's `bots`. */
  readonly behaviour: string;
  /** The behaviour's own state, saved in room state: JSON of at most MAX_BOT_DATA bytes. */
  data: Record<string, any>;
  /** What the stepper gets as the bot's input this tick, set by the behaviour's `tick`, which starts with it undefined. */
  input: unknown;
}

/**
 * What a room's bot does. Both hooks are synchronous: a hook that throws or returns a promise
 * has the error logged and its bot removed.
 */
export interface BotBehaviour<R = Room> {
  /** Runs when the bot is added, and again after each wake, after onWake. */
  start?(bot: Bot, context: HookContext<R>): void;
  /** Runs each tick before the stepper, in the order the bots were added; only a room with a tickRate has one. */
  tick?(bot: Bot, context: TickContext<R>): void;
}

/** A new bot's presence name and status, and its data. */
export interface BotOptions {
  name?: string;
  status?: unknown;
  data?: Record<string, any>;
}

/** A room's bots, in the order they were added. */
export interface Bots extends Iterable<Bot> {
  readonly size: number;
  get(player: string): Bot | undefined;
  /**
   * Adds a bot running the behaviour of that name, and runs its `start`. Throws when the room
   * declares no such behaviour, holds MAX_BOTS bots, or has no free seat: people and bots
   * already fill `room.maxPlayers`.
   */
  add(behaviour: string, opts?: BotOptions): Bot;
  /** Removes a bot, running onPlayerLeave for it before it returns. False when the bot isn't in the room. */
  remove(bot: Bot | string): boolean;
  /**
   * Keeps people and bots at `players` together: bots running `behaviour` are added up to it
   * as seats free up, and a person joining at it takes the seat of the bot added last. The level is room
   * state. A call removes bots, last added first, down to it; `fill(0)` removes every bot and
   * clears the level. Throws when `players` isn't an integer from 0 to room.maxPlayers, or the room
   * declares no such behaviour.
   */
  fill(players: 0): void;
  fill(players: number, behaviour: string): void;
}

/** A fill level, as room state keeps it. */
export interface FillLevel {
  players: number;
  behaviour: string;
}

/** A bot as room state keeps it. */
export interface BotRecord {
  player: string;
  behaviour: string;
  name: string;
  status: unknown;
  data: Record<string, any>;
}

/** What the bots need of the room that holds them. */
export interface BotHost {
  readonly room: Room;
  /** The room's hook context, which each hook gets. */
  readonly context: HookContext;
  readonly behaviours: Readonly<Record<string, BotBehaviour<any>>>;
  /** Throws when the room has no seat for one more player. */
  checkSeat(): void;
  /** The seats people and bots hold, with those a handoff reserves for people yet to join. */
  seats(): number;
  now(): number;
  /** Records the fill level for room state; null when it's cleared. */
  filled(level: FillLevel | null): void;
  /** Gives the bot presence and private state. */
  joined(player: string, name: string, status: unknown): void;
  /** Ends the bot's presence and private state and runs onPlayerLeave. */
  left(player: string): void;
  presenceOf(player: string): { name: string; status: unknown };
  /** Records a change for room state: a bot's record, or the player ID of a bot removed. */
  changed(change: BotRecord | string): void;
  /** Logs an error, about a bot when `player` is set. */
  error(player: string | undefined, msg: string, e: unknown): void;
}

class RoomBot implements Bot {
  input: unknown = undefined;
  /** The record last given to room state, serialized. */
  saved = "";
  constructor(
    readonly player: string,
    readonly behaviour: string,
    public data: Record<string, any>,
  ) {}
}

const encoder = new TextEncoder();

function serializeData(data: unknown, where: string): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(data);
  } catch (e) {
    throw new TypeError(`${where} must be JSON: ${(e as Error).message}`);
  }
  if (json === undefined || typeof data !== "object" || data === null || Array.isArray(data)) throw new TypeError(`${where} must be a JSON object`);
  if (encoder.encode(json).length > MAX_BOT_DATA) throw new RangeError(`${where} is over ${MAX_BOT_DATA} bytes as JSON`);
  return json;
}

export class RoomBots implements Bots {
  private readonly bots = new Map<string, RoomBot>();
  /** The number in the next bot's player ID; IDs aren't reused while the room exists. */
  next = 1;
  level: FillLevel | undefined;
  /**
   * When filling may add bots again: after a wake, once people who were there have had the
   * presence grace to come back, and after a behaviour failed, so a broken one fails once a grace.
   */
  fillFrom = 0;

  constructor(private readonly host: BotHost) {}

  get size(): number {
    return this.bots.size;
  }

  get(player: string): Bot | undefined {
    return this.bots.get(player);
  }

  [Symbol.iterator](): IterableIterator<Bot> {
    return this.bots.values();
  }

  /** The bot added last, which a person who finds no free seat replaces. */
  last(): Bot | undefined {
    let out: Bot | undefined;
    for (const b of this.bots.values()) out = b;
    return out;
  }

  add(behaviour: string, opts: BotOptions = {}): Bot {
    return this.create(behaviour, undefined, opts, "room.bots.add");
  }

  /**
   * Adds a bot that keeps the player ID another room gave it, as a lobby's bots do in the room
   * it hands off to. Later bots' IDs follow it.
   */
  adopt(behaviour: string, player: string, opts: BotOptions = {}): Bot {
    const n = /^bot:([1-9][0-9]{0,8})$/.exec(player);
    if (!n) throw new Error(`a handed-off bot's ID is ${JSON.stringify(player)}; it must be bot: and a number`);
    if (this.bots.has(player)) throw new Error(`the room has bot ${player} already`);
    return this.create(behaviour, player, opts, "a handed-off bot");
  }

  private create(behaviour: string, player: string | undefined, opts: BotOptions, what: string): Bot {
    const b = this.host.behaviours[behaviour];
    if (!b) throw new Error(`${what}: the room declares no bot behaviour ${JSON.stringify(behaviour)}`);
    if (this.bots.size >= MAX_BOTS) throw new RangeError(`the room has ${MAX_BOTS} bots, the most it holds`);
    this.host.checkSeat();
    const name = presenceName(opts.name ?? "", "bot name");
    const status = opts.status === undefined ? null : presenceStatus(opts.status, "bot status");
    const data = opts.data ?? {};
    serializeData(data, "bot data");
    if (player !== undefined) this.next = Math.max(this.next, Number(player.slice(BOT_PREFIX.length)) + 1);
    const bot = new RoomBot(player ?? `${BOT_PREFIX}${this.next++}`, behaviour, data);
    this.host.joined(bot.player, name, status);
    this.bots.set(bot.player, bot);
    // Saved now, so the next store-append records the ID even if the bot is removed before the tick ends.
    this.save(bot);
    this.run(bot, "start", () => b.start?.(bot, this.host.context));
    return bot;
  }

  fill(players: number, behaviour?: string): void {
    const max = this.host.room.maxPlayers;
    if (!Number.isInteger(players) || players < 0 || players > max) {
      throw new RangeError(`room.bots.fill: players is ${players}; it must be an integer from 0 to room.maxPlayers, ${max}`);
    }
    if (players > 0 && (behaviour === undefined || !this.host.behaviours[behaviour])) {
      throw new Error(`room.bots.fill: the room declares no bot behaviour ${JSON.stringify(behaviour)}`);
    }
    const level = players === 0 ? undefined : { players, behaviour: behaviour! };
    if (JSON.stringify(level) !== JSON.stringify(this.level)) this.host.filled(level ?? null);
    this.level = level;
    while (this.bots.size > 0 && this.host.seats() > players) this.remove(this.last()!);
  }

  /** The seats people may hold before a joining person takes a bot's. */
  limit(): number {
    return Math.min(this.level?.players ?? Infinity, this.host.room.maxPlayers);
  }

  /** Whether a fill level is set, so housekeeping adds bots up to it. */
  get filling(): boolean {
    return this.level !== undefined;
  }

  /** Whether `top` would add a bot now. */
  due(): boolean {
    return !!this.level && this.host.now() >= this.fillFrom && this.host.seats() < this.limit() && this.bots.size < MAX_BOTS;
  }

  /** Adds bots up to the fill level, in the room's housekeeping. */
  top(): void {
    if (!this.level || this.host.now() < this.fillFrom) return;
    // Worked out once, since a bot whose start throws is removed again within add.
    const n = Math.min(this.limit() - this.host.seats(), MAX_BOTS - this.bots.size);
    for (let i = 0; i < n && this.level && this.host.now() >= this.fillFrom; i++) {
      try {
        this.add(this.level.behaviour);
      } catch (e) {
        this.host.error(undefined, "room.bots.fill couldn't add a bot", e);
        this.broke();
        return;
      }
    }
  }

  private broke(): void {
    this.fillFrom = this.host.now() + PRESENCE_GRACE;
  }

  remove(bot: Bot | string): boolean {
    const player = typeof bot === "string" ? bot : bot.player;
    if (!this.bots.delete(player)) return false;
    this.host.changed(player);
    this.host.left(player);
    return true;
  }

  /** Puts back the bots of room state on wake, before onWake; `startAll` runs their `start` after it. */
  restore(records: readonly BotRecord[], next: number, level: FillLevel | undefined): void {
    if (level && !this.host.behaviours[level.behaviour]) {
      throw new Error(`room state fills with bots running behaviour ${level.behaviour}, which this build doesn't declare; add a migration`);
    }
    this.level = level;
    this.next = Math.max(this.next, next);
    for (const r of records) {
      if (!this.host.behaviours[r.behaviour]) throw new Error(`room state has bot ${r.player} running behaviour ${r.behaviour}, which this build doesn't declare; add a migration`);
      const bot = new RoomBot(r.player, r.behaviour, r.data);
      this.host.joined(r.player, r.name, r.status);
      bot.saved = JSON.stringify(r);
      this.bots.set(r.player, bot);
    }
  }

  startAll(): void {
    for (const bot of [...this.bots.values()]) {
      const b = this.host.behaviours[bot.behaviour]!;
      if (b.start && this.bots.get(bot.player) === bot) this.run(bot, "start", () => b.start!(bot, this.host.context));
    }
  }

  /** Runs every bot's `tick` and adds the inputs they set to `inputs`. */
  tick(dt: number, inputs: Map<string, unknown> | undefined): void {
    const tick = { ...this.host.context, dt };
    for (const bot of [...this.bots.values()]) {
      if (this.bots.get(bot.player) !== bot) continue;
      bot.input = undefined;
      const b = this.host.behaviours[bot.behaviour]!;
      if (b.tick) this.run(bot, "tick", () => b.tick!(bot, tick));
      if (inputs && bot.input !== undefined && this.bots.get(bot.player) === bot) inputs.set(bot.player, bot.input);
    }
  }

  /** Gives room state the bots whose record changed since it last had them; a bot whose data is no longer valid is removed. */
  sync(): void {
    for (const bot of [...this.bots.values()]) this.save(bot);
  }

  private save(bot: RoomBot): void {
    let record: BotRecord;
    try {
      record = this.record(bot);
    } catch (e) {
      this.host.error(bot.player, `bot ${bot.player}'s data can't be saved; the bot is removed`, e);
      this.remove(bot);
      this.broke();
      return;
    }
    const json = JSON.stringify(record);
    if (json === bot.saved) return;
    bot.saved = json;
    this.host.changed(record);
  }

  /** Every bot's record, for a full base. Throws when a bot's data isn't valid. */
  records(): BotRecord[] {
    return [...this.bots.values()].map((b) => this.record(b));
  }

  private record(bot: RoomBot): BotRecord {
    const data = JSON.parse(serializeData(bot.data, `bot ${bot.player}'s data`)) as Record<string, any>;
    const { name, status } = this.host.presenceOf(bot.player);
    return { player: bot.player, behaviour: bot.behaviour, name, status, data };
  }

  private run(bot: RoomBot, hook: string, fn: () => unknown): void {
    try {
      const r = fn();
      if (r && typeof (r as { then?: unknown }).then === "function") throw new Error(`${hook} returned a promise; it must be synchronous`);
    } catch (e) {
      this.host.error(bot.player, `bot behaviour ${bot.behaviour}'s ${hook} threw; the bot is removed`, e);
      this.remove(bot);
      this.broke();
    }
  }
}
