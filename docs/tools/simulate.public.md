---
title: Simulating players
description: Run the room locally with dozens of scripted players, check invariants such as visibility leaks and lost writes every tick, and read the trace.
section: Tools
order: 4
---

`irt simulate` runs the project's room on your machine with simulated
players, checks invariants after every tick, prints a summary and writes
a trace. Each player is a bot with a real `@irtio/client` connection, so
state updates, owner writes, inputs and calls go through the same
protocol as in a browser. It runs against local rooms only, never a
deployed project.

```text
$ npx irt simulate --players 20
20 players, 600 ticks (30.0 s at 20 Hz), seed 1, in 2.1 s
  pass  visibility    11980 client views checked against the room's interest
  pass  prediction    0 mispredictions, at most 0 for one bot (allowed 10)
  skip  owned-writes  no bot wrote an owned entity with bot.write
  pass  room-errors   0 errors logged by the room
  pass  limits        room state peaked at 1840 bytes (allowed 33554432), 20 entities
  skip  reconnects    no bot reconnected; set drops or call bot.drop()
  pass  convergence   20 bots held what the room sent them at the end
  skip  cheats        no bot cheated; set cheaters or call bot.cheat
  skip  bandwidth     no budget set; the most sent to one connection in a tick was 412 bytes; set maxTickBytes
  pass  script        0 errors thrown by the script and behaviours
  traffic per player: 1.42 KB/s down, 0.31 KB/s up
  wall time per tick: p50 0.41 ms, p95 0.9 ms, max 3.2 ms
trace: .irt/simulate/trace.jsonl
```

It exits with 1 when an invariant fails, so it can run in CI beside
the tests.

A room without ticks runs too, on a 20 Hz clock; see
[Rooms without ticks](#rooms-without-ticks).

## How it runs

The room runs in process on the same test host as
`@irtio/testing`: a controlled clock, the local
router and in-memory room state, with no network. Time moves one tick at
a time, so a run takes far less wall time than room time. Bots join one
after another before the first tick, then the room runs `--ticks` ticks,
then a second or so more with the bots' behaviours stopped, so the last
writes and reconnects settle.

A run is deterministic for a seed: the bots' choices, the simulated
network and `Math.random()` in room code all come from it, and `Date.now()`
follows the test clock. Running twice with one seed writes the same
trace, apart from wall times.

Without a script, every bot runs the built-in behaviours (`walk` by
default). With an `irt.sim.ts` in the project, or `--script <file>`,
the script decides.

## Rooms without ticks

A room with no `tickRate` is counted on a clock of 20 ticks a second.
Each step moves the clock 50 ms: the room sends what its code changed
as often as it changes it, its alarms, presence grace and sleep run on
time, and the invariants are checked once the step is over. Everything
counted in ticks counts ticks of that clock: `--ticks`, `ticks`,
`bot.wait()`, `bot.until()`, the trace's `tick` fields and the failures.

```text
$ npx irt simulate --seconds 30 --players 6 --drops 2
6 players, 600 steps of 50 ms (30.0 s; the room has no ticks), seed 1, in 0.3 s
```

What changes:

- `prediction` is skipped, since there are no inputs to predict.
- A behaviour's `tick()` runs every 50 ms, so the built-ins keep their
  rates.
- `maxTickBytes` and `--max-tick-bytes` budget each 50 ms.
- The trace's `start` line, and the result, give a `tickRate` of 0.
- A room's state is checked as it was when it sent each update, so a
  client is compared with the update it applied even when the room sent
  several in one step.

A room driven by calls other than a `move({ dx, dy })` ignores what
`walk` does, so a run with the built-ins passes without exercising much. Give the bots a behaviour that
plays the game:

```ts
// quiz/room.ts
import { call, defineCalls, defineRoom, defineSchema, entity } from "@irtio/room";

export const Game = entity("game", { phase: "string", host: "string" });
export const Phone = entity("phone", { owner: "string", score: "u16", answered: "bool" }, { key: "owner" });
export const calls = defineCalls({ host: call(), join: call(), start: call(), answer: call({ choice: "u8" }) });

export default defineRoom({
  schema: defineSchema({ state: Game, entities: [Phone], calls }),
  sleep: { after: 10_000 },
  onAlarm(_alarm, { room }) {
    room.state.phase = "reveal";
  },
  calls: {
    host(_args, { room, connection }) {
      room.state.host = connection.player;
    },
    join(_args, { room, connection }) {
      if (!room.entities.get(Phone, connection.player)) room.entities.create(Phone, { owner: connection.player });
    },
    start(_args, { room }) {
      room.state.phase = "asking";
      room.setAlarm(room.now() + 15_000);
    },
    answer({ choice }, { room, connection }) {
      const phone = room.entities.get(Phone, connection.player);
      if (!phone || phone.answered || room.state.phase !== "asking") return;
      phone.answered = true;
      if (choice === 2) phone.score += 1;
    },
  },
});
```

```ts
// quiz/irt.sim.ts
import { type Behaviour, defineSimulation } from "@irtio/testing/simulate";
import room, { calls, Game, Phone } from "./room.js";

// The first bot is the screen; the others are phones that answer at a random moment.
const quizzer: Behaviour<typeof Game, any, typeof calls> = {
  name: "quizzer",
  async start(bot) {
    if (bot.index === 0) {
      await bot.calls.host();
      await bot.until(() => [...bot.client.entities.all(Phone)].length >= 5);
      await bot.calls.start();
      return;
    }
    await bot.calls.join();
    await bot.until(() => bot.client.state?.phase === "asking", 400);
    await bot.wait(Math.floor(bot.random() * 100));
    await bot.calls.answer({ choice: Math.floor(bot.random() * 4) });
  },
};

export default defineSimulation(room, {
  players: 6,
  ticks: 600,
  behaviour: quizzer,
  invariants: {
    "a point at most": ({ room }) => [...room.entities.all(Phone)].every((p) => p.score <= 1),
  },
});
```

A reconnect's full update replaces the objects a client holds, so read
`bot.client.state` afresh rather than keeping it across a `wait()`. With
`drops`, a call in flight when the connection drops is rejected, so a
behaviour that must get through retries it.

## Invariants

| Name | Fails when |
|---|---|
| `visibility` | A client holds an entity its interest excludes. Each tick, the simulation calls the room's `keysOf()`, `subscriptionsOf()` and `sees()` afresh for every connection and entity, and compares with what each client holds at the tick it last applied. Skipped for rooms without interest. |
| `prediction` | A bot's predictions mispredict more than `maxMispredictions` times (default 10): the room's state differs from what the bot predicted. |
| `owned-writes` | A write made with `bot.write()` was neither applied by the room nor corrected: the room never held the value and sent no correction. Corrections are expected; silent losses aren't. |
| `room-errors` | The room logs an error, such as a throw in `onMessage()`, a call or a write handler, or stops. |
| `limits` | Room state grows past `maxRoomState` (default the 32 MB a room stops at), or a connection goes over a state sync cap: interest keys, visible entities or presence. |
| `reconnects` | After a bot reconnects, its view differs from what the room sent: its shared state, its private state, or the entities and fields its connection is sent, or it's missing entities it should see. It's checked at the first update after the one that restored it, against what the room held when it sent that update, or, when the room sends nothing more for about a second plus the bot's round trip, as it is then. Hidden kinds and other players' owner-only fields aren't compared, since the room never sends them. |
| `convergence` | At the end of the run, once the last writes have settled, a connected bot's view isn't what the room sent its connection, compared as `reconnects` compares: shared state, private state, and the fields of the entities it's sent, against what the room held when it sent the update the bot last applied. It finds state updates a client missed or misapplied without a reconnect. |
| `cheats` | The room applies a write made with `bot.cheat()`, such as the `cheat()` behaviour's, at any tick: its write handler let an illegal value through, or the kind has none. Skipped when no bot cheats. |
| `bandwidth` | The room sends one connection more than `maxTickBytes` in a tick, or in 50 ms in a room without ticks, counting every message to it but the full state updates that joining and reconnecting send. Fails once per bot. Skipped without `maxTickBytes`, and the skip line says the most it sent. |
| `script` | The script or a behaviour throws, or a bot's client does during a tick, such as a prediction whose `sample` returns an input the input kind can't hold; that ends the run. |

Each one passes, fails or is skipped when nothing exercised it; the
skip line says what would. A script adds its own invariants by name.

### Visibility leaks

The visibility check finds rooms whose interest functions read something
other than the entity and connection they're given. Here `keysOf()` reads a
team table that `onTick()` changes, but the room recomputes an entity's
keys only when the entity changes, so a player who switches teams stays
visible to the old team:

```ts nocheck
const teams = new Map<string, string>();
const interest = {
  keysOf: (e) => [teams.get(e.owner)],         // reads outside the entity
  subscriptionsOf: (conn) => [teams.get(conn.player)],
};
```

`irt simulate` reports it as a visibility failure naming the player who
still sees the entity, the tick, and the entity's values on both sides.
Store the team on the entity instead, so changing it changes the keys.

### Cheating bots

A modified client can write any value of a writable field's type; only
the room's [write handlers](/docs/room/guides/ownership#checking-writes) stand between
it and the game. `--cheaters 2` has the first two bots run `cheat()`
beside their behaviours, and the `cheats` invariant fails when the room
applies one of their writes:

```text
FAIL  cheats  bot-1 cheated, writing cursor 4.y = 1000000 at tick 87, and the room applied it: its cursor write handler let it through
```

The message says whether the kind's handler let the value through or
the kind has no handler at all. A cheat the room clamps or rejects
passes, since the owner gets a correction. Writes to fields that aren't
writable, or to entities the bot doesn't own, never leave the client,
and the room drops them before any handler.

`cheat()` only knows the field's type, so it catches a missing range
check, not a broken rule. To check a rule, such as a speed limit, have a
behaviour cheat against it with `bot.cheat()`:

```ts nocheck
const speeder: Behaviour = {
  name: "speeder",
  tick(bot) {
    const [car] = bot.client.entities.mine(Car);
    if (car && bot.random() < 0.05) bot.cheat(car, { x: car.x + 50 });
  },
};
```

## Scripts

A script is a module whose default export is `defineSimulation(room,
{...})` from `@irtio/testing/simulate`. The CLI bundles it with the
room, and resolves `@irtio/testing/simulate` to its own copy, so it needs
nothing installed; add `@irtio/testing` as a devDependency for your
editor's types.

```ts
// schema.ts
import { defineCalls, defineSchema, defineStepper, entity } from "@irtio/room";

export const Runner = entity("runner", { owner: "string", x: "f32", y: "f32" });
export const Score = entity("score", { laps: "u32" });

export const schema = defineSchema({
  state: Score,
  entities: [Runner],
  calls: defineCalls<{ boost(args: { power: number }): { ok: boolean } }>(),
});

export const stepper = defineStepper<{ dx: number; dy: number }>({
  step(world, inputs, dt) {
    for (const r of world.all(Runner)) {
      const i = inputs.get(r.owner);
      if (i) r.x += i.dx * 10 * dt;
    }
  },
});
```

```ts
// room.ts
import { defineRoom } from "@irtio/room";
import { Runner, schema, stepper } from "./schema.js";

export default defineRoom({
  tickRate: 20,
  schema,
  stepper,
  onJoin(conn, { room }) {
    if (![...room.entities.all(Runner)].some((r) => r.owner === conn.player)) room.entities.create(Runner, { owner: conn.player });
  },
  calls: {
    boost: ({ power }) => ({ ok: power <= 3 }),
  },
});
```

```ts
// irt.sim.ts
import { type Behaviour, chat, defineSimulation, walk } from "@irtio/testing/simulate";
import room from "./room.js";
import { Runner, schema } from "./schema.js";

// Typed with the schema's calls, so `bot.calls` has `boost`.
const booster: Behaviour<any, any, typeof schema.calls> = {
  name: "booster",
  async start(bot) {
    await bot.wait(20 + Math.floor(bot.random() * 40));
    await bot.calls.boost({ power: 2 });
  },
};

export default defineSimulation(room, {
  players: 16,
  ticks: 1200,
  seed: 42,
  network: { rttMs: 120, jitterMs: 20, loss: 0.02 },
  drops: 4,
  behaviour: [walk(), chat({ every: 10 }), booster],
  async run(sim) {
    await sim.wait(200);
    const late = await sim.spawn({ player: "late", network: { rttMs: 300 } });
    sim.log("late joined", { tick: sim.tick });
    await sim.crash();
    await late.until(() => late.client.readyState === "open");
  },
  invariants: {
    "one runner per player": ({ room }) => {
      const owners = [...room.entities.all(Runner)].map((r) => r.owner);
      return new Set(owners).size === owners.length || `runners: ${owners.join(", ")}`;
    },
  },
});
```

`defineSimulation(room, spec)` takes:

| Field | Default | Meaning |
|---|---|---|
| `players` | 8 | Bots that join before the first tick |
| `ticks` | 30 seconds of ticks | Ticks to run after they've joined |
| `seed` | 1 | Seeds every random choice in the run |
| `network` | none | `{ rttMs, jitterMs?, loss?, upShare? }` for every bot, as [`simulateNetwork()`](/docs/tools/dev-tools#simulated-network-conditions) takes |
| `behaviour` | `walk()` | One behaviour or a list, for every bot |
| `drops` | 0 | Connections dropped at seeded random ticks, to exercise reconnects |
| `maxMispredictions` | 10 | Mispredictions each bot's predictions may have |
| `maxRoomState` | 32 MB | Room state bytes the `limits` invariant allows |
| `cheaters` | 0 | How many of the first bots to join also run `cheat()` |
| `maxTickBytes` | none | Bytes a tick the `bandwidth` invariant allows to one connection |
| `run(sim)` | none | The scenario, run beside the behaviours |
| `invariants` | none | Functions of `{ tick, room, bots }` run after every tick: return `false` or a message to fail |

Flags given to `irt simulate` override the script's fields.

### Behaviours

A behaviour is `{ name, start?(bot), tick?(bot) }`: `start()` runs once
when the bot has joined and may await, and `tick()` runs each tick while
it's connected, or every 50 ms in a room without ticks. The built-ins:

- `walk({ turnEvery? })` moves in a random direction `{ dx, dy }`, each
  -1, 0 or 1, turning about every second. With a stepper, it's the input
  the bot predicts with; on an owned entity with writable `x` and `y`,
  the bot writes them; otherwise it calls `move({ dx, dy })` when the
  schema declares a `move` call, as the `irt init` room does, and sends
  `{ dx, dy }` as a message when it doesn't. A stepper whose input has another shape needs
  its own behaviour that calls `bot.predict()`: with an input kind that has
  fields other than `dx` and `dy` of a signed type, `walk()` fails the
  `script` invariant for each bot as it starts, naming the fields.
- `chat({ every?, message? })` sends `{ type: "chat", text }` about every
  5 seconds.
- `idle()` does nothing.
- `cheat()`, about once a second, writes one writable number field of
  an entity the bot owns to a value of the field's type that no room
  should accept, as a modified client would: an integer's far range
  end, or a float a million away from its value. It writes through
  `bot.cheat()`, so the `cheats` invariant fails if the room applies it.
  Fields of other types, and private state, aren't cheated. `cheaters`
  and `--cheaters` give it to the first bots; it isn't one of
  `--behaviour`'s names.

### Bots

| Member | Meaning |
|---|---|
| `player`, `index` | The player ID (`bot-1`, ... unless `spawn` names one) and join order |
| `client` | The bot's `RoomClient`: `state`, `private`, `entities`, `tick`, `readyState` |
| `random()` | The bot's own seeded stream |
| `send(message)`, `calls` | As on `RoomClient`; `calls.name(args)` is typed by the schema's calls |
| `write(entity, values)` | Sets writable fields of an owned entity and checks they aren't lost |
| `cheat(entity, values)` | Sets writable fields of an owned entity to values the room should refuse, and fails `cheats` if it applies them |
| `predict(stepper, { sample, find? })` | Predicts with the stepper; `find` defaults to `own()` |
| `own()` | The first entity the bot owns, or else the first whose `owner` field is its player ID |
| `view(kind)`, `messages`, `data` | What it sees, what it received with the client's tick then (0 in a room without ticks), and room for a behaviour's state |
| `wait(ticks)`, `until(test, maxTicks?)` | Wait on the room's ticks, or the 20 Hz clock's in a room without ticks |
| `drop()`, `close()` | Drop the connection, which reconnects, or close the client for good |

The scenario's `sim` has `room` (the running room, as room code sees
it), `bots`, `tick`, `random()`, `spawn(opts?)`, `wait()`, `until()`,
`crash()` and `log(message, data?)`.

## Trace

The trace is JSON lines, one event each, written to
`.irt/simulate/trace.jsonl` or `--trace <file>`. A coding agent can read
the last line for the verdict and the first failure, then the lines
around that tick.

| `type` | Fields |
|---|---|
| `start` | `seed`, `tickRate` (0 for a room without ticks), `ticks`, `players`, `behaviours`, `network`, `interest`, `stepper`, `invariants` |
| `join`, `leave`, `drop`, `reconnected` | `tick`, `player`. Each `tick` is the run's when it happened, `reconnected`'s included, rather than the tick of the update that restored the bot |
| `crash`, `stopped`, `note` | `tick`, and the reason or note |
| `second` | Once a second of room time: `tick`, `players`, `entities`, `bytesDown`, `bytesUp` |
| `error` | `tick` and the room's log line |
| `mispredict` | A bot's prediction found the room's state different: `tick` of the room's state, `player`, `entity`, `fields` that differed, and `delta`, the prediction less the room's value, for numeric ones. The first 20 of each bot |
| `mispredicts` | At the end, for a bot with more than 20: `player`, `traced` and `total` |
| `failure` | `invariant`, `tick`, `players`, `message`, and `entities`: each with `id`, `kind`, `owner`, and its values in the `room` and on the `client`; `stack` for a throw from outside the room |
| `end` | `passed`, every invariant's `status`, `checks`, `failures`, `detail` and `first` failure, `firstFailure`, `traffic` and `wall` |

At most 20 `failure` lines are written per invariant; the `end` line
counts them all.

```json
{"type":"failure","invariant":"visibility","tick":81,"players":["bot-1"],"message":"bot-1 sees runner 3, which its interest excludes at tick 81","entities":[{"id":3,"kind":"runner","owner":"bot-2","room":{"owner":"bot-2","x":0,"y":0},"client":{"owner":"bot-2","x":0,"y":0}}]}
```

From code, `simulate(sim, { trace })` from `@irtio/testing/simulate` runs the same
simulation and resolves to the result the summary is printed from.
