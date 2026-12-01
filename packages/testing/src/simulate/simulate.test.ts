import { call, CallRejected, combine, defineCalls, defineRoom, defineSchema, defineStepper, entity, grid, type Interest, type Room, type RoomDefinition } from "@irtio/room";
import { UNTICKED_REPLAY_RATE } from "@irtio/room/host";
import { describe, expect, expectTypeOf, it } from "vitest";
import { type Behaviour, type Bot, chat, defineSimulation, idle, simulate, type Simulation, walk } from "./index.js";
import { UNTICKED_RATE } from "./script.js";

const Runner = entity("runner", { owner: "string", x: "f32", y: "f32" });
const Cursor = entity("cursor", { x: "f32", y: "f32" }, { writable: ["x", "y"] });
const Score = entity("score", { steps: "u32" });
const schema = defineSchema({ state: Score, entities: [Runner, Cursor] });

const stepper = defineStepper<{ dx: number; dy: number }>({
  parseInput(raw) {
    const i = raw as { dx?: unknown; dy?: unknown };
    if (typeof i.dx !== "number" || typeof i.dy !== "number" || Math.abs(i.dx) > 1 || Math.abs(i.dy) > 1) throw new TypeError("input is { dx, dy }");
    return { dx: i.dx, dy: i.dy };
  },
  step(world, inputs, dt) {
    for (const r of world.all(Runner)) {
      const input = inputs.get(r.owner);
      if (!input) continue;
      r.x = Math.min(200, Math.max(0, r.x + input.dx * 40 * dt));
      r.y = Math.min(200, Math.max(0, r.y + input.dy * 40 * dt));
    }
  },
});

/** Players run on a 200 by 200 field and see runners within 60 units; cursors are clamped to 0 to 100. */
const field = defineRoom({ tickRate: 20,
  schema,
  stepper,
  interest: combine(
    grid({
      cellSize: 25,
      dims: "xy",
      range: 60,
      kinds: [Runner],
      around: (conn) => conn.data.runner,
    }),
  ),
  onJoin(conn, { room }) {
    conn.data.runner =
      [...room.entities.all(Runner)].find((r) => r.owner === conn.player) ??
      room.entities.create(Runner, { owner: conn.player, x: Math.random() * 200, y: Math.random() * 200 });
    if ([...room.entities.ownedBy(conn.player, Cursor)].length === 0) room.entities.create(Cursor, {}, { owner: conn.player });
  },
  writes: {
    cursor(write) {
      return write.x === undefined ? write : { ...write, x: Math.min(100, Math.max(0, write.x)) };
    },
  },
  onTick({ room }) {
    room.state.steps += 1;
  },
  onLeave(conn, { room }) {
    room.entities.delete(conn.data.runner);
  },
});

/** Moves the bot's cursor right by 7 each second, so the room clamps it at 100 and corrects it. */
const cursor: Behaviour = {
  name: "cursor",
  tick(bot) {
    if (bot.client.tick % 20 !== 0) return;
    const c = [...bot.client.entities.mine(Cursor)][0];
    if (c) bot.write(c, { x: c.x + 7 });
  },
};

// Interest by team, where keysOf reads a team table the room changes without touching the
// entity: the room's index keeps the old key, so the old team goes on seeing a player who left it.
const teams = new Map<string, string>();
const byTeam: Interest = {
  keysOf: (e) => [teams.get((e as unknown as { owner: string }).owner) ?? "none"],
  subscriptionsOf: (conn) => [teams.get(conn.player) ?? "none"],
};
const leaky = defineRoom({ tickRate: 20,
  schema,
  interest: byTeam,
  onJoin(conn, { room }) {
    teams.set(conn.player, room.connections.size % 2 === 0 ? "red" : "blue");
    room.entities.create(Runner, { owner: conn.player });
  },
  onTick({ room }) {
    if (room.tick % 40 !== 0) return;
    const players = [...room.connections.values()].map((c) => c.player);
    const p = players[(room.tick / 40) % players.length]!;
    teams.set(p, teams.get(p) === "red" ? "blue" : "red");
  },
});

const Secret = entity("secret", { word: "string" }, { hidden: true });
const Hand = entity("hand", { owner: "string", cards: "u32" }, { ownerOnly: ["cards"] });
const Stroke = entity("stroke", { pts: "bytes" });
const Spark = entity("spark", { by: "string" });

/**
 * A room that keeps a hidden secret and an owner-only field, grows a bytes field from messages
 * between ticks, and creates and deletes an entity in each onJoin, so a crash churns it between two ticks.
 */
const parlour = defineRoom({ tickRate: 20,
  schema: defineSchema({ entities: [Secret, Hand, Stroke, Spark] }),
  onCreate({ room }) {
    room.entities.create(Secret, { word: "apple" });
    room.entities.create(Stroke, { pts: new Uint8Array(0) });
  },
  onJoin(conn, { room }) {
    if (![...room.entities.all(Hand)].some((h) => h.owner === conn.player)) room.entities.create(Hand, { owner: conn.player }, { owner: conn.player });
    for (const s of room.entities.all(Spark)) room.entities.delete(s);
    room.entities.create(Spark, { by: conn.player });
  },
  onMessage(message, { room, connection: conn }) {
    if ((message as { type?: string }).type !== "draw") return;
    const stroke = [...room.entities.all(Stroke)][0]!;
    const pts = new Uint8Array(stroke.pts.length + 16);
    pts.set(stroke.pts);
    stroke.pts = pts;
    for (const h of room.entities.all(Hand)) if (h.owner === conn.player) h.cards += 1;
  },
});

const draw: Behaviour = {
  name: "draw",
  tick(bot) {
    bot.send({ type: "draw" });
  },
};

async function traced(sim: Simulation<any, any, any, any>) {
  const lines: Record<string, unknown>[] = [];
  const result = await simulate(sim, { trace: (l) => lines.push(l) });
  return { result, lines };
}

describe("simulate", () => {
  it("passes a room whose views, predictions, owned writes and reconnects hold", async () => {
    const { result } = await traced(defineSimulation(field, { players: 6, ticks: 200, drops: 3, behaviour: [walk(), cursor] }));
    const status = Object.fromEntries(result.invariants.map((i) => [i.name, i.status]));
    expect(status).toEqual({
      visibility: "pass",
      prediction: "pass",
      "owned-writes": "pass",
      "room-errors": "pass",
      limits: "pass",
      reconnects: "pass",
      convergence: "pass",
      cheats: "skip",
      bandwidth: "skip",
      script: "pass",
    });
    expect(result.passed).toBe(true);
    const byName = Object.fromEntries(result.invariants.map((i) => [i.name, i]));
    expect(byName.visibility!.checks).toBeGreaterThan(1000);
    expect(byName["owned-writes"]!.checks).toBeGreaterThan(10);
    expect(byName.reconnects!.checks).toBe(3);
    expect(result.traffic.down).toBeGreaterThan(0);
    expect(result.traffic.up).toBeGreaterThan(0);
  }, 30_000);

  it("passes under a simulated network with loss and jitter", async () => {
    const { result } = await traced(
      defineSimulation(field, { players: 4, ticks: 200, network: { rttMs: 120, jitterMs: 20, loss: 0.05 }, maxMispredictions: 50, behaviour: [walk(), cursor] }),
    );
    expect(result.invariants.filter((i) => i.status === "fail")).toEqual([]);
  }, 30_000);

  it("checks a reconnect against only what the connection is sent, as of the update it applied", async () => {
    const { result } = await traced(
      defineSimulation(parlour, {
        players: 6,
        ticks: 300,
        drops: 6,
        network: { rttMs: 120, jitterMs: 20 },
        behaviour: draw,
        async run(sim) {
          await sim.wait(150);
          await sim.crash();
        },
      }),
    );
    expect(result.invariants.find((i) => i.name === "reconnects")).toMatchObject({ status: "pass", checks: 12 });
    expect(result.passed).toBe(true);
  }, 30_000);

  it("fails the script invariant, rather than throwing, when walk can't drive a stepper's input kind", async () => {
    const Piece = entity("piece", { owner: "string", x: "i16", rot: "u8" });
    const turns = defineStepper<{ dx: number; rot: number; drop: number }>({
      parseInput: (raw) => raw as { dx: number; rot: number; drop: number },
      step(world, inputs) {
        for (const p of world.all(Piece)) {
          const i = inputs.get(p.owner);
          if (i) p.rot = (p.rot + i.rot) % 4;
        }
      },
    });
    const tetris = defineRoom({ tickRate: 20,
      schema: defineSchema({ entities: [Piece], input: entity("input", { dx: "i8", rot: "i8", drop: "u8" }) }),
      stepper: turns,
      onJoin(conn, { room }) {
        room.entities.create(Piece, { owner: conn.player });
      },
    });
    const { result } = await traced(defineSimulation(tetris, { players: 2, ticks: 40 }));
    expect(result.invariants.find((i) => i.name === "script")).toMatchObject({
      status: "fail",
      failures: 2,
      first: {
        message:
          "walk.start for bot-1 threw: walk() predicts with { dx, dy } of -1, 0 or 1, which the input kind input can't hold (rot i8, drop u8); give the bots a behaviour that calls bot.predict with your input",
      },
    });

    const careless: Behaviour = {
      name: "careless",
      start(bot) {
        bot.predict(bot.stepper!, { sample: () => ({ dx: 0, rot: 0.5, drop: 0 }) });
      },
    };
    const { result: thrown } = await traced(defineSimulation(tetris, { players: 1, ticks: 40, behaviour: careless }));
    expect(thrown.passed).toBe(false);
    const first = thrown.invariants.find((i) => i.name === "script")!.first!;
    expect(first.message).toMatch(/^tick \d+ threw outside the room: input input.rot must be an integer; the run stopped$/);
    expect(first.stack).toMatch(/^TypeError: input input.rot must be an integer\n {4}at /);
  }, 30_000);

  it("fails the reconnects invariant when a reconnected client's view differs from every update the room sent", async () => {
    const Sign = entity("sign", { lines: "json" });
    const quiet = defineRoom({ tickRate: 20,
      schema: defineSchema({ entities: [Sign] }),
      onCreate({ room }) {
        room.entities.create(Sign, { lines: ["welcome"] });
      },
    });
    const { result } = await traced(
      defineSimulation(quiet, {
        players: 2,
        ticks: 60,
        behaviour: idle(),
        async run(sim) {
          await sim.wait(10);
          const bot = sim.bots[0]!;
          // Mutating the client's own copy in place sends nothing, so the view goes wrong
          // where the room never changes it, as an update lost in a resume would leave it.
          bot.client.addEventListener("open", (e) => e.reconnected && ([...bot.client.entities.all(Sign)][0]!.lines as string[]).push("forged"));
          bot.drop();
        },
      }),
    );
    const reconnects = result.invariants.find((i) => i.name === "reconnects")!;
    expect(reconnects).toMatchObject({ status: "fail", failures: 1 });
    expect(reconnects.first!.message).toMatch(/^bot-1's view of tick \d+, after reconnecting at tick \d+, isn't the room's: 1 entities differ from the room's or are missing$/);
    expect(reconnects.first!.entities).toEqual([expect.objectContaining({ kind: "sign", room: { lines: ["welcome"] }, client: { lines: ["welcome", "forged"] } })]);
  }, 30_000);

  it("says which tick, entity and fields a bot mispredicted, and traces each one", async () => {
    // The room moves runners itself, which the stepper doesn't predict.
    const pushy = defineRoom({ tickRate: 20,
      ...field,
      interest: undefined,
      onJoin(conn, { room }) {
        room.entities.create(Runner, { owner: conn.player, x: 100, y: 100 }, { owner: conn.player });
      },
      onTick({ room }) {
        if (room.tick % 10 === 0) for (const r of room.entities.all(Runner)) r.y = Math.min(200, r.y + 5);
      },
    });
    const { result, lines } = await traced(defineSimulation(pushy, { players: 1, ticks: 100, maxMispredictions: 2 }));
    const prediction = result.invariants.find((i) => i.name === "prediction")!;
    expect(prediction.status, prediction.detail).toBe("fail");
    expect(prediction.first!.message).toMatch(/^bot-1's prediction mispredicted 3 times, more than 2; the last at tick \d+ on entity \d+, in y by -5$/);
    const traced3 = lines.filter((l) => l.type === "mispredict");
    expect(traced3.length).toBeGreaterThanOrEqual(3);
    expect(traced3[0]).toEqual({ type: "mispredict", tick: expect.any(Number), player: "bot-1", entity: expect.any(Number), fields: ["y"], delta: { y: -5 } });
  }, 30_000);

  it("fails the visibility invariant when a client sees what its interest excludes", async () => {
    teams.clear();
    const { result, lines } = await traced(defineSimulation(leaky, { players: 4, ticks: 100, behaviour: idle() }));
    expect(result.passed).toBe(false);
    const visibility = result.invariants.find((i) => i.name === "visibility")!;
    expect(visibility.status).toBe("fail");
    const first = visibility.first!;
    expect(first.tick).toBe(result.firstFailure!.tick);
    expect(first.players).toHaveLength(1);
    expect(first.entities![0]).toMatchObject({ kind: "runner", room: { owner: expect.any(String) }, client: { owner: expect.any(String) } });
    expect(first.message).toMatch(/^bot-\d sees runner \d+, which its interest excludes at tick \d+$/);
    expect(lines.find((l) => l.type === "failure")).toEqual({ type: "failure", ...first });
  }, 30_000);

  it("fails on errors the room logs and on the script's own invariants", async () => {
    const strict = defineRoom({ tickRate: 20,
      schema,
      onMessage(message) {
        if ((message as { type?: string }).type === "chat") throw new Error("chat isn't supported");
      },
    });
    const { result } = await traced(
      defineSimulation(strict, {
        players: 2,
        ticks: 200,
        behaviour: chat({ every: 1 }),
        invariants: {
          "no more than 100 steps": ({ tick }) => tick <= 100 || `tick ${tick} is past 100`,
        },
      }),
    );
    const byName = Object.fromEntries(result.invariants.map((i) => [i.name, i]));
    expect(byName["room-errors"]).toMatchObject({ status: "fail", first: { message: "onMessage threw; the message was dropped: Error: chat isn't supported" } });
    expect(byName["room-errors"]!.first!.players).toEqual([expect.stringMatching(/^bot-[12]$/)]);
    expect(byName["no more than 100 steps"]).toMatchObject({ status: "fail", first: { message: expect.stringMatching(/^tick 10\d is past 100$/) } });
    expect(byName.visibility!.status).toBe("skip");
  }, 30_000);

  it("fails the cheats invariant when the room applies a cheating bot's write, saying why it could", async () => {
    const { result } = await traced(defineSimulation(field, { players: 3, ticks: 300, cheaters: 2, behaviour: idle() }));
    const cheats = result.invariants.find((i) => i.name === "cheats")!;
    expect(cheats.status).toBe("fail");
    // The handler clamps x, so only the cheats at y get through.
    expect(cheats.first!.message).toMatch(/^bot-[12] cheated, writing cursor \d+\.y = -?1000000 at tick \d+, and the room applied it: its cursor write handler let it through$/);
    expect(cheats.checks).toBeGreaterThan(cheats.failures);
    expect(cheats.first!.entities).toEqual([expect.objectContaining({ kind: "cursor" })]);

    const unguarded = defineRoom({ ...field, writes: undefined });
    const { result: open } = await traced(defineSimulation(unguarded, { players: 1, ticks: 100, cheaters: 1, behaviour: idle() }));
    expect(open.invariants.find((i) => i.name === "cheats")!.first!.message).toMatch(/the room applied it: cursor has no write handler, so the room applies any value of the field's type$/);
  }, 30_000);

  it("passes the cheats invariant when the room refuses every cheat, beside walking bots", async () => {
    const Pin = entity("pin", { x: "u8", y: "u8" }, { writable: ["x", "y"] });
    const board = defineRoom({ tickRate: 20,
      schema: defineSchema({ entities: [Pin] }),
      onJoin(conn, { room }) {
        if ([...room.entities.ownedBy(conn.player, Pin)].length === 0) room.entities.create(Pin, { x: 50, y: 50 }, { owner: conn.player });
      },
      writes: {
        pin: (write) => ({
          ...(write.x === undefined ? {} : { x: Math.min(100, write.x) }),
          ...(write.y === undefined ? {} : { y: Math.min(100, write.y) }),
        }),
      },
    });
    const { result } = await traced(defineSimulation(board, { players: 4, ticks: 300, cheaters: 2 }));
    expect(result.invariants.filter((i) => i.status === "fail")).toEqual([]);
    const cheats = result.invariants.find((i) => i.name === "cheats")!;
    expect(cheats.status).toBe("pass");
    expect(cheats.detail).toMatch(/^\d+ cheat writes refused or changed by the room$/);
    expect(cheats.checks).toBeGreaterThan(5);

    const { result: honest } = await traced(defineSimulation(board, { players: 1, ticks: 20 }));
    expect(honest.invariants.find((i) => i.name === "cheats")).toMatchObject({ status: "skip", detail: "no bot cheated; set cheaters or call bot.cheat" });
  }, 30_000);

  it("fails the convergence invariant when a client ends the run holding what the room never sent", async () => {
    const Sign = entity("sign", { lines: "json" });
    const quiet = defineRoom({ tickRate: 20,
      schema: defineSchema({ entities: [Sign] }),
      onCreate({ room }) {
        room.entities.create(Sign, { lines: ["welcome"] });
      },
    });
    const { result } = await traced(
      defineSimulation(quiet, {
        players: 2,
        ticks: 60,
        behaviour: idle(),
        async run(sim) {
          await sim.wait(10);
          ([...sim.bots[1]!.client.entities.all(Sign)][0]!.lines as string[]).push("forged");
        },
      }),
    );
    const convergence = result.invariants.find((i) => i.name === "convergence")!;
    expect(convergence).toMatchObject({ status: "fail", checks: 2, failures: 1 });
    expect(convergence.first!.message).toMatch(/^at the end of the run, bot-2's view of tick \d+ isn't what the room sent it: 1 entities differ from the room's or are missing$/);
    expect(convergence.first!.entities).toEqual([expect.objectContaining({ kind: "sign", room: { lines: ["welcome"] }, client: { lines: ["welcome", "forged"] } })]);
  }, 30_000);

  it("fails the bandwidth invariant once for each bot the room sends more than maxTickBytes in a tick", async () => {
    const { result } = await traced(defineSimulation(parlour, { players: 3, ticks: 100, behaviour: draw, maxTickBytes: 500 }));
    const bandwidth = result.invariants.find((i) => i.name === "bandwidth")!;
    expect(bandwidth).toMatchObject({ status: "fail", failures: 3 });
    expect(bandwidth.first!.message).toMatch(/^the room sent bot-\d \d+ bytes at tick \d+, over the 500 a tick allowed$/);

    const { result: roomy } = await traced(defineSimulation(parlour, { players: 3, ticks: 100, behaviour: draw, maxTickBytes: 1_000_000 }));
    expect(roomy.invariants.find((i) => i.name === "bandwidth")!.detail).toMatch(/^at most \d+ bytes sent to one connection in a tick \(allowed 1000000\)$/);
    const { result: unset } = await traced(defineSimulation(parlour, { players: 1, ticks: 20, behaviour: draw }));
    expect(unset.invariants.find((i) => i.name === "bandwidth")).toMatchObject({
      status: "skip",
      detail: expect.stringMatching(/^no budget set; the most sent to one connection in a tick was \d+ bytes; set maxTickBytes$/),
    });
  }, 30_000);

  it("is deterministic for a seed", async () => {
    const sim = (seed: number) => defineSimulation(field, { players: 4, ticks: 100, seed, drops: 1, network: { rttMs: 60, jitterMs: 30, loss: 0.1 }, behaviour: [walk(), chat(), cursor] });
    const strip = (lines: Record<string, unknown>[]) => lines.map(({ wall: _, ...l }) => l);
    const a = await traced(sim(7));
    const b = await traced(sim(7));
    const c = await traced(sim(8));
    expect(strip(a.lines)).toEqual(strip(b.lines));
    expect(strip(a.lines)).not.toEqual(strip(c.lines));
  }, 30_000);

  it("runs a scenario that spawns, waits, crashes and calls", async () => {
    const notes: string[] = [];
    const { result, lines } = await traced(
      defineSimulation(field, {
        players: 2,
        ticks: 200,
        behaviour: idle(),
        async run(sim) {
          await sim.wait(20);
          const late = await sim.spawn({ player: "late" });
          notes.push(`${late.player} joined at ${sim.tick}`);
          await sim.crash();
          const back = await late.until(() => late.client.readyState === "open");
          sim.log("late is back", { back });
          late.close();
        },
      }),
    );
    expect(notes).toEqual([expect.stringMatching(/^late joined at \d+$/)]);
    expect(lines.find((l) => l.type === "note")).toMatchObject({ message: "late is back", data: { back: true } });
    expect(lines.filter((l) => l.type === "reconnected").map((l) => l.player).sort()).toEqual(["bot-1", "bot-2", "late"]);
    expect(result.invariants.find((i) => i.name === "reconnects")).toMatchObject({ status: "pass", checks: 3 });
  }, 30_000);

  it("lets a bot call the room's calls as the client does", async () => {
    const Count = entity("count", { n: "u16" });
    const counter = defineRoom({
      tickRate: 20,
      schema: defineSchema({ state: Count, calls: defineCalls<{ bump(by: number): number }>() }),
      calls: { bump: (by, { room }) => (room.state.n += by) },
    });
    const replies: number[] = [];
    const { result } = await traced(
      defineSimulation(counter, {
        players: 1,
        ticks: 20,
        async run(sim) {
          await sim.wait(1);
          expectTypeOf(sim.bots[0]!.calls.bump).parameter(0).toEqualTypeOf<number>();
          replies.push(await sim.bots[0]!.calls.bump(2), await sim.bots[0]!.calls.bump(3));
        },
      }),
    );
    expect(replies).toEqual([2, 5]);
    expect(result.invariants.find((i) => i.name === "room-errors")!.status).toBe("pass");
  }, 30_000);

  it("writes a trace of JSON lines from start to end", async () => {
    const { result, lines } = await traced(defineSimulation(field, { players: 2, ticks: 40 }));
    for (const l of lines) expect(JSON.parse(JSON.stringify(l))).toEqual(l);
    expect(lines[0]).toEqual({
      type: "start",
      seed: 1,
      tickRate: 20,
      ticks: 40,
      players: 2,
      behaviours: ["walk"],
      network: null,
      interest: true,
      stepper: true,
      invariants: ["visibility", "prediction", "owned-writes", "room-errors", "limits", "reconnects", "convergence", "cheats", "bandwidth", "script"],
    });
    expect(lines.filter((l) => l.type === "join").map((l) => l.player)).toEqual(["bot-1", "bot-2"]);
    expect(lines.filter((l) => l.type === "second")[0]).toEqual({
      type: "second",
      tick: expect.any(Number),
      players: 2,
      entities: 4,
      bytesDown: expect.any(Number),
      bytesUp: expect.any(Number),
    });
    expect(lines.at(-1)).toEqual({
      type: "end",
      tick: expect.any(Number),
      passed: true,
      invariants: result.invariants,
      firstFailure: null,
      traffic: result.traffic,
      wall: result.wall,
    });
  }, 30_000);
});

/** The room with `tickRate`, or without ticks when it's undefined. */
function at(room: RoomDefinition<any, any, any, any>, tickRate: number | undefined): RoomDefinition<any, any, any, any> {
  return defineRoom({ ...room, tickRate } as RoomDefinition<any, any, any, any>);
}

const KINDS = [
  { kind: "without ticks", tickRate: undefined },
  { kind: "at 20 ticks a second", tickRate: 20 },
];

const Match = entity("match", { phase: "string", round: "u8", endsAt: "f64", host: "string" });
const Phone = entity("phone", { owner: "string", score: "u16", answered: "bool" }, { key: "owner" });
const Pick = entity("pick", { round: "u8", choice: "u8" });
const ROUNDS = 3;
const ROUND_MS = 15_000;
type Quiz = Room<typeof Match, typeof Pick>;
const quizCalls = defineCalls({ host: call(), join: call(), start: call(), answer: call({ choice: "u8" }), next: call() });
type QuizBot = Bot<typeof Match, typeof Pick, typeof quizCalls>;

function openRound(room: Quiz, round: number): void {
  room.state.phase = "asking";
  room.state.round = round;
  room.state.endsAt = room.now() + ROUND_MS;
  for (const p of room.entities.all(Phone)) p.answered = false;
  room.setAlarm(room.state.endsAt);
}

function reveal(room: Quiz): void {
  room.state.phase = "reveal";
  room.clearAlarm();
  for (const p of room.entities.all(Phone)) {
    const pick = room.private(p.owner);
    if (p.answered && pick?.round === room.state.round && pick.choice === room.state.round % 4) p.score += 1;
  }
}

function playedRounds(room: Quiz): number {
  return room.state.phase === "lobby" ? 0 : room.state.round + (room.state.phase === "asking" ? 0 : 1);
}

/**
 * Party Quiz's shape: no ticks, calls only, a round's deadline in the alarm, the pick in private
 * state, and a sleep while the screen shows the answer.
 */
const quiz = defineRoom({
  schema: defineSchema({
    state: Match,
    private: Pick,
    entities: [Phone],
    calls: quizCalls,
  }),
  sleep: { after: 10_000 },
  onCreate({ room }) {
    room.state.phase = "lobby";
  },
  onAlarm(_alarm, { room }) {
    if (room.state.phase === "asking" && room.now() >= room.state.endsAt) reveal(room);
  },
  calls: {
    host(_args, { room, connection }) {
      room.state.host = connection.player;
    },
    join(_args, { room, connection }) {
      if (!room.entities.get(Phone, connection.player)) room.entities.create(Phone, { owner: connection.player });
    },
    start(_args, { room, connection }) {
      if (room.state.host !== connection.player) throw new CallRejected("only the screen runs the game");
      if (room.state.phase === "lobby") openRound(room, 0);
    },
    answer({ choice }, { room, connection }) {
      const p = room.entities.get(Phone, connection.player);
      if (room.state.phase !== "asking" || !p || p.answered) return;
      p.answered = true;
      const pick = room.private(connection);
      pick.round = room.state.round;
      pick.choice = choice;
      if ([...room.entities.all(Phone)].every((q) => q.answered || !room.presence.get(q.owner)?.connected)) reveal(room);
    },
    next(_args, { room, connection }) {
      if (room.state.host !== connection.player) throw new CallRejected("only the screen runs the game");
      if (room.state.phase === "asking") reveal(room);
      else if (room.state.phase === "reveal") {
        if (room.state.round + 1 < ROUNDS) openRound(room, room.state.round + 1);
        else room.state.phase = "over";
      }
    },
  },
});

/** Makes a call until `done` holds, since a drop can lose the call or its reply. */
async function until(bot: Bot<any, any, any>, make: () => Promise<unknown>, done: () => boolean): Promise<void> {
  for (let i = 0; i < 20 && !done(); i++) {
    await make().catch(() => {});
    await bot.until(done, 40);
  }
  if (!done()) throw new Error(`${bot.player}'s call never took`);
}

/**
 * The first bot is the screen: it hosts, starts once the phones have joined, and waits 12
 * seconds on each answer, so the room sleeps, before the next round. The last phone never
 * answers, so each round ends on the alarm.
 */
function quizzer(players: number, seen: QuizBot[]): Behaviour<typeof Match, typeof Pick, typeof quizCalls> {
  return {
    name: "quizzer",
    async start(bot) {
      seen.push(bot);
      bot.data.wakes = 0;
      bot.client.addEventListener("wake", () => bot.data.wakes++);
      // A reconnect replaces the client's state object, so it is read afresh each time.
      const state = () => bot.client.state!;
      if (bot.index === 0) {
        await until(bot, () => bot.calls.host(), () => state().host === bot.player);
        await bot.until(() => [...bot.client.entities.all(Phone)].length >= players - 1, 200);
        await until(bot, () => bot.calls.start(), () => state().phase !== "lobby");
        while (state().phase !== "over") {
          const round = state().round;
          await bot.until(() => state().phase === "reveal", 20 * 20);
          await bot.wait(12 * 20);
          await until(bot, () => bot.calls.next(), () => state().phase !== "reveal" || state().round !== round);
        }
        bot.data.over = true;
        return;
      }
      await until(bot, () => bot.calls.join(), () => bot.client.entities.get(Phone, bot.player) !== undefined);
      if (bot.index === players - 1) return;
      let answered = -1;
      for (;;) {
        await bot.until(() => state().phase === "over" || (state().phase === "asking" && state().round !== answered), 60 * 20);
        if (state().phase !== "asking") return;
        answered = state().round;
        await bot.wait(Math.floor(bot.random() * 60));
        await bot.calls.answer({ choice: Math.floor(bot.random() * 4) }).catch(() => {});
      }
    },
  };
}

const Notice = entity("notice", { lines: "json" });
const notices = defineRoom({
  schema: defineSchema({ entities: [Notice] }),
  onCreate({ room }) {
    room.entities.create(Notice, { lines: ["welcome"] });
  },
});

const Tally = entity("tally", { n: "u16" });
const pokes = defineCalls({ poke: call() });

describe("simulate a room without ticks", () => {
  it("passes a quiz that runs on calls and an alarm, and sleeps between rounds", async () => {
    const seen: QuizBot[] = [];
    const { result, lines } = await traced(
      defineSimulation(quiz, {
        players: 6,
        ticks: 2000,
        drops: 2,
        behaviour: quizzer(6, seen),
        invariants: {
          "a score never exceeds the rounds played": ({ room }) => {
            const played = playedRounds(room as unknown as Quiz);
            const over = [...room.entities.all(Phone)].find((p) => p.score > played);
            return !over || `${over.owner} scored ${over.score} in ${played} rounds`;
          },
        },
      }),
    );
    expect(result.invariants.filter((i) => i.status === "fail")).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.tickRate).toBe(0);
    const byName = Object.fromEntries(result.invariants.map((i) => [i.name, i]));
    expect(byName.prediction).toMatchObject({ status: "skip", detail: "the room has no ticks, so nothing predicts" });
    expect(byName.reconnects!.checks).toBeGreaterThanOrEqual(1);
    expect(byName.convergence!.checks).toBeGreaterThanOrEqual(1);
    expect(byName["a score never exceeds the rounds played"]!.checks).toBeGreaterThan(500);
    expect(seen.some((b) => b.data.wakes > 0)).toBe(true);
    expect(seen[0]!.data.over).toBe(true);
    expect(lines[0]).toMatchObject({ type: "start", tickRate: 0, ticks: 2000 });
  }, 60_000);

  it("is deterministic for a seed", async () => {
    const sim = (seed: number) => defineSimulation(quiz, { players: 5, ticks: 600, seed, drops: 1, network: { rttMs: 60, jitterMs: 30, loss: 0.1 }, behaviour: quizzer(5, []) });
    const strip = (lines: Record<string, unknown>[]) => lines.map(({ wall: _, ...l }) => l);
    const a = await traced(sim(7));
    const b = await traced(sim(7));
    const c = await traced(sim(8));
    expect(strip(a.lines)).toEqual(strip(b.lines));
    expect(strip(a.lines)).not.toEqual(strip(c.lines));
  }, 60_000);

  it("runs the built-in behaviours at their rates on the 20 Hz clock", async () => {
    expect(UNTICKED_RATE).toBe(UNTICKED_REPLAY_RATE);
    let heard = 0;
    const ear = defineRoom({
      schema,
      onMessage() {
        heard++;
      },
    });
    await traced(defineSimulation(ear, { players: 4, ticks: 600, behaviour: chat({ every: 5 }) }));
    // 30 seconds of a message every 5 seconds from each of 4 bots.
    expect(heard).toBeGreaterThan(10);
    expect(heard).toBeLessThan(50);
  }, 30_000);

  it.each(KINDS)("fails the visibility invariant when a client sees what its interest excludes, in a room $kind", async ({ tickRate }) => {
    teams.clear();
    const swapper = defineRoom({
      schema,
      interest: byTeam,
      onJoin(conn, { room }) {
        teams.set(conn.player, room.connections.size % 2 === 0 ? "red" : "blue");
        room.entities.create(Runner, { owner: conn.player });
      },
      onMessage(message, { room, connection: conn }) {
        if (message !== "swap") return;
        teams.set(conn.player, teams.get(conn.player) === "red" ? "blue" : "red");
        room.state.steps += 1;
      },
    });
    const swap: Behaviour = {
      name: "swap",
      tick(bot) {
        bot.data.n = (bot.data.n ?? 0) + 1;
        if (bot.index === 0 && bot.data.n % 40 === 0) bot.send("swap");
      },
    };
    const { result } = await traced(defineSimulation(at(swapper, tickRate), { players: 4, ticks: 100, behaviour: swap }));
    const visibility = result.invariants.find((i) => i.name === "visibility")!;
    expect(visibility.status).toBe("fail");
    expect(visibility.first!.message).toMatch(/^bot-\d sees runner \d+, which its interest excludes at tick \d+$/);
    expect(visibility.first!.tick).toBeGreaterThan(0);
  }, 30_000);

  it.each(KINDS)("fails the bandwidth invariant once for each bot, in a room $kind", async ({ tickRate }) => {
    const { result } = await traced(defineSimulation(at(parlour, tickRate), { players: 3, ticks: 100, behaviour: draw, maxTickBytes: 500 }));
    const bandwidth = result.invariants.find((i) => i.name === "bandwidth")!;
    expect(bandwidth).toMatchObject({ status: "fail", failures: 3 });
    expect(bandwidth.first!.message).toMatch(/^the room sent bot-\d \d+ bytes at tick [1-9]\d*, over the 500 a tick allowed$/);
  }, 30_000);

  it.each(KINDS)("fails the reconnects invariant when a reconnected view differs from what the room sent, in a room $kind", async ({ tickRate }) => {
    const { result } = await traced(
      defineSimulation(at(notices, tickRate), {
        players: 2,
        ticks: 60,
        behaviour: idle(),
        async run(sim) {
          await sim.wait(10);
          const bot = sim.bots[0]!;
          bot.client.addEventListener("open", (e) => e.reconnected && ([...bot.client.entities.all(Notice)][0]!.lines as string[]).push("forged"));
          bot.drop();
        },
      }),
    );
    const reconnects = result.invariants.find((i) => i.name === "reconnects")!;
    expect(reconnects).toMatchObject({ status: "fail", failures: 1 });
    expect(reconnects.first!.message).toMatch(/^bot-1's view of tick \d+, after reconnecting at tick \d+, isn't the room's: 1 entities differ from the room's or are missing$/);
  }, 30_000);

  it.each(KINDS)("fails the cheats invariant when the room applies a cheat, in a room $kind", async ({ tickRate }) => {
    const Peg = entity("peg", { x: "u8", y: "u8" }, { writable: ["x", "y"] });
    const pegs = defineRoom({
      schema: defineSchema({ entities: [Peg] }),
      onJoin(conn, { room }) {
        room.entities.create(Peg, { x: 50, y: 50 }, { owner: conn.player });
      },
    });
    const { result } = await traced(defineSimulation(at(pegs, tickRate), { players: 2, ticks: 200, cheaters: 2, behaviour: idle() }));
    const cheats = result.invariants.find((i) => i.name === "cheats")!;
    expect(cheats.status).toBe("fail");
    expect(cheats.first!.message).toMatch(/^bot-[12] cheated, writing peg \d+\.[xy] = (0|255) at tick \d+, and the room applied it: peg has no write handler/);
  }, 30_000);

  it.each(KINDS)("fails the cheats invariant for a cheat the room applies across a sleep and a wake, in a room $kind", async ({ tickRate }) => {
    const Peg = entity("peg", { x: "u8", y: "u8" }, { writable: ["x", "y"] });
    const pegs = defineRoom({
      schema: defineSchema({ entities: [Peg] }),
      sleep: { after: 200 },
      onJoin(conn, { room }) {
        room.entities.create(Peg, { x: 50, y: 50 }, { owner: conn.player });
      },
    });
    const { result } = await traced(defineSimulation(at(pegs, tickRate), { players: 2, ticks: 400, cheaters: 2, behaviour: idle() }));
    expect(result.invariants.find((i) => i.name === "cheats")).toMatchObject({ status: "fail" });

    // One cheat, sent while the room sleeps, which the woken room applies.
    const sleeper: Behaviour = {
      name: "sleeper",
      tick(bot) {
        const [peg] = bot.client.entities.mine(Peg);
        if (bot.data.done || !bot.client.asleep || !peg) return;
        bot.data.done = true;
        bot.cheat(peg, { x: 255 });
      },
    };
    const { result: one } = await traced(defineSimulation(at(defineRoom({ ...pegs, sleep: { after: 3000 } }), tickRate), { players: 1, ticks: 200, behaviour: sleeper }));
    expect(one.invariants.find((i) => i.name === "cheats")).toMatchObject({ status: "fail", checks: 1 });
  }, 30_000);

  it.each(KINDS)("fails the owned-writes invariant for a write lost across a sleep and a wake, in a room $kind", async ({ tickRate }) => {
    const pointers = defineRoom({
      schema: defineSchema({ entities: [Cursor] }),
      sleep: { after: 1000 },
      onJoin(conn, { room }) {
        room.entities.create(Cursor, {}, { owner: conn.player });
      },
    });
    const lossy: Behaviour = {
      name: "lossy",
      tick(bot) {
        const [c] = bot.client.entities.mine(Cursor);
        if (bot.data.done || !bot.client.asleep || !c) return;
        bot.data.done = true;
        bot.write(c, { x: 7 });
        c.x = 8;
      },
    };
    const { result } = await traced(defineSimulation(at(pointers, tickRate), { players: 1, ticks: 100, behaviour: lossy }));
    const writes = result.invariants.find((i) => i.name === "owned-writes")!;
    expect(writes).toMatchObject({ status: "fail", failures: 1 });
  }, 30_000);

  it.each(KINDS)("fails the owned-writes invariant when a write is lost, in a room $kind", async ({ tickRate }) => {
    const pointers = defineRoom({
      schema: defineSchema({ entities: [Cursor] }),
      onJoin(conn, { room }) {
        room.entities.create(Cursor, {}, { owner: conn.player });
      },
    });
    const lossy: Behaviour = {
      name: "lossy",
      tick(bot) {
        bot.data.n = (bot.data.n ?? 0) + 1;
        if (bot.data.n !== 20) return;
        const c = [...bot.client.entities.mine(Cursor)][0]!;
        bot.write(c, { x: 7 });
        // Written over before the client sends it, as a write lost on the way would be.
        c.x = 8;
      },
    };
    const { result } = await traced(defineSimulation(at(pointers, tickRate), { players: 1, ticks: 100, behaviour: lossy }));
    const writes = result.invariants.find((i) => i.name === "owned-writes")!;
    expect(writes).toMatchObject({ status: "fail", failures: 1 });
    expect(writes.first!.message).toMatch(/^bot-1 wrote cursor \d+\.x = 7 at tick \d+; by tick \d+ the room never had it and sent no correction$/);
  }, 30_000);

  it("reports a room error at the run's tick", async () => {
    const fussy = defineRoom({
      schema,
      onMessage(message) {
        if ((message as { type?: string }).type === "chat") throw new Error("chat isn't supported");
      },
    });
    const { result, lines } = await traced(defineSimulation(fussy, { players: 1, ticks: 200, behaviour: chat({ every: 2 }) }));
    const errors = result.invariants.find((i) => i.name === "room-errors")!;
    expect(errors.status).toBe("fail");
    expect(errors.first!.tick).toBeGreaterThan(0);
    expect(errors.first!.tick).toBe(lines.find((l) => l.type === "error")!.tick);
  }, 30_000);

  it("checks every bot's view at the end of a run that was quiet for longer than its history", async () => {
    const { result } = await traced(defineSimulation(notices, { players: 3, ticks: 200, behaviour: idle() }));
    expect(result.invariants.find((i) => i.name === "convergence")).toMatchObject({ status: "pass", checks: 3 });
  }, 30_000);

  it("checks views after a sleep and a wake against what the woken room sent", async () => {
    const napper = defineRoom({
      schema: defineSchema({ state: Tally, entities: [Notice], calls: pokes }),
      sleep: { after: 1000 },
      onCreate({ room }) {
        room.entities.create(Notice, { lines: ["welcome"] });
      },
      calls: {
        poke(_args, { room }) {
          room.state.n += 1;
        },
      },
    });
    const nap = (forge: boolean, slept: boolean[]) =>
      defineSimulation(napper, {
        players: 2,
        ticks: 200,
        behaviour: idle(),
        async run(sim) {
          await sim.wait(60);
          const [a, b] = sim.bots as Bot<any, any, typeof pokes>[];
          slept.push(a!.client.asleep);
          await a!.calls.poke();
          await sim.wait(5);
          if (forge) ([...b!.client.entities.all(Notice)][0]!.lines as string[]).push("forged");
        },
      });
    const slept: boolean[] = [];
    const { result: honest } = await traced(nap(false, slept));
    expect(slept).toEqual([true]);
    expect(honest.invariants.filter((i) => i.status === "fail")).toEqual([]);
    expect(honest.invariants.find((i) => i.name === "convergence")).toMatchObject({ status: "pass", checks: 2 });
    const { result: forged } = await traced(nap(true, []));
    const convergence = forged.invariants.find((i) => i.name === "convergence")!;
    expect(convergence).toMatchObject({ status: "fail", checks: 2, failures: 1 });
    expect(convergence.first!.players).toEqual(["bot-2"]);
  }, 30_000);

  it("checks views with interest across a crash and a sleep under jitter without false leaks", async () => {
    const Member = entity("member", { owner: "string", team: "string" });
    const team = (player: string) => (Number(player.slice(4)) % 2 ? "odd" : "even");
    const huddle = defineRoom({
      schema: defineSchema({ state: Tally, entities: [Member], calls: pokes }),
      sleep: { after: 2000 },
      interest: {
        keysOf: (e) => [(e as unknown as { team: string }).team],
        subscriptionsOf: (conn) => [team(conn.player)],
      },
      onJoin(conn, { room }) {
        if (![...room.entities.all(Member)].some((m) => m.owner === conn.player)) room.entities.create(Member, { owner: conn.player, team: team(conn.player) });
      },
      calls: {
        poke(_args, { room }) {
          room.state.n += 1;
        },
      },
    });
    const { result } = await traced(
      defineSimulation(huddle, {
        players: 6,
        ticks: 400,
        network: { rttMs: 80, jitterMs: 40 },
        behaviour: idle(),
        async run(sim) {
          await sim.wait(20);
          await sim.crash();
          await sim.wait(120);
          await (sim.bots[0] as Bot<any, any, typeof pokes>).calls.poke();
          await sim.wait(20);
          await sim.crash();
        },
      }),
    );
    expect(result.invariants.filter((i) => i.status === "fail")).toEqual([]);
    const byName = Object.fromEntries(result.invariants.map((i) => [i.name, i]));
    expect(byName.visibility!.checks).toBeGreaterThan(1000);
    expect(byName.reconnects!.checks).toBeGreaterThan(0);
  }, 30_000);

  it("checks a view against the last of several updates the room sent in one step", async () => {
    const Lamp = entity("lamp", { on: "bool" });
    const lamps = defineRoom({
      schema: defineSchema({ entities: [Lamp] }),
      interest: {
        keysOf: (e) => [(e as unknown as { on: boolean }).on ? "on" : "off"],
        subscriptionsOf: () => ["on"],
      },
      onCreate({ room }) {
        room.entities.create(Lamp, { on: true });
      },
      onMessage(message, { room }) {
        for (const l of room.entities.all(Lamp)) l.on = message === "on";
      },
    });
    const flicker: Behaviour = {
      name: "flicker",
      tick(bot) {
        bot.send("off");
        bot.send("on");
      },
    };
    let last = 0;
    let most = 0;
    const { result } = await traced(
      defineSimulation(lamps, {
        players: 1,
        ticks: 40,
        behaviour: flicker,
        invariants: {
          "updates a step": ({ bots }) => {
            const update = bots[0]?.client.update ?? last;
            most = Math.max(most, update - last);
            last = update;
          },
        },
      }),
    );
    expect(most).toBeGreaterThanOrEqual(2);
    expect(result.invariants.filter((i) => i.status === "fail")).toEqual([]);
    expect(result.invariants.find((i) => i.name === "visibility")!.checks).toBeGreaterThan(30);
  }, 30_000);

  it("checks a join into a room with interest, which is sent without a flush", async () => {
    const Painting = entity("painting", { title: "string" });
    const gallery = defineRoom({
      schema: defineSchema({ entities: [Painting] }),
      interest: { keysOf: () => ["hall"], subscriptionsOf: () => ["hall"] },
      onCreate({ room }) {
        for (const title of ["dawn", "noon", "dusk"]) room.entities.create(Painting, { title });
      },
    });
    const { result } = await traced(defineSimulation(gallery, { players: 3, ticks: 40, behaviour: idle() }));
    expect(result.invariants.filter((i) => i.status === "fail")).toEqual([]);
    const byName = Object.fromEntries(result.invariants.map((i) => [i.name, i]));
    // Every bot after every step: the run's ticks and the 22 settling ticks of the write window.
    expect(byName.visibility!.checks).toBe(3 * (40 + 22));
    expect(byName.convergence!.checks).toBe(3);
  }, 30_000);
});
