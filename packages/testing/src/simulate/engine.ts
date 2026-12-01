import type { Calls, Entity, EntityJSON, Kind, Misprediction, Prediction, RoomClient, Stepper } from "@irtio/client";
import type { NetworkConditions } from "@irtio/client/dev";
import type { ProjectSettings } from "@irtio/protocol";
import { type Connection, type HookContext, MAX_ROOM_STATE, type RoomDefinition, type WakeInfo } from "@irtio/room";
import { type RoomRuntime, UNTICKED_REPLAY_RATE } from "@irtio/room/host";
import {
  accepted,
  createTestHost,
  type EntityValues,
  entityValues,
  leaks,
  plain,
  RoomStoppedError,
  type RoomView,
  roomView,
  same,
  type TestClient,
  type TestHost,
  type TestRoom,
  values,
  viewDifferences,
} from "../index.js";
import { type Behaviour, type Bot, type Check, cheat, type Sim, type Simulation, type SpawnOptions, walk } from "./script.js";

export type { EntityValues } from "../index.js";

const DEFAULT_PLAYERS = 8;
const DEFAULT_SECONDS = 30;
const DEFAULT_MAX_MISPREDICTIONS = 10;
/** Failures of one invariant written to the trace; the rest are only counted. */
const TRACED_FAILURES = 20;
/** Mispredictions of one bot written to the trace; the rest are only counted. */
const TRACED_MISPREDICTIONS = 20;
const ROOM_ID = "sim";
const BUILT_IN = ["visibility", "prediction", "owned-writes", "room-errors", "limits", "reconnects", "convergence", "cheats", "bandwidth", "script"];

export type Status = "pass" | "fail" | "skip";

export interface Failure {
  invariant: string;
  tick: number;
  players: string[];
  message: string;
  entities?: EntityValues[];
  /** The stack of what threw, when the failure is a throw from outside the room's hooks. */
  stack?: string;
}

export interface InvariantResult {
  name: string;
  status: Status;
  /** How many times it was checked. */
  checks: number;
  failures: number;
  /** One line on what was checked or found. */
  detail: string;
  first?: Failure;
}

export interface SimulationResult {
  passed: boolean;
  seed: number;
  /** The room's ticks per second; 0 for a room without ticks, which the run counts on a 20 Hz clock. */
  tickRate: number;
  /** Ticks run after the bots joined, not counting the settling ticks at the end. */
  ticks: number;
  players: number;
  invariants: InvariantResult[];
  firstFailure: Failure | undefined;
  /** Average bytes per second for each connected player, down from the room and up to it. */
  traffic: { down: number; up: number };
  /** Milliseconds of wall time the run took, and per tick for the room and every client. */
  wall: { total: number; tick: { p50: number; p95: number; max: number } };
}

export interface SimulateOptions {
  /** The project rooms run in, for logs and tokens. Default "sim". */
  project?: string;
  /** The project's settings, as irt.config.ts declares them. */
  settings?: ProjectSettings;
  /** Receives each trace line, in order. */
  trace?: (line: Record<string, unknown>) => void;
}

/** What the room held as it sent one state update, which a client that applied the update holds too. */
interface UpdateRecord extends RoomView {
  generation: number;
  update: number;
  /** The order the room sent it in, across generations, since a wake or a crash starts update numbers again. */
  seq: number;
  /** The run's tick when the room sent it. */
  tick: number;
}

/** The last state update a client applied, and the connection it came on. */
interface Held {
  generation: number;
  update: number;
  connection: number;
}

interface Write {
  bot: SimBot;
  id: number;
  field: string;
  value: unknown;
  tick: number;
  /** The `seq` the room's next record takes when the bot wrote; only a record from there on can hold the write. */
  after: number;
  deadline: number;
  corrections: number;
  restored: number;
  /** Written by `bot.cheat`, so the room should refuse it. */
  cheat: boolean;
}

class Tally {
  checks = 0;
  failures = 0;
  first: Failure | undefined;
  traced = 0;
  skipped: string | undefined;
  constructor(readonly name: string) {}
}

function rng(seed: number, stream: number): () => number {
  let s = (Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(stream + 1, 0xc2b2ae35)) >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  return Math.round(sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]! * 1000) / 1000;
}

class SimBot implements Bot {
  readonly data: Record<string, any> = {};
  readonly predictions: Prediction<any, any>[] = [];
  readonly joinedAt: number;
  leftAt: number | undefined;
  /** The bot's own network, when it has one instead of the simulation's. */
  network: NetworkConditions | undefined;
  mispredictions = 0;
  overBudget = false;
  lastMisprediction: (Misprediction & { entity: number | undefined }) | undefined;
  /** Mispredictions seen as they happened, of which the first TRACED_MISPREDICTIONS are traced. */
  mispredicted = 0;
  overMispredicted = false;
  held: Held;
  /** The update that restored this bot's view, and the tick of its view then, until its view has been checked. */
  restoredAt: { generation: number; update: number; tick: number } | undefined;
  /** The tick by which a later update must have reached the bot, while `restoredAt` is set. */
  restoreBy: number | undefined;
  readonly random: () => number;
  readonly calls: RoomClient["calls"];

  constructor(
    private readonly run: Run,
    readonly index: number,
    readonly player: string,
    readonly test: TestClient,
    readonly behaviours: readonly Behaviour[],
  ) {
    this.joinedAt = run.tick;
    this.random = rng(run.seed, index);
    this.calls = test.client.calls;
    // The client is ready, so it has applied its first update.
    this.held = { generation: test.client.generation, update: test.client.update, connection: test.client.connection };
    test.client.addEventListener("update", (e) => (this.held = { generation: test.client.generation, update: e.detail.update, connection: test.client.connection }));
    test.client.addEventListener("open", (e) => e.reconnected && run.restored(this));
  }

  get client(): RoomClient {
    return this.test.client;
  }
  get stepper(): Stepper<any> | undefined {
    return this.run.def.stepper;
  }
  get messages(): readonly { message: unknown; tick: number }[] {
    return this.test.messages;
  }
  get connected(): boolean {
    return this.leftAt === undefined && this.client.readyState !== "closed";
  }

  send(message: unknown, opts?: { unreliable?: boolean }): void {
    if (this.client.readyState === "open") this.client.send(message, opts);
  }

  write(entity: Entity, fields: Record<string, unknown>): void {
    this.set(entity, fields, false);
  }

  cheat(entity: Entity, fields: Record<string, unknown>): void {
    this.set(entity, fields, true);
  }

  private set(entity: Entity, fields: Record<string, unknown>, cheat: boolean): void {
    const after = this.run.recorded;
    for (const [field, v] of Object.entries(fields)) {
      (entity as unknown as Record<string, unknown>)[field] = v;
      this.run.wrote({
        after,
        bot: this,
        id: entity.id,
        field,
        value: (entity as unknown as Record<string, unknown>)[field],
        tick: this.run.tick,
        deadline: this.run.tick + this.run.writeWindow(this),
        corrections: this.test.corrections.length,
        restored: this.test.reconnects,
        cheat,
      });
    }
  }

  predict<I, K extends Kind<any> = Kind>(
    stepper: Stepper<I>,
    opts: { sample: (prediction: Prediction<I, K>) => I; find?: (client: RoomClient) => Entity<K> | undefined },
  ): Prediction<I, K> {
    const find = opts.find ?? (() => this.own() as Entity<K> | undefined);
    const p = this.client.predict(stepper, { find, sample: opts.sample });
    p.addEventListener("mispredict", ({ detail: m }) => {
      this.lastMisprediction = { ...m, entity: p.entity?.id };
      if (this.mispredicted++ < TRACED_MISPREDICTIONS) {
        this.run.trace({ type: "mispredict", tick: m.tick, player: this.player, entity: p.entity?.id ?? null, fields: m.fields, delta: m.delta });
      }
    });
    this.predictions.push(p);
    return p;
  }

  own(): Entity | undefined {
    const kinds = this.client.schema.entities;
    for (const kind of kinds) for (const e of this.client.entities.mine(kind)) return e as unknown as Entity;
    for (const kind of kinds) for (const e of this.client.entities.all(kind)) if ((e as unknown as { owner?: unknown }).owner === this.player) return e;
    return undefined;
  }

  view<K extends Kind<any>>(kind: K): EntityJSON<K>[] {
    return this.test.view(kind);
  }

  wait(ticks: number): Promise<void> {
    return this.run.wait(ticks);
  }

  until(test: () => boolean, maxTicks?: number): Promise<boolean> {
    return this.run.until(test, maxTicks);
  }

  drop(): void {
    this.run.trace({ type: "drop", tick: this.run.tick, player: this.player });
    this.test.drop();
  }

  close(): void {
    if (this.leftAt !== undefined) return;
    this.leftAt = this.run.tick;
    this.run.trace({ type: "leave", tick: this.run.tick, player: this.player });
    void this.test.close();
  }
}

type Op = () => Promise<void>;

class Run {
  readonly seed: number;
  readonly def: RoomDefinition<any, any, any, any>;
  readonly host: TestHost<any, any, any, any>;
  readonly room: TestRoom<any, any, any, any>;
  /** The room's tick rate, 0 for a room without ticks. */
  readonly tickRate: number;
  /** The ticks a second the run counts in: the room's tick rate, or the 20 Hz clock of a room without ticks. */
  readonly rate: number;
  readonly bots: SimBot[] = [];
  private readonly random: () => number;
  /** In the order the room sent them. */
  private readonly records = new Map<string, UpdateRecord>();
  private latest: UpdateRecord | undefined;
  /** Records taken so far. */
  recorded = 0;
  private readonly history: number;
  private writes: Write[] = [];
  private readonly waits: { at: number; resolve: () => void }[] = [];
  private readonly untils: { test: () => boolean; deadline: number; resolve: (ok: boolean) => void }[] = [];
  private readonly ops: Op[] = [];
  private readonly leaked = new Set<string>();
  private readonly errors: Record<string, unknown>[] = [];
  private readonly tallies = new Map<string, Tally>();
  private lastTick = 0;
  private stopped = false;
  private peakState = 0;
  private peakEntities = 0;
  private cheatWrites = 0;
  private readonly lines: ((line: Record<string, unknown>) => void) | undefined;

  constructor(
    readonly sim: Simulation<any, any, any, any>,
    readonly opts: SimulateOptions,
  ) {
    this.seed = sim.seed ?? 1;
    this.random = rng(this.seed, -1);
    this.lines = opts.trace;
    const user = sim.room;
    this.tickRate = user.tickRate ?? 0;
    this.rate = user.tickRate ?? UNTICKED_REPLAY_RATE;
    this.history = this.rate * 5;
    // Every runtime starts with onCreate or onWake, before its first flush. A room woken from
    // sleep gets its connections back without onJoin, so onJoin alone would miss its flushes.
    this.def = {
      ...user,
      onCreate: (ctx: HookContext) => {
        this.watch(ctx.room as unknown as RoomRuntime);
        return user.onCreate?.(ctx);
      },
      onWake: (info: WakeInfo, ctx: HookContext) => {
        this.watch(ctx.room as unknown as RoomRuntime);
        return user.onWake?.(info, ctx);
      },
      // A join into a room with interest can be sent without a flush, under the next update number.
      onJoin: (conn: Connection, ctx: HookContext) => {
        const r = user.onJoin?.(conn, ctx);
        if (!(r instanceof Promise)) {
          this.record(ctx.room as unknown as RoomRuntime);
          return r;
        }
        return r.then(() => this.record(ctx.room as unknown as RoomRuntime));
      },
    };
    this.host = createTestHost(this.def, { project: opts.project ?? "sim", settings: opts.settings });
    this.room = this.host.room(ROOM_ID);
    for (const name of [...BUILT_IN, ...Object.keys(sim.invariants ?? {})]) {
      this.tallies.set(name, new Tally(name));
    }
  }

  /** The room's tick, or in a room without ticks the 20 Hz clock's, which goes on across a crash or a sleep. */
  get tick(): number {
    if (this.tickRate === 0) return Math.floor((this.host.clock.now() * this.rate) / 1000);
    return this.host.runtime(ROOM_ID)?.tick ?? this.lastTick;
  }

  /** The tick a bot's view is of, for failures: the tick of its last update, or the run's in a room without ticks. */
  private viewTick(bot: SimBot): number {
    return this.tickRate === 0 ? this.tick : bot.client.tick;
  }

  trace(line: Record<string, unknown>): void {
    this.lines?.(line);
  }

  writeWindow(bot: SimBot): number {
    const n = bot.network ?? this.sim.network;
    const ms = n ? n.rttMs + 2 * (n.jitterMs ?? 0) : 0;
    return this.rate + Math.ceil((ms / 1000) * this.rate) + 2;
  }

  private key(generation: number, update: number): string {
    return `${generation}:${update}`;
  }

  private readonly watched = new WeakSet<RoomRuntime>();

  /** Records what the room holds before each of its flushes, so every state update a client can apply has a record. */
  private watch(rt: RoomRuntime): void {
    if (this.watched.has(rt)) return;
    this.watched.add(rt);
    const flush = rt.flush.bind(rt);
    rt.flush = (betweenTicks?: boolean) => {
      this.record(rt);
      flush(betweenTicks);
    };
  }

  /** Records what the room holds under the update number its next update will carry. */
  private record(rt: RoomRuntime): void {
    this.watch(rt);
    const rec: UpdateRecord = { ...roomView(rt), generation: rt.address.generation, update: rt.update + 1, seq: this.recorded++, tick: this.tick };
    this.records.set(this.key(rec.generation, rec.update), rec);
    this.latest = rec;
    this.peakEntities = Math.max(this.peakEntities, rec.entities.size);
  }

  /**
   * Drops records older than the history, except the latest and those a bot holds: a quiet room
   * sends nothing for a long time, and its clients still hold its last update.
   */
  private trim(): void {
    const held = new Set(this.bots.map((b) => this.key(b.held.generation, b.held.update)));
    for (const [k, r] of this.records) {
      if (r.tick >= this.tick - this.history) break;
      if (r !== this.latest && !held.has(k)) this.records.delete(k);
    }
  }

  /**
   * The record of the update a bot holds. Undefined from a welcome until the first update on that
   * connection, since its connection ID then is one the held update's interest wasn't worked out for.
   */
  private recordOf(bot: SimBot): UpdateRecord | undefined {
    const h = bot.held;
    if (h.connection !== bot.client.connection || h.generation !== bot.client.generation) return undefined;
    return this.records.get(this.key(h.generation, h.update));
  }

  private fail(name: string, f: Omit<Failure, "invariant">): void {
    const t = this.tallies.get(name)!;
    t.failures++;
    const failure = { invariant: name, ...f };
    t.first ??= failure;
    if (t.traced++ < TRACED_FAILURES) this.trace({ type: "failure", ...failure });
  }

  wrote(w: Write): void {
    if (w.cheat) this.cheatWrites++;
    // Writes to a field within one tick go out as one, the last, and jitter can hold one back
    // until the next arrives, so the room applies both in one tick and keeps only the last.
    const jitterMs = (w.bot.network ?? this.sim.network)?.jitterMs ?? 0;
    const together = Math.ceil(((2 * jitterMs) / 1000) * this.rate);
    this.writes = this.writes.filter((x) => !(x.bot === w.bot && x.id === w.id && x.field === w.field && x.tick >= w.tick - together));
    this.writes.push(w);
  }

  wait(ticks: number): Promise<void> {
    return new Promise((resolve) => this.waits.push({ at: this.tick + Math.max(0, ticks), resolve }));
  }

  until(test: () => boolean, maxTicks = 10 * this.rate): Promise<boolean> {
    return new Promise((resolve) => this.untils.push({ test, deadline: this.tick + maxTicks, resolve }));
  }

  private queue<T>(op: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => this.ops.push(() => op().then(resolve, reject)));
  }

  spawn(opts: SpawnOptions = {}): Promise<SimBot> {
    return this.queue(() => this.connect(opts));
  }

  private async connect(opts: SpawnOptions): Promise<SimBot> {
    const index = this.bots.length;
    const player = opts.player ?? `bot-${index + 1}`;
    const network = opts.network ?? this.sim.network;
    const test = await this.room.connect({ player, meta: opts.meta, network, random: rng(this.seed, 10_000 + index) });
    const given = opts.behaviour ?? this.sim.behaviour ?? walk();
    const behaviours: Behaviour[] = Array.isArray(given) ? [...given] : [given as Behaviour];
    if (index < (this.sim.cheaters ?? 0) && !behaviours.some((b) => b.name === "cheat")) behaviours.push(cheat());
    const bot = new SimBot(this, index, player, test as TestClient, behaviours);
    bot.network = opts.network;
    this.bots.push(bot);
    this.trace({ type: "join", tick: this.tick, player, behaviours: behaviours.map((b) => b.name) });
    for (const b of behaviours) this.guard(`${b.name}.start for ${player}`, () => b.start?.(bot));
    return bot;
  }

  private guard(what: string, fn: () => unknown): void {
    try {
      const r = fn();
      if (r && typeof (r as Promise<unknown>).then === "function") (r as Promise<unknown>).catch((e) => this.scriptError(what, e));
    } catch (e) {
      this.scriptError(what, e);
    }
  }

  private scriptError(what: string, e: unknown): void {
    this.fail("script", { tick: this.tick, players: [], message: `${what} threw: ${e instanceof Error ? e.message : String(e)}` });
  }

  private crash(): Promise<void> {
    return this.queue(async () => {
      this.trace({ type: "crash", tick: this.tick });
      await this.host.crash();
    });
  }

  restored(bot: SimBot): void {
    this.trace({ type: "reconnected", tick: this.tick, player: bot.player });
    bot.restoredAt = { generation: bot.client.generation, update: bot.client.update, tick: this.viewTick(bot) };
    bot.restoreBy = this.tick + this.writeWindow(bot);
  }

  /**
   * Checks a reconnected bot's view once it has applied an update after the one that restored
   * it, so the check sees whether the room's later deltas land on the right values. A room with
   * nothing to send sends no update, so a view that gets no later one in the window is checked
   * as it is.
   */
  private checkRestore(bot: SimBot): void {
    const at = bot.restoredAt;
    if (at === undefined) return;
    if (!bot.connected || bot.client.readyState !== "open") {
      bot.restoredAt = undefined;
      return;
    }
    const rec = this.recordOf(bot);
    const advanced = bot.held.generation !== at.generation || bot.held.update !== at.update;
    const due = this.tick >= bot.restoreBy!;
    if (!rec) {
      if (due) bot.restoredAt = undefined;
      return;
    }
    if (!advanced && !due) return;
    bot.restoredAt = undefined;
    this.tallies.get("reconnects")!.checks++;
    const found = viewDifferences(bot.client, rec);
    if (found.problems.length === 0) return;
    const tick = this.viewTick(bot);
    this.fail("reconnects", {
      tick,
      players: [bot.player],
      message: `${bot.player}'s view of tick ${tick}, after reconnecting at tick ${at.tick}, isn't the room's: ${found.problems.join("; ")}`,
      entities: found.entities.slice(0, 10),
    });
  }

  private checkVisibility(): void {
    if (!this.def.interest) return;
    const t = this.tallies.get("visibility")!;
    for (const bot of this.bots) {
      if (!bot.connected || bot.client.readyState !== "open") continue;
      const rec = this.recordOf(bot);
      if (!rec?.admitted?.has(bot.client.connection)) continue;
      t.checks++;
      for (const e of leaks(bot.client, rec)) {
        const k = `${bot.player}:${e.id}`;
        if (this.leaked.has(k)) continue;
        this.leaked.add(k);
        this.fail("visibility", {
          tick: this.viewTick(bot),
          players: [bot.player],
          message: `${bot.player} sees ${e.kind} ${e.id}, which its interest excludes at tick ${this.viewTick(bot)}`,
          entities: [entityValues(bot.client, rec, e.id)],
        });
      }
    }
  }

  private checkPredictions(max: number): void {
    const t = this.tallies.get("prediction")!;
    for (const bot of this.bots) {
      if (bot.predictions.length === 0) continue;
      t.checks++;
      bot.mispredictions = bot.predictions.reduce((n, p) => n + p.mispredictions, 0);
      if (bot.mispredictions <= max || bot.overMispredicted) continue;
      bot.overMispredicted = true;
      const id = bot.predictions.find((p) => p.entity)?.entity?.id;
      const rec = this.recordOf(bot);
      const last = bot.lastMisprediction;
      const fields = last?.fields.map((f) => (last.delta[f] === undefined ? f : `${f} by ${Number(last.delta[f]!.toPrecision(3))}`)).join(", ");
      const where = last ? `; the last at tick ${last.tick}${last.entity === undefined ? "" : ` on entity ${last.entity}`}, in ${fields}` : "";
      this.fail("prediction", {
        tick: this.viewTick(bot),
        players: [bot.player],
        message: `${bot.player}'s prediction mispredicted ${bot.mispredictions} times, more than ${max}${where}`,
        entities:
          id === undefined
            ? undefined
            : [{ ...entityValues(bot.client, rec, id), client: values(bot.predictions.find((p) => p.entity)!.entity) }],
      });
    }
  }

  private checkWrites(final: boolean): void {
    const t = this.tallies.get("owned-writes")!;
    const due = this.writes.filter((w) => final || w.deadline <= this.tick);
    this.writes = this.writes.filter((w) => !due.includes(w));
    for (const w of due) {
      const bot = w.bot;
      if (!bot.connected || bot.test.reconnects > w.restored) continue;
      if (!w.cheat && bot.test.corrections.slice(w.corrections).some((c) => c.id === w.id && c.fields.includes(w.field))) {
        t.checks++;
        continue;
      }
      const e = bot.client.entities.get(w.id);
      if (!e || bot.client.entities.ownerOf(e) !== bot.player) continue;
      // The room may have applied the write and then a later one, so look for it in every update
      // since, a wake's new generation included.
      const held = this.records.get(this.key(bot.held.generation, bot.held.update));
      if (!held) continue;
      const seen = [...this.records.values()]
        .filter((r) => r.seq >= w.after && r.seq <= held.seq)
        .sort((a, b) => a.seq - b.seq)
        .map((r) => r.entities.get(w.id));
      if (seen.length === 0 || seen.some((r) => r === undefined)) continue;
      if (w.cheat) {
        this.checkCheat(w, seen.at(-1)!.kind, seen.some((r) => same(r!.values[w.field], w.value)));
        continue;
      }
      t.checks++;
      if (seen.some((r) => same(r!.values[w.field], w.value))) continue;
      const rec = this.recordOf(bot);
      const r = seen.at(-1)!;
      this.fail("owned-writes", {
        tick: this.viewTick(bot),
        players: [bot.player],
        message: `${bot.player} wrote ${r.kind} ${w.id}.${w.field} = ${JSON.stringify(plain(w.value))} at tick ${w.tick}; by tick ${this.viewTick(bot)} the room never had it and sent no correction`,
        entities: [entityValues(bot.client, rec, w.id)],
      });
    }
  }

  /** A cheat write the room held at any tick since is a hole, even when it was corrected later. */
  private checkCheat(w: Write, kind: string, held: boolean): void {
    this.tallies.get("cheats")!.checks++;
    if (!held) return;
    this.fail("cheats", {
      tick: this.viewTick(w.bot),
      players: [w.bot.player],
      message: `${w.bot.player} cheated, writing ${kind} ${w.id}.${w.field} = ${JSON.stringify(plain(w.value))} at tick ${w.tick}, and the room applied it: ${accepted(this.def, kind)}`,
      entities: [entityValues(w.bot.client, this.recordOf(w.bot), w.id)],
    });
  }

  private checkBandwidth(max: number | undefined): void {
    if (max === undefined) return;
    const t = this.tallies.get("bandwidth")!;
    for (const bot of this.bots) {
      if (!bot.connected) continue;
      t.checks++;
      const peak = bot.test.peakTickBytes;
      if (!peak || peak.bytes <= max || bot.overBudget) continue;
      bot.overBudget = true;
      this.fail("bandwidth", { tick: peak.tick, players: [bot.player], message: `the room sent ${bot.player} ${peak.bytes} bytes at tick ${peak.tick}, over the ${max} a tick allowed` });
    }
  }

  /** Compares each connected bot's view with what the room sent its connection in the update it last applied, once the run has settled. */
  private checkConvergence(): void {
    const t = this.tallies.get("convergence")!;
    for (const bot of this.bots) {
      if (!bot.connected || bot.client.readyState !== "open" || bot.restoredAt !== undefined) continue;
      const rec = this.recordOf(bot);
      if (!rec) continue;
      t.checks++;
      const found = viewDifferences(bot.client, rec);
      if (found.problems.length === 0) continue;
      this.fail("convergence", {
        tick: this.tick,
        players: [bot.player],
        message: `at the end of the run, ${bot.player}'s view of tick ${this.viewTick(bot)} isn't what the room sent it: ${found.problems.join("; ")}`,
        entities: found.entities.slice(0, 10),
      });
    }
  }

  private checkErrors(): void {
    for (const log of this.errors.splice(0)) {
      this.trace({ type: "error", tick: this.tick, log });
      const msg = String(log.msg ?? "");
      const limit = /left out$|presence; this player has none$/.test(msg);
      const player = typeof log.player === "string" ? [log.player] : [];
      const error = typeof log.error === "string" ? `: ${log.error.split("\n")[0]}` : typeof log.reason === "string" ? `: ${log.reason.split("\n")[0]}` : "";
      // A room without ticks logs tick 0.
      const tick = this.tickRate > 0 && typeof log.tick === "number" ? log.tick : this.tick;
      this.fail(limit ? "limits" : "room-errors", { tick, players: player, message: `${msg}${error}` });
    }
  }

  private checkLimits(max: number): void {
    const rt = this.host.runtime(ROOM_ID);
    if (!rt) return;
    const t = this.tallies.get("limits")!;
    t.checks++;
    let size: number;
    try {
      size = rt.base().length;
    } catch (e) {
      this.fail("limits", { tick: this.tick, players: [], message: (e as Error).message });
      return;
    }
    this.peakState = Math.max(this.peakState, size);
    if (size > max) this.fail("limits", { tick: this.tick, players: [], message: `room state is ${size} bytes, over the ${max} allowed` });
  }

  private checkUser(): void {
    const room = this.room.status === "active" ? this.room.live : undefined;
    if (!room) return;
    const check: Check = { tick: this.tick, room, bots: this.bots.filter((b) => b.connected) };
    for (const [name, fn] of Object.entries(this.sim.invariants ?? {})) {
      const t = this.tallies.get(name)!;
      t.checks++;
      let r: unknown;
      try {
        r = fn(check);
      } catch (e) {
        r = `threw: ${e instanceof Error ? e.message : String(e)}`;
      }
      if (r === false || typeof r === "string") {
        this.fail(name, { tick: this.tick, players: [], message: typeof r === "string" ? r : `${name} returned false` });
      }
    }
  }

  /** Runs one tick, or in a room without ticks moves the clock one tick of its 20 Hz. */
  private async step(): Promise<void> {
    try {
      await (this.tickRate > 0 ? this.host.tick(1) : this.host.advance(1000 / this.rate));
    } catch (e) {
      this.stopped = true;
      if (e instanceof RoomStoppedError) this.trace({ type: "stopped", tick: this.tickRate > 0 ? e.tick : this.tick, reason: e.reason });
      // A timer outside the room threw mid-tick, most likely a client's, such as a prediction
      // sending an input its sample returned, so the clock didn't finish the tick and the run
      // can't go on. The stack says whose it was.
      else {
        this.fail("script", {
          tick: this.tick,
          players: [],
          message: `tick ${this.tick} threw outside the room: ${e instanceof Error ? e.message : String(e)}; the run stopped`,
          stack: e instanceof Error ? e.stack : undefined,
        });
      }
    }
    this.lastTick = this.tick;
  }

  private settle(): void {
    for (const w of this.waits.filter((w) => w.at <= this.tick)) {
      this.waits.splice(this.waits.indexOf(w), 1);
      w.resolve();
    }
    for (const u of [...this.untils]) {
      let ok = false;
      try {
        ok = u.test();
      } catch (e) {
        this.scriptError("until", e);
      }
      if (!ok && u.deadline > this.tick) continue;
      this.untils.splice(this.untils.indexOf(u), 1);
      u.resolve(ok);
    }
  }

  private checks(maxMispredictions: number, maxTickBytes: number | undefined): void {
    this.checkErrors();
    for (const bot of this.bots) this.checkRestore(bot);
    this.checkVisibility();
    this.checkPredictions(maxMispredictions);
    this.checkWrites(false);
    this.checkBandwidth(maxTickBytes);
    this.checkUser();
    this.trim();
  }

  async go(): Promise<SimulationResult> {
    const started = performance.now();
    const sim = this.sim;
    const players = sim.players ?? DEFAULT_PLAYERS;
    const ticks = sim.ticks ?? DEFAULT_SECONDS * this.rate;
    const maxMispredictions = sim.maxMispredictions ?? DEFAULT_MAX_MISPREDICTIONS;
    const maxRoomState = sim.maxRoomState ?? MAX_ROOM_STATE;
    const maxTickBytes = sim.maxTickBytes;
    const behaviours = sim.behaviour ?? walk();
    this.trace({
      type: "start",
      seed: this.seed,
      tickRate: this.tickRate,
      ticks,
      players,
      behaviours: (Array.isArray(behaviours) ? behaviours : [behaviours as Behaviour]).map((b) => b.name),
      network: sim.network ?? null,
      interest: this.def.interest !== undefined,
      stepper: this.def.stepper !== undefined,
      invariants: [...this.tallies.keys()],
    });

    const errorLog = console.error;
    const random = Math.random;
    const dateNow = Date.now;
    console.error = (...args: unknown[]) => {
      if (args.length === 1 && typeof args[0] === "string") {
        try {
          const log = JSON.parse(args[0]) as Record<string, unknown>;
          if (log.level === "error") {
            this.errors.push(log);
            return;
          }
        } catch {
          // Room code's own output.
        }
      }
      errorLog(...args);
    };
    Math.random = rng(this.seed, -2);
    Date.now = () => this.host.clock.wall();
    const wall: number[] = [];
    try {
      await this.room.wake();
      for (let i = 0; i < players && !this.stopped; i++) await this.connect({});
      const start = this.tick;
      const drops = Array.from({ length: sim.drops ?? 0 }, () => start + Math.floor(ticks * (0.1 + 0.8 * this.random()))).sort((a, b) => a - b);
      if (sim.run) {
        const run = this;
        const handle: Sim = {
          get room() {
            return run.room.live;
          },
          get bots() {
            return run.bots.filter((b) => b.connected);
          },
          get tick() {
            return run.tick;
          },
          random: this.random,
          spawn: (opts) => this.spawn(opts),
          wait: (n) => this.wait(n),
          until: (test, max) => this.until(test, max),
          crash: () => this.crash(),
          log: (message, data) => this.trace({ type: "note", tick: this.tick, message, ...(data === undefined ? {} : { data }) }),
        };
        this.guard("run", () => sim.run!(handle));
      }
      let bytesDown = 0;
      let bytesUp = 0;
      const extra = Math.max(...this.bots.map((b) => this.writeWindow(b)), this.rate);
      for (let n = 0; n < ticks + extra && !this.stopped; n++) {
        const settling = n >= ticks;
        for (const op of this.ops.splice(0)) await op();
        this.settle();
        if (!settling) {
          while (drops.length > 0 && drops[0]! <= this.tick) {
            drops.shift();
            const live = this.bots.filter((b) => b.connected && b.client.readyState === "open");
            if (live.length > 0) live[Math.floor(this.random() * live.length)]!.drop();
          }
          for (const bot of this.bots) {
            if (!bot.connected || bot.client.readyState !== "open") continue;
            for (const b of bot.behaviours) if (b.tick) this.guard(`${b.name}.tick for ${bot.player}`, () => b.tick!(bot));
          }
        }
        const t0 = performance.now();
        await this.step();
        wall.push(performance.now() - t0);
        this.checks(maxMispredictions, maxTickBytes);
        if ((n + 1) % this.rate === 0) {
          this.checkLimits(maxRoomState);
          const down = this.bots.reduce((s, b) => s + b.test.bytesReceived, 0);
          const up = this.bots.reduce((s, b) => s + b.test.bytesSent, 0);
          this.trace({
            type: "second",
            tick: this.tick,
            players: this.bots.filter((b) => b.connected).length,
            entities: this.latest?.entities.size ?? 0,
            bytesDown: down - bytesDown,
            bytesUp: up - bytesUp,
          });
          bytesDown = down;
          bytesUp = up;
        }
      }
      this.checkErrors();
      this.checkWrites(true);
      this.checkLimits(maxRoomState);
      if (!this.stopped) this.checkConvergence();
    } finally {
      console.error = errorLog;
      Math.random = random;
      Date.now = dateNow;
    }
    return this.result(ticks, players, maxMispredictions, maxRoomState, maxTickBytes, performance.now() - started, wall);
  }

  private result(ticks: number, players: number, maxMispredictions: number, maxRoomState: number, maxTickBytes: number | undefined, total: number, wall: number[]): SimulationResult {
    const end = this.tick;
    const seconds = this.bots.reduce((s, b) => s + ((b.leftAt ?? end) - b.joinedAt) / this.rate, 0);
    const down = this.bots.reduce((s, b) => s + b.test.bytesReceived, 0);
    const up = this.bots.reduce((s, b) => s + b.test.bytesSent, 0);
    const t = (name: string) => this.tallies.get(name)!;
    if (!this.def.interest) t("visibility").skipped = "the room has no interest, so every client sees every entity";
    if (this.tickRate === 0) t("prediction").skipped = "the room has no ticks, so nothing predicts";
    else if (t("prediction").checks === 0) t("prediction").skipped = "no bot predicted; walk predicts when the room has a stepper";
    if (t("owned-writes").checks === 0) t("owned-writes").skipped = "no bot wrote an owned entity with bot.write";
    if (t("reconnects").checks === 0) t("reconnects").skipped = "no bot reconnected; set drops or call bot.drop()";
    if (t("convergence").checks === 0) t("convergence").skipped = "no bot was connected at the end of the run";
    if (t("cheats").checks === 0) {
      t("cheats").skipped =
        this.cheatWrites > 0
          ? "no cheat write could be checked: the bots that made them reconnected or lost the entity first"
          : this.bots.some((b) => b.behaviours.some((x) => x.name === "cheat"))
            ? "the cheating bots owned no entity with a writable number field"
            : "no bot cheated; set cheaters or call bot.cheat";
    }
    const peakTick = Math.max(0, ...this.bots.map((b) => b.test.peakTickBytes?.bytes ?? 0));
    if (maxTickBytes === undefined) t("bandwidth").skipped = `no budget set; the most sent to one connection in a tick was ${peakTick} bytes; set maxTickBytes`;
    const mispredictions = this.bots.map((b) => b.mispredictions);
    const detail: Record<string, () => string> = {
      visibility: () => `${t("visibility").checks} client views checked against the room's interest`,
      prediction: () => `${mispredictions.reduce((a, b) => a + b, 0)} mispredictions, at most ${Math.max(0, ...mispredictions)} for one bot (allowed ${maxMispredictions})`,
      "owned-writes": () => `${t("owned-writes").checks} owned writes applied or corrected`,
      "room-errors": () => `${t("room-errors").failures} errors logged by the room`,
      limits: () => `room state peaked at ${this.peakState} bytes (allowed ${maxRoomState}), ${this.peakEntities} entities`,
      reconnects: () => `${t("reconnects").checks} reconnects restored the room's state`,
      convergence: () => `${t("convergence").checks} bots held what the room sent them at the end`,
      cheats: () => `${t("cheats").checks} cheat writes refused or changed by the room`,
      bandwidth: () => `at most ${peakTick} bytes sent to one connection in a tick (allowed ${maxTickBytes})`,
      script: () => `${t("script").failures} errors thrown by the script and behaviours`,
    };
    const invariants = [...this.tallies.values()].map((x): InvariantResult => {
      const status: Status = x.failures > 0 ? "fail" : x.skipped ? "skip" : "pass";
      const r: InvariantResult = {
        name: x.name,
        status,
        checks: x.checks,
        failures: x.failures,
        detail: status === "fail" ? x.first!.message : (x.skipped ?? detail[x.name]?.() ?? `${x.checks} ticks checked`),
      };
      if (x.first) r.first = x.first;
      return r;
    });
    const failures = invariants.flatMap((i) => (i.first ? [i.first] : []));
    const firstFailure = failures.sort((a, b) => a.tick - b.tick)[0];
    const sorted = [...wall].sort((a, b) => a - b);
    const result: SimulationResult = {
      passed: firstFailure === undefined,
      seed: this.seed,
      tickRate: this.tickRate,
      ticks,
      players,
      invariants,
      firstFailure,
      traffic: { down: seconds > 0 ? Math.round(down / seconds) : 0, up: seconds > 0 ? Math.round(up / seconds) : 0 },
      wall: { total: Math.round(total), tick: { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), max: percentile(sorted, 1) } },
    };
    for (const bot of this.bots) {
      if (bot.mispredicted > TRACED_MISPREDICTIONS) this.trace({ type: "mispredicts", tick: end, player: bot.player, traced: TRACED_MISPREDICTIONS, total: bot.mispredicted });
    }
    this.trace({ type: "end", tick: end, passed: result.passed, invariants, firstFailure: firstFailure ?? null, traffic: result.traffic, wall: result.wall });
    return result;
  }
}

/**
 * Runs a simulation in process: the room on a test host with a controlled clock, and each bot a
 * real @irtio/client connection over an in-memory transport, optionally through simulateNetwork.
 * Checks the built-in and the script's invariants after every tick, or every 50 ms of a 20 Hz
 * clock in a room without ticks.
 */
export function simulate<S extends Kind<any>, P extends Kind<any>, D extends object, C extends Calls<any>>(
  sim: Simulation<S, P, D, C>,
  opts: SimulateOptions = {},
): Promise<SimulationResult> {
  return new Run(sim as unknown as Simulation<any, any, any, any>, opts).go();
}

/** The result as lines for a terminal: one per invariant, then traffic and timing. */
export function summarize(r: SimulationResult): string[] {
  const rate = r.tickRate || UNTICKED_REPLAY_RATE;
  const seconds = (r.ticks / rate).toFixed(1);
  const ran = r.tickRate > 0 ? `${r.ticks} ticks (${seconds} s at ${r.tickRate} Hz)` : `${r.ticks} steps of ${1000 / rate} ms (${seconds} s; the room has no ticks)`;
  const lines = [`${r.players} players, ${ran}, seed ${r.seed}, in ${(r.wall.total / 1000).toFixed(1)} s`];
  const width = Math.max(...r.invariants.map((i) => i.name.length));
  for (const i of r.invariants) {
    const count = i.failures > 1 ? ` (${i.failures} failures)` : "";
    lines.push(`  ${i.status === "fail" ? "FAIL" : i.status}  ${i.name.padEnd(width)}  ${i.detail}${count}`);
  }
  lines.push(`  traffic per player: ${(r.traffic.down / 1024).toFixed(2)} KB/s down, ${(r.traffic.up / 1024).toFixed(2)} KB/s up`);
  lines.push(`  wall time per tick: p50 ${r.wall.tick.p50} ms, p95 ${r.wall.tick.p95} ms, max ${r.wall.tick.max} ms`);
  return lines;
}
