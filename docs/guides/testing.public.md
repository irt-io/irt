---
title: Testing rooms
description: Patterns for testing rooms with @irtio/testing, from ticks and clocks to hibernation, crashes, reconnects, ownership, calls, hidden information and migrations, and running them in CI.
section: Guides
order: 6
---

`@irtio/testing` runs a room in process, with the real `@irtio/client` as
its clients and a clock that moves only when the test moves it. Tests
need no network, no `irt dev` and no account, so they run the same on a
laptop and in CI. This guide shows how to test what rooms usually get
wrong; every call is in [`@irtio/testing`](/docs/tools/testing).

```sh
npm test                # vitest run, the scaffold's test script
npm test -- src/room    # arguments go to vitest
```

## Shape of a test

```ts
// counter.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

export const Count = entity("count", { n: "u32" });
export const Mine = entity("mine", { clicks: "u32" });

export default defineRoom({
  schema: defineSchema({ state: Count, private: Mine }),
  onMessage(message, { room, connection: conn }) {
    if (message !== "click") return;
    room.state.n += 1;
    room.private(conn).clicks += 1;
  },
});
```

```ts
// counter.test.ts
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import room from "./counter.js";

test("every player sees the total and only their own clicks", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });

  alice.send("click");
  alice.send("click");
  bob.send("click");
  await t.settle();

  expect(bob.client.state.n).toBe(3);
  expect(alice.private.clicks).toBe(2);
  expect(bob.private.clicks).toBe(1);
  expect(t.live.state.n).toBe(3);
});
```

The test relies on these parts of `@irtio/testing`:

- `testRoom(def)` is one room, `"room"`, in project `"test"`.
  `createTestHost(def)` holds several rooms of one build in one room host.
- The host doesn't read `irt.config.ts`. Pass its default export,
  `testRoom(room, { config })`, for the project's settings, such as data
  collections, and add `type: "match"` for the room type `def` is in
  `rooms`, for its `maxPlayers`, `size` and `retention`.
- `connect({ player })` signs a token for that player ID; without
  `player` the client is a guest. `meta` sets the token's `meta` claim.
- A room without a `tickRate`, like this one, sends what its code
  changed as soon as that code yields; a room with one sends it at the
  end of each tick. Either way, `await t.settle()` before asserting on
  what a client sees. It moves the clock until nothing is pending; see
  [Calls](#calls).
- `t.live` is the running room: read it, or write its entities to set up a
  case, from the test.

## Time

| Call | Moves the clock | Use it to |
|---|---|---|
| `t.host.tick(n)` | `n / tickRate` seconds; every running room runs exactly `n` ticks | Step the simulation of a room with a `tickRate` |
| `t.host.advance(ms)` | `ms`, running every timer that falls due | Cross timeouts: idle hibernation after 30 seconds, alarms, presence grace, call timeouts, reconnect backoff |
| `t.settle()` | a tick at a time, or 50 ms at a time in a room without ticks, until nothing is pending | Wait for calls, owner writes and the state that follows |
| `t.host.clock.jump(ms)` | `ms`, running nothing until the next `tick()` or `advance()` | Simulate a blocked event loop |

`t.host.tick()` throws for a room without a `tickRate`, since it has no
ticks to run; move its clock with `advance(ms)` or `settle()`.

Room code's own `setTimeout` and `Date.now()` use real time, which the
test doesn't move. In a room with a `tickRate`, time things in ticks
instead: store `endsAt = room.tick + seconds * tickRate` in room state
and compare in `onTick()`. In a room without one, set an alarm with
`room.setAlarm(at)`, which `advance()` runs at its time. For wall-clock time, use `room.now()`, which reads the test
clock: each host's clock starts at the real time when it's created, or
at `createTestHost(room, { startAt })` / `testRoom(room, { startAt })`,
milliseconds since the epoch, for a test that needs a known date. Two
hosts made a while apart have clocks that far apart, so room state moved
from one to the other wakes with that `elapsed`; give the second a
`startAt` past the first's `clock.wall()` to set the gap.

```ts
// catch-up.test.ts
import { defineRoom } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";

test("a room that stalls runs at most 4 ticks to catch up", async () => {
  const t = testRoom(defineRoom({ tickRate: 20 }));
  await t.wake();
  const before = t.live.tick;
  t.host.clock.jump(1000);
  await t.host.advance(0);
  expect(t.live.tick - before).toBe(4);
});
```

## Hibernation and crashes

The three ways a room loses its process behave differently, and a room
should be tested through each:

| Call | Runs `onLeave()` | Clients | Room starts again with |
|---|---|---|---|
| `t.hibernate()` | yes, for every connection | closed with 4011; they don't reconnect | `onWake()`, when the next client connects or on `t.wake()` |
| `t.host.crash()` | no | reconnect by themselves | `onWake()`, then `onJoin()` for each client that reconnects |
| `client.drop()` | yes, for that connection, with `left` false | that client reconnects with backoff, or with `{ reconnect: false }` never does, as after a closed tab | nothing; the room keeps running |

```ts
// avatars.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

export const Avatar = entity("avatar", { owner: "string", x: "f32" });
export const Wins = entity("wins", { wins: "u16" });

export default defineRoom({
  schema: defineSchema({ private: Wins, entities: [Avatar] }),
  onJoin(conn, { room }) {
    const existing = [...room.entities.all(Avatar)].find((a) => a.owner === conn.player);
    conn.data.avatar = existing ?? room.entities.create(Avatar, { owner: conn.player });
  },
  onMessage(message, { room, connection: conn }) {
    if (message === "win") room.private(conn).wins += 1;
  },
  onPlayerLeave(player, { room }) {
    for (const e of room.entities.all(Avatar)) if (e.owner === player) room.entities.delete(e);
  },
});
```

```ts
// avatars.test.ts
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import room, { Avatar } from "./avatars.js";

test("a crash keeps one avatar per player", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  await t.host.crash();
  await alice.reconnected();
  expect(alice.view(Avatar)).toHaveLength(1);
  expect(alice.events).toContain("open");
  expect(alice.reconnects).toBe(1);
});

test("wins outlast hibernation and the avatar doesn't", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  alice.send("win");
  await t.settle();
  await t.hibernate();
  expect(alice.closedWith).toBe(4011);
  expect(t.stored().entities).toEqual([]);

  const back = await t.connect({ player: "alice" });
  expect(back.private.wins).toBe(1);
  expect(back.view(Avatar)).toHaveLength(1);
});

test("a dropped connection keeps the avatar, and closing removes it", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });
  alice.drop();
  await alice.reconnected();
  await t.settle();
  expect(bob.view(Avatar).map((a) => a.owner).sort()).toEqual(["alice", "bob"]);
  await alice.close();
  // A player whose client closes has no presence grace: onPlayerLeave runs at once.
  await t.settle();
  expect(bob.view(Avatar).map((a) => a.owner)).toEqual(["bob"]);
});

test("a closed tab keeps the avatar for the presence grace", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });
  alice.drop({ reconnect: false });
  await t.host.advance(9_000);
  expect(bob.view(Avatar)).toHaveLength(2);
  await t.host.advance(2_000);
  expect(bob.view(Avatar).map((a) => a.owner)).toEqual(["bob"]);
});
```

- `t.stored()` is the room state a wake would start from, as `RoomState`.
  Assert on it to check what's saved without waking the room.
- `client.events` records the client's events in order, as `"waking"`,
  `"reconnecting 1006"`, `"open"` for each reconnect and `"close 4011"`;
  `reconnects` counts the reconnects and `closedWith` is the final close
  code.
- `reconnected()` waits for the reconnect after the client's last drop or
  crash, and resolves at once if it already happened. After a crash every
  client reconnects while the clock moves for the first, so await each in
  turn: `await bob.reconnected(); await alice.reconnected();`.
- `t.host.advance(31_000)` after the last client leaves hibernates the
  room by its idle timeout, as in production.

## Calls

`client.call()` is the real client's. The room runs a call's handler as
it arrives. A call that changed room state replies only once the change
is saved: right after the handler in a room without ticks, or after the
next tick in a room with a `tickRate`. A call that changed nothing, or
that failed, answers at once. In a room with a `tickRate`, a call
awaited on its own can wait for good, since the test clock doesn't move
by itself.

Pass the call to `t.settle()`, which moves the clock until nothing is
pending and resolves or rejects as the call does. In a room with a
`tickRate` it moves a tick at a time; in a room without ticks, 50 ms at
a time. "Nothing pending" covers every test client of the host: each
call in flight has its reply or error, owner writes have been sent and
applied, and every client holds the state that followed. It takes at
least one step, and one more after the last thing it waited on, so use
`t.host.tick(n)` where the number of ticks matters and
`t.host.advance(ms)` where the time does. `t.settle()` with no argument
waits for the same without a call, as after a message or after setting
an owned entity's fields. It throws after 100 steps, listing what is
still pending, such as a call whose handler never returns.

Calls that race, such as two players' edits to one cell, can be started
together and settled one at a time. A call that fails while the clock
moves for another isn't reported as an unhandled rejection; it rejects
when the test awaits it or passes it to `t.expectRejected()`. So a call
the test never awaits fails silently: await each one.

```ts
// shop.test.ts
import { defineCalls, defineRoom, defineSchema, entity } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";

const Purse = entity("purse", { coins: "u32" });
const room = defineRoom({
  schema: defineSchema({ private: Purse, calls: defineCalls<{ buy(args: { price: number }): { left: number } }>() }),
  onJoin(conn, { room }) {
    room.private(conn).coins = 10;
  },
  calls: {
    buy({ price }, { room, connection }) {
      const purse = room.private(connection);
      if (!Number.isInteger(price) || price < 0) throw new Error("price must be a whole number");
      if (purse.coins < price) throw new Error("not enough coins");
      purse.coins -= price;
      return { left: purse.coins };
    },
  },
});

test("a call resolves to the reply or rejects with the handler's error", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  expect(await t.settle(alice.client.calls.buy({ price: 4 }))).toEqual({ left: 6 });
  expect(alice.private.coins).toBe(6);
  await expect(t.settle(alice.client.calls.buy({ price: 40 }))).rejects.toThrow("call buy failed in the room: not enough coins");
});

test("of two calls that race, the second finds the coins spent", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  const first = alice.client.calls.buy({ price: 6 });
  const second = alice.client.calls.buy({ price: 6 });
  expect(await t.settle(first)).toEqual({ left: 4 });
  await t.expectRejected(second, "not enough coins");
});

test("a call in flight fails when the connection drops", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  const pending = alice.client.calls.buy({ price: 1 });
  alice.drop();
  await expect(pending).rejects.toThrow(/it may or may not have run/);
});
```

## Ownership and corrections

`client.mine(kind)` gives the entities a test client's player owns, with
writable fields to set. `expectCorrected()` asserts the room overrode a
write:

```ts
// cursor.test.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";

const Cursor = entity("cursor", { x: "f32" }, { writable: ["x"] });
const room = defineRoom({
  schema: defineSchema({ entities: [Cursor] }),
  onJoin(conn, { room }) {
    if ([...room.entities.ownedBy(conn.player, Cursor)].length === 0) room.entities.create(Cursor, {}, { owner: conn.player });
  },
  writes: {
    cursor: (write, { entity: cursor }) => ({ x: Math.min(Math.max(write.x ?? cursor.x, 0), 100) }),
  },
});

test("writes in bounds reach others, and the room clamps the rest", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });
  const [cursor] = alice.mine(Cursor);

  cursor!.x = 40;
  await t.settle();
  expect(bob.view(Cursor).find((c) => c.id === cursor!.id)).toMatchObject({ x: 40 });

  cursor!.x = 500;
  await t.settle();
  alice.expectCorrected(cursor!.id, "x");
  expect(cursor!.x).toBe(100);
});
```

A call or message from a test client sends its writes first and the
room applies them before its handler, so the clock needn't move between
a write and a call. `alice.client.flush()` sends writes without one.

## Several rooms

```ts
// isolation.test.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";
import { createTestHost, RoomStoppedError } from "@irtio/testing";
import { expect, test } from "vitest";

const Score = entity("score", { n: "u32" });
const room = defineRoom({
  tickRate: 20,
  schema: defineSchema({ state: Score }),
  onMessage(message, { room }) {
    if (message === "boom") room.state.n = 999;
  },
  onTick({ room }) {
    if (room.state.n === 999) throw new Error("boom");
  },
});

test("a room that throws stops alone", async () => {
  const host = createTestHost(room);
  const a = await host.room("a").connect({ player: "alice" });
  const b = await host.room("b").connect({ player: "bob" });
  a.send("boom");
  await expect(host.tick()).rejects.toThrow(RoomStoppedError);
  expect(a.closedWith).toBe(4007);
  await host.tick();
  expect(b.client.readyState).toBe("open");
});
```

`tick()` and `advance()` throw `RoomStoppedError` when a room stopped, with
its tick and the stack. A test that doesn't expect it fails there, which
is usually what you want.

A lobby or a call to `room.handoff()` moves a player to another room.
The test client's `handoffs` lists each move, and each one's `client` is a
test client in the new room, so the test carries on there:

```ts
// handoff.test.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";
import { createTestHost } from "@irtio/testing";
import { expect, test } from "vitest";

const schema = defineSchema({ state: entity("round", { started: "bool" }) });
const match = defineRoom({
  schema,
  onMessage(message, { room }) {
    if (message === "start") room.state.started = true;
  },
});

test("ready players carry on in the match", async () => {
  const host = createTestHost({ lobby: { minPlayers: 1, maxPlayers: 2, countdown: 0, to: { type: "match" } } }, {
    types: { match },
  });
  const ada = await host.room("lobby").connect({ player: "ada" });
  await ada.client.setLobbyReady(true);
  await host.room("lobby").settle();
  const next = ada.handoffs[0]!.as(schema);
  expect(host.room(next.client.id).clients).toContain(next);
  next.send("start");
  await host.room(next.client.id).settle();
  expect(next.client.state.started).toBe(true);
});
```

## Migrations

Test a migration by making room state with the old build and waking it
with the new one. Both hosts' storage is the same in-memory format, so
copy it across:

```ts
// migration.test.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";

const PlayerV1 = entity("player", { owner: "string", hp: "u8" });
const v1 = defineRoom({
  schema: defineSchema({ entities: [PlayerV1] }),
  onCreate({ room }) {
    room.entities.create(PlayerV1, { owner: "alice", hp: 7 });
  },
});

const PlayerV2 = entity("player", { owner: "string", health: "u16" });
const v2 = defineRoom({
  schema: defineSchema({ entities: [PlayerV2] }),
  version: 2,
  migrations: {
    2: (data) => ({
      ...data,
      entities: data.entities.map((e) => (e.kind === "player" ? { ...e, values: { owner: e.values.owner, health: e.values.hp } } : e)),
    }),
  },
});

test("version 2 wakes rooms saved by version 1", async () => {
  const before = testRoom(v1);
  await before.wake();
  await before.hibernate();
  const { base, log } = before.host.storage.load("test", "room");

  const after = testRoom(v2);
  after.host.storage.writeBase("test", "room", base);
  for (const batch of log) after.host.storage.append("test", "room", batch);
  await after.wake();
  expect([...after.live.entities.all(PlayerV2)].map((p) => p.health)).toEqual([7]);
  expect(after.stored().version).toBe(2);
});

test("without the migration the room stops and says why", async () => {
  const before = testRoom(v1);
  await before.wake();
  await before.hibernate();
  const after = testRoom({ ...v2, migrations: {} });
  after.host.storage.writeBase("test", "room", before.host.storage.load("test", "room").base);
  await expect(after.wake()).rejects.toThrow(/no migration to version 2/);
});
```

Keep a saved copy of real room state from each released version in the
repository, as a file written from `storage.load(...).base`, and wake it
with the current build in a test, so a migration is tested against what
rooms really hold.

## Prediction and interest

- Prediction, in a room with a `tickRate`: `client.predict(stepper, { find, sample })` samples once per
  room tick as the test moves the clock. Assert on `settled`, not on
  `pending`; see the [Testing](/docs/client/guides/prediction#testing) section of Client prediction.
- Determinism: `t.checkDeterminism({ clients, find, input, ticks })`
  steps each client's prediction and the room with the same inputs and
  fails at the first tick and field that differ, naming the likely
  cause, such as `Math.random()` or a field the client can't see; see
  the [determinism check](/docs/tools/testing#determinism-check) section of `@irtio/testing`.
- Interest: `expectSees(id)` and `expectNotSees(id)` fail with what the
  client sees instead; see [`TestClient`](/docs/tools/testing#testclient).
- Wire size: `client.lastUpdate` has the last state update's parts and
  bytes, to keep a game's bandwidth in check.

## Hidden information

To check that a player never gets what's meant for someone else, such
as another player's cards or a deck's order, test what the other
player's client holds: its `view()` of each kind, its `private` state
and its `messages`, which hold what the room sent it.
Don't search the raw WebSocket frames instead: state updates of 1 KB or
more are sent compressed, so a search of the frames passes whatever is
in them.

This room deals two cards to each player from a
[hidden kind](/docs/room/guides/state-sync#hidden-entities), in order,
to keep the test short:

```ts
// hold-em.ts
import { defineRoom, defineSchema, entity, json } from "@irtio/room";

export const Hand = entity("hand", { cards: json<string[]>([]) });
export const Deck = entity("deck", { order: json<string[]>([]) }, { hidden: true });

export default defineRoom({
  schema: defineSchema({ private: Hand, entities: [Deck] }),
  onCreate({ room }) {
    room.entities.create(Deck, { order: ["As", "Kd", "Qh", "Jc", "Ts", "9d"] });
  },
  onJoin(conn, { room }) {
    const hand = room.private(conn);
    // A reconnect keeps the hand it was dealt
    if (hand.cards.length > 0) return;
    const deck = [...room.entities.all(Deck)][0]!;
    hand.cards = deck.order.slice(0, 2);
    deck.order = deck.order.slice(2);
  },
});
```

The test takes Alice's cards and what's left of the deck from the room,
then checks that nothing Bob holds contains them:

```ts
// hold-em.test.ts
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import room, { Deck } from "./hold-em.js";

test("a player gets neither another's cards nor the deck", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });
  await t.settle();

  const secrets = [...alice.private.cards, ...[...t.live.entities.all(Deck)][0]!.order];
  expect(secrets).toHaveLength(4);
  expect(bob.view(Deck)).toEqual([]);
  const held = JSON.stringify([bob.private, bob.messages]);
  for (const card of secrets) expect(held).not.toContain(card);
});
```

Add every kind the game shows Bob to `held`, and the replies of any
calls he makes. For a game with many players and interest,
[`irt simulate`](/docs/tools/simulate) checks on every tick that no
connection sees an entity or restricted field it shouldn't.

## Without a backend

The host has `createRoom()`, `joinByCode()` and `listPublic()`, with the
project's settings applied; pass settings with
`testRoom(def, { settings })`. See
[Games without a backend](/docs/guides/no-backend#testing).

## Two-client smoke test

To check the local server and WebSocket connection too, use the
[shared counter](/docs/guides/agents#a-shared-counter). Stop any
`irt dev` running in that project first. Save this as `smoke.mjs` beside
`irt.config.ts` and run `node --test smoke.mjs` with Node 24 or later.

```js
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { connect } from "@irtio/client";
import { schema } from "./web/schema.js";

test("both players see the same count", { timeout: 30_000 }, async (t) => {
  // Start the installed CLI directly so cleanup stops it on Windows too.
  const pkg = findPackageJSON("@irtio/cli", import.meta.url);
  const { bin } = JSON.parse(readFileSync(pkg, "utf8"));
  const cli = join(dirname(pkg), bin.irt);
  const server = spawn(process.execPath, [cli, "dev", "--port", "0"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const clients = [];
  t.after(() => {
    for (const client of clients) client.close();
    server.kill();
  });

  let output = "";
  server.stdout.on("data", chunk => { output += chunk; });
  const project = await t.waitFor(() => {
    const match = output.match(/project URL is (https?:\/\/[^;,\s]+)/);
    assert.ok(match, "Waiting for irt dev to print the project URL");
    return match[1];
  }, { timeout: 15_000 });

  const url = project + crypto.randomUUID();
  for (let i = 0; i < 2; i++) {
    clients.push(await connect(url, { schema, timeout: 5_000 }));
  }
  const [alice, bob] = clients;
  assert.notEqual(alice.player, bob.player);
  assert.equal(bob.state.count, 0);
  await alice.calls.increment();
  await t.waitFor(() => assert.equal(bob.state.count, 1));
  await bob.calls.increment();
  await t.waitFor(() => assert.equal(alice.state.count, 2));
});
```

Port `0` lets the OS pick a free port. The CLI prints the project URL
once the server is ready, followed by a `;`, which the pattern leaves
out. Both clients join one new room per run because
`irt dev` saves rooms in `.irt/data`. A call can finish before the other
client receives the update, so wait for that client's state to change.
Run the command twice to verify that each run starts at zero.


## In CI

Tests need Node 24 or later and nothing else:

```yaml
# .github/workflows/test.yml
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: npm ci
      - run: npm test
```

`npm test` exits non-zero when a test fails. To deploy from CI after the
tests pass, see [Deploying from CI](/docs/hosting/builds#deploying-from-ci).

## Common mistakes

- **Asserting before the room has sent.** `await t.settle()` before
  asserting on what a client sees, or `t.host.tick()` in a room with a
  `tickRate`.
- **Calling `t.host.tick()` in a room without a `tickRate`.** It throws;
  use `t.settle()` or `t.host.advance(ms)`.
- **Starting a call that fails and awaiting it later.** The rejection
  arrives as soon as the room answers, and Vitest reports it as
  unhandled if nothing awaits it yet. Await calls where you make them,
  or pass them to `t.settle()`.
- **Using `setTimeout` to wait.** Test time moves only with `tick()`,
  `advance()` and `settle()`; real waiting changes nothing.
- **Testing only the happy path.** Crash, drop and hibernate each run
  different hooks. A room that passes one can fail another.
- **Reconnecting a client after `hibernate()`.** It's closed with 4011
  and doesn't come back; connect a new one.
- **Sharing a host between tests.** Make one per test, so a stopped room
  or leftover client can't leak into the next.
