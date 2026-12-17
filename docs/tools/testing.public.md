---
title: "@irtio/testing"
description: Reference for the testing library that runs rooms in process with test clients and a controlled clock.
section: Tools
order: 3
---

`@irtio/testing` runs your room definition in process with no network: a
room host, the router and storage it talks to, and test clients that use
the real `@irtio/client` over an in-memory transport. Time moves only when
the test moves it. It works with Vitest and `node:test`; the scaffold's `npm test` runs
Vitest. It doesn't depend on Vitest, so any version works: in a project
that already uses Vite 5, install Vitest 3: Vitest 4 and 5 need Vite 6
or newer. [Testing rooms](/docs/guides/testing) shows patterns for
hibernation, crashes, calls, ownership and migrations.

```ts nocheck
import { createTestHost, testRoom, RoomStoppedError, ClockStalledError, DeterminismError, SmoothnessProbe, expectSmooth, Frames, ppm, TestClock, type TestHost, type TestRoom, type TestClient, type TestRoomOf, type TestClientOf, type LobbyRoom } from "@irtio/testing";
```

## Starting rooms

```ts nocheck
function testRoom<S, P, D, C>(def: RoomDefinition<S, P, D, C>, opts?: TestHostOptions): TestRoom<S, P, D, C>;
function createTestHost<S, P, D, C>(def: RoomDefinition<S, P, D, C>, opts?: TestHostOptions): TestHost<S, P, D, C>;
// A lobby or party type, as irt.config.ts declares it:
function testRoom(def: LobbyRoom, opts?: TestHostOptions): TestRoom;
function createTestHost(def: LobbyRoom, opts?: TestHostOptions): TestHost;

type LobbyRoom = { lobby: LobbySettings; retention?: string } | { party: PartySettings; retention?: string };

interface TestHostOptions {
  project?: string;           // defaults to "test"
  config?: {                  // irt.config.ts's default export
    settings?: ProjectSettings;
    rooms?: Record<string, string | { size?: string; maxPlayers?: number; retention?: string } | LobbyRoom>;  // as irt.config.ts declares them
  };
  type?: string;              // def's room type in config.rooms: what lobbies and handoffs name, and what connect, createRoom and quickJoin use when given no type; defaults to "default"
  settings?: ProjectSettings; // as irt.config.ts declares them, instead of config.settings; rooms.retention applies
  startAt?: number;           // the clock's wall time at the start, ms since the epoch; defaults to the real time
  types?: Record<string, RoomDefinition | { room: RoomDefinition; size?: string; maxPlayers?: number; retention?: string } | LobbyRoom>;  // the build's other room types, beside def as default, such as a lobby's target
  env?: Record<string, string>;  // room code's env, the project's secrets by name; empty by default
  seed?: number;              // seeds Math.random() in room code; unseeded by default
}
```

The host doesn't read `irt.config.ts` itself: without `config` or
`settings`, a test room runs with every setting at its default, such as
no data collections and 64 players. Pass the config to test with the
project's own:

```ts nocheck
import config from "../irt.config.js";

const t = testRoom(match, { config, type: "match" });
```

`config.settings` applies unless `settings` is given. With `type`, the
definition is a room of that type only, as in the build: a client that
asks for `default` in a build without one is closed with 4015, as
deployed. A room type's
`size`, `maxPlayers` and `retention` in `config.rooms` apply to the
host's type of the same name: the definition's from `type`, and each
of `types` by its name. A type's own `size` wins over
`settings.rooms.size`, as deployed, even when `settings` is given: to
test a room at another size, change the type's `size` in a copy of
`config` rather than passing `settings`. A `type` that `config.rooms`
doesn't name, or one given without `config`, throws.

A test that checks absolute times, such as `onWake()`'s `savedAt`,
`room.now()` or a schedule on the UTC clock, should pass `startAt`, since
the default changes from run to run.

With `seed`, `Math.random()` in room code gives the same numbers on
every run, as `irt simulate --seed` does, so a test that failed on a
room's random roll fails again when run again. Only room code's calls
take from the seed: the test's own `Math.random()` doesn't change what
the room gets.

```ts nocheck
// For typing helpers that take a test room or client of a room definition:
type TestRoomOf<typeof room> = TestRoom<S, P, D, C>;
type TestClientOf<typeof room> = TestClient<S, P, C>;
```

`settings.rooms.retention` applies: a room that stays hibernated for its
retention is deleted, and its `status` becomes `"not created"`. The test
host deletes it the moment the retention passes; deployed, the sweeper
does it up to an hour later. A room created with its ID within a day
gets `previous` in [`onCreate()`](/docs/room/room-definition/oncreate),
as deployed; `room.expire()` deletes a room this way without moving the
clock.

A lobby or party type runs on the same code IRT runs it with, so its
rules, limits and error messages are the deployed ones. It has no room
code to read, so `room.live` and the checks that read the room's
entities, such as `expectConverged()`, are for room definitions only.

`testRoom(def)` is a host with one room called `"room"` in project
`"test"`. Use `createTestHost()` for several rooms of the same build in one
room host, such as to check that one room's crash leaves the others
running.

`S` and `P` are the schema's state and private kinds, `D` the type of
`room.data`, and `C` the schema's calls. To type a helper that takes a
test room or client, use `TestRoomOf<typeof room>` and
`TestClientOf<typeof room>` rather than writing the parameters out:
`TestClient<S, P>` leaves out `C`, which then defaults to no calls, so
`client.call()` takes `never`. `ReturnType<typeof testRoom>` gives a
test room with no schema types, so don't use it either.

A test client's `client` is a
[`RoomClientOf<typeof schema>`](/docs/client/room-client#description),
so a helper written for the page's client takes it too.

```ts
// helpers.test.ts
import { CallRejected, defineCalls, defineRoom, defineSchema, entity } from "@irtio/room";
import { type TestClientOf, type TestRoomOf, testRoom } from "@irtio/testing";
import { expect, test } from "vitest";

const Table = entity("table", { seated: "u8" });
const room = defineRoom({
  schema: defineSchema({ state: Table, calls: defineCalls<{ sit(args: { seat: number }): { seat: number } }>() }),
  calls: {
    sit({ seat }, { room }) {
      if (seat > 4) throw new CallRejected("the table has 4 seats");
      room.state.seated += 1;
      return { seat };
    },
  },
});

async function sit(t: TestRoomOf<typeof room>, client: TestClientOf<typeof room>, seat: number): Promise<number> {
  return (await t.settle(client.client.calls.sit({ seat }))).seat;
}

test("two players sit", async () => {
  const t = testRoom(room);
  expect(await sit(t, await t.connect({ player: "alice" }), 1)).toBe(1);
  expect(await sit(t, await t.connect({ player: "bob" }), 2)).toBe(2);
  expect(t.live.state.seated).toBe(2);
});

test("a fifth seat is refused", async () => {
  const t = testRoom(room);
  await expect(sit(t, await t.connect({ player: "carol" }), 5)).rejects.toThrow("the table has 4 seats");
});
```

The reply to a call that changed room state waits until the change is
saved, which in a room with a `tickRate` is the next tick, so `sit`
passes the call to `settle()`, which moves the clock until the reply
arrives and resolves or rejects as the call does. A test client's call
that fails while the clock moves, before the test has awaited it, isn't
reported as an unhandled rejection: it rejects when the test awaits it,
or passes it to `settle()` or `expectRejected()`, so a test can start
calls that race and settle them one at a time. The other side of this
is that a call the test never awaits fails silently: await every call,
or check it with `expectRejected()`, so a failure fails the test.

## TestHost

```ts nocheck
class TestHost<S, P, D, C> {
  readonly clock: TestClock;
  readonly tickRate: number;                  // 0 for a room without ticks
  room(id: string): TestRoom<S, P, D, C>;     // a handle; the room starts on connect or wake()
  tick(n?: number): Promise<void>;      // runs n ticks (default 1) of the room's tick rate; throws without one
  advance(ms: number): Promise<void>;   // moves the clock, running every timer that falls due
  crash(): Promise<void>;               // crashes the room host; its rooms restart from room state
  stall(ms: number): void;              // blocks the room host for ms; then it runs up to 4 late ticks and skips the rest
  // What a game without a backend calls from its client, against this host:
  createRoom(opts?: { id?: string; type?: string; public?: boolean; joinCode?: boolean; meta?: unknown; maxPlayers?: number }): Promise<{ id: string; joinCode: string | null }>;
  joinByCode(code: string): Promise<string>;
  listPublic(): Promise<{ id: string; players: number; meta: unknown }[]>;
  quickJoin(opts?: { type?: string; meta?: Record<string, unknown>; maxPlayers?: number; address?: string }): Promise<{ id: string; joinCode: string | null }>;  // address: the client's, as connect takes it; a room that banned its network isn't picked
  // Player data, collections and leaderboards, kept in memory for the host:
  playerData(player: string): PlayerData;   // as the server API, to seed and assert; nothing cached
  collection(name: string): Collection;
  leaderboard(name: string): Leaderboard;
  query(op: { op: string; [arg: string]: unknown }, caller?: DataCaller): Promise<DataReply>;  // one raw operation, as the server API by default
  dataClient(opts?: { player?: string }): DataClient;  // @irtio/client's dataClient, as a player or a new guest, with no room
}

class TestClock {
  now(): number;                        // ms since the host was created
  wall(): number;                       // the host's startAt plus now(); room.now() reads it
  jump(ms: number): void;               // moves time without running timers, like a blocked event loop
}
```

**Ticks.** `tick(n)` moves the clock by `n / tickRate` seconds, and every
running room runs exactly `n` ticks in it, so `room.live.tick` grows by
exactly `n`. A room without a `tickRate` has no ticks, and `tick()` throws
for it: "the room has no tickRate, so it has no ticks to run". Move its
clock with `advance(ms)`, or wait for what's pending with its
`settle()`. Since the test's clock moves only when the test moves it, a
room without ticks sends every change as soon as its code yields; a
deployed room holds a change made within 16 ms of its last update for
the rest of those 16 ms. Inside `onTick()`, `room.tick` is the number of the tick
running: 1 for a new room's first tick (see
[Ticks](/docs/room/one-page#ticks)). `connect()` moves the clock too,
until the client holds its first state update, so it may run a tick of
a running room. To time something the room started, read when it
started from the room rather than counting ticks since `connect()`:

```ts
// round.test.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";

const Round = entity("round", { phase: "string", endsAt: "u32" });
const room = defineRoom({
  schema: defineSchema({ state: Round }),
  tickRate: 20,
  onTick({ room }) {
    if (room.state.phase === "" && room.connections.size >= 2) {
      room.state.phase = "playing";
      room.state.endsAt = room.tick + 60 * 20;
    } else if (room.state.phase === "playing" && room.tick >= room.state.endsAt) {
      room.state.phase = "ended";
    }
  },
});

test("a round lasts exactly 60 seconds", async () => {
  const t = testRoom(room);
  await t.connect({ player: "alice" });
  await t.connect({ player: "bob" });
  await t.host.tick();
  expect(t.live.state.phase).toBe("playing");
  await t.host.tick(t.live.state.endsAt - t.live.tick - 1);
  expect(t.live.state.phase).toBe("playing");
  await t.host.tick();
  expect(t.live.state.phase).toBe("ended");
});
```

**Local-mode API.** `createRoom()`, `joinByCode()`, `listPublic()` and `quickJoin()` behave as
the same functions in [Client API on one page](/docs/client/one-page#room-wide-requests-for-games-without-a-backend)
do against `irt dev`, with the host's `settings` applied: they reject
with an `IrtError` whose `code` is the HTTP status, such as 403 when
`players.createRooms` is off or 404 for an unknown join code, and
`joinByCode()` takes a code in any case. `quickJoin()` holds each slot it hands
out until a client connects to the room or the host's clock passes 10
seconds. Connect to a created room with `host.room(id).connect()`.
`host.room(id).connect()` creates a room that doesn't exist only when
`players.createRooms` is on, as the router does; with it off the connect
fails with 4002 until the room is created or `wake()` starts it. A
room's `maxPlayers` closes connections past it with 4003.

**Player data.** Each host keeps player data, collections and
leaderboards in memory, with the `data` settings of its `settings` and
the host's clock for entries' times and leaderboard periods. Seed and
read it with `host.playerData(player)`, `host.collection(name)` and
`host.leaderboard(name)`, which call as the server API would and cache
nothing. Room code's calls go through the same store, with the room's
5-second cache, so after a test writes a key a room read in the last 5
seconds, move the clock with `host.advance(5000)` or have the room call
`refresh()`. A test client's `client.client.playerData`, `collection`
and `leaderboard` make client calls, with the client's rights, as
`host.dataClient()` does without a room. Pass `startAt` to pin the week
a leaderboard test runs in.

```ts
// highscore.test.ts
import { defineRoom } from "@irtio/room";
import { createTestHost } from "@irtio/testing";
import { expect, test } from "vitest";

const room = defineRoom({
  async onJoin(conn, { room }) {
    const visits = await room.playerData(conn.player).increment("visits", 1);
    await room.leaderboard("visits").submit(conn.player, visits);
  },
});

test("each join counts a visit and ranks the player", async () => {
  const host = createTestHost(room, { settings: { data: { collections: { visits: { clientRead: true, leaderboard: {} } } } } });
  await host.playerData("bob").set("visits", 4);
  await host.room("lobby").connect({ player: "ada" });
  const bob = await host.room("lobby").connect({ player: "bob" });
  expect(await host.playerData("bob").get("visits")).toEqual({ value: 5, version: 2 });
  expect(await bob.client.leaderboard("visits").around()).toMatchObject({ rank: 1, entries: [{ player: "bob" }, { player: "ada" }] });
});
```

`tick()` and `advance()` throw a `RoomStoppedError` when a room stopped
meanwhile, from an error in `onCreate()`, `onWake()`, `onTick()`,
`onHibernate()`, the stepper, interest or a migration, or from room state
over its size's limit, 8 MB for a standard room:

```text
Room test/duel stopped at tick 12:
Error: score overflow
    at onTick (src/room.ts:20:11)
Other rooms in the room host keep running. If the test expects this, catch it, for example `await expect(host.tick()).rejects.toThrow(RoomStoppedError)`.
```

They throw a `ClockStalledError` when the clock's timers keep falling
due at one instant, 10,000 of them without the clock moving, so time
could never pass: a timer, the room's or a client's, keeps setting
another due at once. Its `setAt` is the stack that set the last one.

Errors in `onMessage()` and `onLeave()` don't stop the room; they're
logged to stderr and the message is dropped. An error in `fetch()` is
logged and answered with a `500`.

`crash()` drops the room host without running any hooks, as a crash
would. Its rooms restart in a new room host from the room state the
parent holds, which includes every change the room sent, and their
clients reconnect the next time the clock moves.

`stall(ms)` blocks the room host as a long garbage-collection pause or an
overloaded VM would: its timers and the messages sent to it wait, while
clients and the router keep running. When it ends, each room runs up to 4
late ticks and skips the rest, so its tick falls behind the clock, as it
does in production. Clients see their inputs and pings answered late and
the room's clock jump back.

## TestRoom

```ts nocheck
class TestRoom<S, P, D, C> {
  readonly id: string;
  readonly host: TestHost<S, P, D, C>;
  readonly clients: TestClient<S, P, C>[];
  readonly status: "starting" | "waking" | "active" | "hibernating" | "hibernated" | "stopped" | "not created";
  readonly live: Room<S, P, D>;            // the running room; read and write its entities from the test
  stored(): RoomState;                  // the room state a wake would start from, decoded
  connect(opts?: { player?: string; meta?: unknown; type?: string; schemas?: Record<string, Schema>; network?: NetworkConditions; random?: () => number; clockRate?: number; address?: string }): Promise<TestClient<S, P, C>>;  // type: one of the host's types; schemas: as connect()'s, for a page that doesn't know the room's type; network as simulateNetwork's, on the test clock, read for each message so a test can change it; random: for the network's jitter and loss and the reconnect backoff; clockRate: how fast the client's clock runs against the room's, 1 by default; ppm(n) makes one; address: the client's IP address, which its connection.network is made from, "127.0.0.1" by default, so clients share one network unless given others
  settle(): Promise<void>;              // moves the clock until the host's clients have no calls in flight or writes to send, and hold the state that followed
  settle<T>(pending: Promise<T>): Promise<T>;  // the same, waiting for pending too, such as a call, and resolving or rejecting as it does
  wake(): Promise<void>;                // starts or wakes the room with no connection
  hibernate(): Promise<void>;           // hibernates now; connected clients close with 4011
  expire(): Promise<void>;              // deletes the room for its retention now, hibernating it first
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;  // sends the room's fetch a request, as the server API's /fetch/* does
  // Assertions over every client of the room, described in Assertions:
  expectNoVisibilityLeaks(): void;
  expectConverged(): void;
  expectUnderBandwidth(bytesPerTick: number): void;
  expectRejected(call: Promise<unknown>, message?: string | RegExp): Promise<Error>;
  replays(): string[];                  // the room's replay IDs, oldest first
  clips(): string[];
  replay(id: string): Replay;           // loads a replay, as recorded so far, with @irtio/client/replay
  clip(id: string): Replay;
  checkDeterminism<I>(opts: {           // steps each client's prediction and the room with the same inputs; rejects with a DeterminismError at the first difference
    clients: TestClient<S, P, C>[];
    find(room: RoomClient<S, P, C>): ClientEntity<any> | undefined;
    input(tick: number, player: string): I | undefined;
    ticks: number;
  }): Promise<void>;
}
```

- `connect()` without `player` joins as a guest. `meta` becomes the token's
  `meta` claim, which `onJoin()` reads as `connection.meta`. It moves the
  clock until the client holds its first full state update, which a
  running room sends once `onJoin()` has run. When the room refuses the connection it rejects
  with an `IrtError` whose `code` is the close code, as `connect()` from
  `@irtio/client` does: `await expect(t.connect({ player: "c" })).rejects.toMatchObject({ code: 4003 })`.
- `live` throws if the room isn't active, saying its status.
- `settle()` waits on every test client of the host, and the clients
  their handoffs connected, not only this room's. It moves the clock a
  step at a time: a tick in a room with a `tickRate`, or 50 ms in a room
  without ticks, so alarms and other timers due in that time run. It
  takes at least one step, and ends with a step that began with nothing
  pending, so each write sent before it has been applied and its changes
  sent. On a client connected with `network`, messages on their way to
  the room are pending, and so is what the room sends any client in the
  step after the last of them arrives, until it gets there; a link's
  slowness doesn't end `settle()` early. It throws after 100 steps, listing what is still pending, such
  as a call whose handler never returns; use `tick()` or `advance()` to move
  the clock past a call's timeout instead.
- `hibernate()` waits for async `onLeave()`, `onPlayerLeave()` and
  `onHibernate()` hooks in real time, up to 10 seconds, so one that waits
  on real I/O, such as a `fetch()` to a backend
  the test runs, finishes first. The test clock doesn't move meanwhile.
  If it hasn't finished by then, `hibernate()` rejects, saying the room
  is still hibernating.
- `expire()` deletes the room as IRT does once it has stayed hibernated
  past its retention, without moving the clock: its `status` becomes
  `"not created"`, and a room created with its ID within 30 days, by the
  test clock, gets `previous` in
  [`onCreate()`](/docs/room/room-definition/oncreate). It hibernates an
  active room first, and rejects for a room that sleeps or doesn't
  exist.
- `fetch()` wakes the room first if it isn't active, as a server API
  request does. A string is the path below `/fetch` with its query, such
  as `t.fetch("/scores?top=3")`, and the room gets it as
  `https://room.invalid/scores?top=3`; a `Request`'s path and query are
  taken the same way. It resolves with the room's response, a `500` when
  `fetch()` throws, a `422` for a `CallRejected` and a `404` when the room
  has none, as the server API answers. It rejects when the room stops or
  its room host crashes before `fetch()` returns. A `fetch()` that calls
  `room.hibernate()` resolves with its response, and the room hibernates
  after it. Headers go to the room as given.
- A room with no connections hibernates by itself 30 seconds after the
  last one closes, as it does in production.
- `replay()` and `clip()` load with the room definition's schema and the
  host's clock, so `play()` moves as the test moves time. They throw,
  listing the IDs the room has, for an ID it doesn't.
- `checkDeterminism()` checks that the room's stepper predicts on each
  client what it runs in the room; see
  [Determinism check](#determinism-check).

## TestClient

```ts nocheck
class TestClient<S, P, C> {
  readonly client: ReadyRoomClient<S, P, C>;  // the real client, ready; everything in the client SDK works
  readonly private: ClientEntity<P>;   // this player's private state as the client holds it
  readonly messages: { message: unknown; unreliable: boolean; tick: number }[];  // tick is the client's, 0 in a room without ticks
  readonly events: string[];           // "waking", "reconnecting 1006", "open" after a reconnect, "close 4011", "handoff <room>", ...
  readonly handoffs: TestHandoff[];    // each handoff that moved the player: the new room and its test client, or the error
  reconnects: number;                  // reconnects that completed, each an open with reconnected true
  closedWith: number | undefined;      // the close code once the connection ended for good
  readonly inputs: { seq: number; tick: number; arrived: number }[];  // each input the room took in, once, with its last run tick when it arrived
  readonly hidden: boolean;            // whether the page is in the background or suspended
  readonly lastUpdate: { update: number; tick: number; parts: number; bytes: number; full: boolean } | undefined;
  readonly peakTickBytes: { tick: number; bytes: number } | undefined;  // the most the room sent it in one tick, but full updates
  readonly speakers: readonly string[];   // player IDs this client hears, as the room's voice rule last said
  readonly listeners: readonly string[];  // player IDs that hear this client
  view<K extends Kind>(kind: K): Record<string, unknown>[];  // entities it sees, as plain objects sorted by ID
  mine<K extends Kind>(kind: K): OwnedEntity<K>[];  // entities of the kind its player owns, to set their writable fields
  sees(id: number): boolean;
  expectSees(id: number): void;
  expectNotSees(id: number): void;
  expectMessage(expected: unknown): void;   // objects match when every key of `expected` matches
  expectCorrected(id: number, field?: string): void;  // the room corrected this client's writes to the entity
  expectWriteRejected<K>(entity: OwnedEntity<K>, values: { [N in WritableOf<K>]?: ValuesOf<K>[N] }): Promise<void>;  // described in Assertions
  send(message: unknown, opts?: { unreliable?: boolean }): void;
  predict<I, K>(stepper: Stepper<I>, opts: { find(room: RoomClient<S, P, C>): ClientEntity<K> | undefined; sample(prediction: Prediction<I, K>): I }): Prediction<I, K>;
  drop(opts?: { reconnect?: boolean }): void;  // drops the network, onLeave's left false; the client reconnects with backoff unless reconnect is false
  hitch(ms: number): void;             // blocks the client's page for ms: its timers and what its network delivers to it run late, in order
  background(hidden: boolean): void;   // hides or shows its page: while hidden its timers fire only on whole seconds
  suspend(ms: number, opts?: { drop?: boolean }): void;  // suspends its page for ms, as a phone does: nothing runs or arrives; drop closes the connection too
  reconnected(): Promise<void>;        // moves the clock until resynced since the last drop or crash; at once if it already is
  close(): Promise<void>;              // client.close(): onLeave's left is true, and presence ends at once
}
```

```ts nocheck
type TestHandoff =
  | { room: string; url: string; type: string; client: TestClient; as(schema): TestClient<S, P, C> }  // as() throws when the room's schema isn't `schema`
  | { room: string; url: string; type: string; error: IrtError; as(schema): never };            // as() throws `error`
```

- A handoff's `client` is a `TestClient` connected to the new room and
  listed in that room's `clients`, so `view()`, `send()`, `close()`
  and the rest work on it, and the host's checks count it. That test
  client's `client` is the `RoomClient` the handoff event of
  `@irtio/client` gives. A handoff the new room refuses lists no client
  there.
- `speakers` and `listeners` are the client's `room.peers`, empty until
  the room's [voice](/docs/room/guides/voice) rule first tells it.
- `lastUpdate` is `client.stats.lastUpdate`, the last whole state
  update the client applied; `client.stats` has the client's other
  traffic too, by message type (see
  [Wire statistics](/docs/client/one-page#wire-statistics)).
  In it, `update` is its update number, `tick` its tick (0 in a room
  without ticks), `parts` how many messages it was split into, each
  at most about 60 KB, `bytes` their total size as sent, and `full`
  whether it was a full update, as on joining or reconnecting, rather
  than a delta. A state update that sends the client nothing leaves it
  as it was. It's undefined until the first.
- `hitch(ms)` and `background(hidden)` check how a game copes with its
  page being busy or hidden. A hitch holds the client's timers and the
  messages a simulated `network` delivers, then runs them in order, as a
  long task on the main thread does; what the client sent before it, and
  the room's messages on their way, move on meanwhile. While hidden, the client's timers
  fire only on whole seconds of the clock, as browsers throttle a
  background tab's, and messages still arrive; shown again, waiting timers
  run when they would have.
- `suspend(ms)` checks a page a phone suspends in the background: the
  client's timers and the messages a simulated `network` delivers wait
  until it resumes, then run in order. With `drop: true` the phone closes
  the connection too, as phones do, and the client finds out when it
  resumes and reconnects. `hidden` is true while the page is in the
  background or suspended, when a game draws no frames.
- `inputs` lists each input the room took in from the client, once
  however often it was repeated: its sequence number, the tick it's for,
  and the room's last run tick when it arrived. One whose `tick` isn't
  past `arrived` came too late and the room dropped it. A page coming
  back from the background catches up by sampling at most 4 ticks at
  once, so it sends a few late inputs at most, not one for every tick it
  missed.
- `clockRate` runs the client's clock fast or slow against the room's, as
  clocks on two machines drift apart: 1.0001 gains 0.1 ms a second.
  `ppm(parts)` gives the rate for a drift in parts per million, so
  `ppm(100)` is 1.0001 and `ppm(-100)` is 0.9999. Real clocks drift by up
  to about 100 parts per million.

Use `lastUpdate` to check what a game costs on the wire, such as that a
join splits into parts and an edit sends a few bytes:

```ts
// sync-size.test.ts
import { defineRoom, defineSchema, entity, type RoomEntity } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";

const Chunk = entity("chunk", { blocks: "bytes" });
const room = defineRoom({
  schema: defineSchema({ entities: [Chunk] }),
  tickRate: 20,
  onCreate({ room }) {
    for (let i = 0; i < 8; i++) room.entities.create(Chunk, { blocks: new Uint8Array(32 * 32 * 32).fill(1) });
  },
  onMessage(_message, { room }) {
    const chunk = room.entities.get(2) as RoomEntity<typeof Chunk>;
    chunk.patch("blocks", 0, new Uint8Array([0]));
  },
});

test("a join is split into parts and an edit is a few bytes", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  // Two 32 KB chunks don't fit in one part, so each gets its own.
  expect(alice.lastUpdate).toMatchObject({ full: true, parts: 8 });

  alice.send("dig");
  await t.settle();
  expect(alice.lastUpdate).toMatchObject({ full: false, parts: 1 });
  expect(alice.lastUpdate!.bytes).toBeLessThan(32);
});
```

## Assertions

The `expect` methods throw an `Error` with a message that says what was
found, so they work the same in Vitest and `node:test`. `irt
simulate` checks the same things as its `visibility`, `convergence`,
`bandwidth` and `cheats` [invariants](/docs/tools/simulate#invariants),
with the same code.

- `expectNoVisibilityLeaks()` fails when an open client holds an entity
  its connection's interest excludes, with the room's `keysOf()`,
  `subscriptionsOf()` and `sees()` called afresh. It catches interest
  functions that read something other than the entity and connection,
  which the room doesn't know to recompute. It passes for a room
  without interest.
- `expectConverged()` fails when an open client doesn't hold what the
  room sends its connection now: the shared state, its private state,
  and the fields of each entity its interest admits, leaving out hidden
  kinds, the entities left out past the
  [16,384 a connection sees](/docs/hosting/limits#state-sync), and the
  restricted fields of entities its connection has no access to. Call
  it after `settle()`,
  so owner writes have been applied or corrected. In a room whose
  entities change every tick, such as one with projectiles or enemies
  that move on their own, a client on a simulated `network` holds the
  update of a tick the link's delay ago, never the room's present: set
  the link's `rttMs` and `jitterMs` to 0, move the clock past the
  delay the link had, then `settle()` and check.
- `expectUnderBandwidth(bytesPerTick)` fails when the room sent one of
  the room's clients more than `bytesPerTick` bytes in one tick since it
  connected, counting every message but the full state updates that
  joining and reconnecting send. In a room without ticks a tick is 50 ms
  of a 20 Hz clock, so several updates sent in 50 ms count together.
  `peakTickBytes` is the most it sent one client, and the tick.
- `expectRejected(call, message?)` settles a call and resolves with its
  error, and fails when the call resolves, or when its error's message
  doesn't contain `message` or match it.
- `expectWriteRejected(entity, values)` writes `values` to an entity or
  private state the client owns, settles, and fails when the room holds
  a value as written, saying whether the kind's write handler let it
  through or the kind has none, or when the room changed the value but
  sent no correction.

```ts
// assertions.test.ts
import { CallRejected, defineCalls, defineRoom, defineSchema, entity } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { test } from "vitest";

const Cursor = entity("cursor", { x: "f32", y: "f32" }, { writable: ["x", "y"] });
const room = defineRoom({
  tickRate: 20,
  schema: defineSchema({ entities: [Cursor], calls: defineCalls<{ seat(args: { n: number }): void }>() }),
  onJoin(conn, { room }) {
    room.entities.create(Cursor, {}, { owner: conn.player });
  },
  writes: {
    cursor: (write) => ({
      ...(write.x === undefined ? {} : { x: Math.min(Math.max(write.x, 0), 800) }),
      ...(write.y === undefined ? {} : { y: Math.min(Math.max(write.y, 0), 600) }),
    }),
  },
  calls: {
    seat({ n }) {
      if (n > 4) throw new CallRejected("the table has 4 seats");
    },
  },
});

test("the room keeps cursors on the board and clients in step", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });
  const [cursor] = alice.mine(Cursor);
  await alice.expectWriteRejected(cursor!, { x: 1e6, y: -5 });
  await t.expectRejected(bob.client.calls.seat({ n: 5 }), "4 seats");

  cursor!.x = 120;
  await t.settle();
  t.expectConverged();
  t.expectNoVisibilityLeaks();
  t.expectUnderBandwidth(200);
});
```

Failure messages name the client, its connection, the room and the tick,
and say what it has instead:

```text
Expected client "alice" (connection 1) in room test/room to see entity 99 at tick 4, but it doesn't. It sees 3 entities: score 0, private 1, player 2.
```

## Determinism check

`checkDeterminism()` runs `ticks` ticks. Before each, it steps every
client's prediction world from the state the client holds, with that
player's `input()` for the tick, then sends the same input to the room
and runs the tick. It compares each client's roots, which `find()`
picks as `predict()`'s does, and the entities the stepper's
`attached()` and `pulled()` list, with the room's right after its
stepper and again at the end of the tick, field by field and exactly:
the prediction library counts any difference as a misprediction.

```ts
// determinism.test.ts
import { defineRoom, defineSchema, defineStepper, entity } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { test } from "vitest";

const Runner = entity("runner", { owner: "string", x: "f32" }, { key: "owner" });
const stepper = defineStepper<{ dx: number }>({
  step(world, inputs, dt) {
    for (const r of world.all(Runner)) r.x += (inputs.get(r.owner)?.dx ?? 0) * 4 * dt;
  },
});
const room = defineRoom({
  schema: defineSchema({ entities: [Runner] }),
  tickRate: 20,
  stepper,
  onJoin(connection, { room }) {
    room.entities.create(Runner, { owner: connection.player, x: 0 }, { owner: connection.player });
  },
});

test("the runner predicts what the room runs", async () => {
  const t = testRoom(room);
  const ada = await t.connect({ player: "ada" });
  const bo = await t.connect({ player: "bo" });
  await t.checkDeterminism({
    clients: [ada, bo],
    find: (client) => client.entities.get(Runner, client.player),
    input: (tick, player) => ({ dx: player === "ada" ? 1 : Math.sin(tick / 10) }),
    ticks: 200,
  });
});
```

A difference rejects with a `DeterminismError`, leaving the room at
that tick. It has `tick`, `player`, `kind`, `id`, `differences`, each
`{ field, room, client }`, and `causes`, most likely first:

```text
The client's prediction differs from the room at tick 37, for "ada"'s runner 5:
  x: room 12.5, client 12.75
Likely cause: the step called Math.random() once. A stepper must depend only on world,
inputs, dt and tick; ...
```

The causes it names:

- **`Math.random()`, `Date.now()` or `performance.now()`.** During a
  step the check replaces them, with different seeds and times on the
  room and the client, and counts the calls. A call alone doesn't fail
  the check; one whose result reaches a field does.
- **An entity the client doesn't hold.** `world.get()` or `world.all()`
  found entities in the room that the client doesn't see: outside its
  interest, or of a hidden kind.
- **A field the client holds differently.** The step read another
  entity's restricted field, which the client holds as
  its default.
- **The input.** The room's `parseInput()` changed the input, and the
  client steps with it as sampled.
- **Iteration order.** Each client steps twice, with entities in the
  room's order and reversed. A step that matched only in the room's
  order depends on it; iterate in an order of your own, such as by ID.
- **Room code after the stepper.** `onTick()` changed a field the stepper
  writes, which mispredicts every tick it does. Script the check around
  a respawn or teleport that the client can't predict.
- **Otherwise**, state outside `world`, such as a module variable or a
  cache that a step advances.

Limits:

- Script players apart. The room steps every player's input and the
  client only its own, so one player pushing another differs, as it
  does in a game. With [`@irtio/physics`](/docs/room/guides/physics), the
  same holds for contact with dynamic bodies, which a client steps as
  proxies from the room's last state.
- The room and the test's clients share your modules, so module state
  that room code fills is visible to the client's step in a test and
  not in a game. Keep a stepper's inputs to `world`, `inputs`, `dt` and
  `tick`.
- The check runs in one JavaScript engine. `Math.sin()`, `Math.exp()` and
  the like may round differently in other browsers' engines by the last
  bit of an `f64`, which an `f32` field rarely shows and `render()`
  smooths.
- The check sends the clients' inputs itself, so it stops a prediction
  a client is running before it starts; call `predict()` again after it
  if the test goes on. The room needs a `tickRate` and a stepper.

## Smoothness

A prediction that agrees with the room can still look wrong on screen:
the player starts late, snaps back when a key is released, drifts after
stopping, or a remote player steps unevenly. `SmoothnessProbe` measures
what a game draws, frame by frame, as a test moves the clock, and
`expectSmooth()` fails with what it found.

```ts nocheck
import { expectSmooth, SmoothnessProbe, type SmoothLimits, type SmoothnessResult } from "@irtio/testing";
```

Make a probe with the room's tick rate, register what the game draws,
and call `frame(now)` once per drawn frame, with the time in ms. Each
`frame()` draws every registered source as a game would, with
`render()` or `get()`, and measures the step since the last frame:

| Member | Meaning |
|---|---|
| `new SmoothnessProbe({ tickRate, snapDistance?, slideSpeed?, minStep? })` | A probe. `snapDistance` is what the game passes to `render()`: a step that long is a snap. A drawn speed above `slideSpeed`, in units a second, is a slide. A step shorter than `minStep` is standing still, and so is a velocity that moves less than it in a tick, as a body about to fall asleep: 0.05 by default, for a game in pixels; about 0.002 for one in metres |
| `predicted(label, prediction, { fields, velocity, input?, throttle?, snapDistance? })` | Watches a prediction, drawn with `render(fields, { snapDistance })`. `velocity(entity)` returns the simulation's velocity from the predicted entity, as `{ x, y }` for `fields` `["x", "y"]`, in units a second. `input()` returns the direction the player holds in the same fields; a change to a new direction is a press. For an input that speeds up or slows down rather than moves, such as a throttle or a brake, give `throttle()` instead: the direction it pushes in the same fields, as `{ z: 1 }` on the throttle and `{ z: -1 }` on the brake. Any change to another vector is a press, except letting go to `{ z: 0 }` |
| `interpolated(label, client, interpolator, { velocity?, filter? })` | Watches every entity of the interpolator's kind that `filter` passes, drawn with `get()`. `velocity` reads a state the room sent; without it, the change since the last state is the velocity |
| `reckoned(label, client, reckoner, { velocity?, filter? })` | The same for a reckoner |
| `frame(now)` | Draws every source and measures the frame |
| `counting` | While `false`, frames are followed but only slides are counted, as while a test's link changes and corrections are expected |
| `results` | What each source found, by label, as a `SmoothnessResult`. Its `uneven.worstAt` is when the worst uneven frame was drawn, in the time passed to `frame()` |
| `longestFrameInterval` | The longest time between frames so far, in ms, leaving out pauses of 100 ms or more |
| `report()` | The results, a few lines a source |

What it counts:

- **Start delay**, for predictions: the time from a press to the first
  frame drawn moving that way, counted from the frame before the press
  was seen. For a `throttle`, it's the first frame drawn further that
  way than the prediction's steps would have gone without the press,
  on from the two before it at the same change of speed each tick, so
  braking counts though the car never moves back. A throttle's press
  waits until it's drawn or the next press, so don't script one the
  game ignores, such as the throttle at top speed: it's counted when
  the car next goes that way off its course. A press while the page is
  hidden, or not drawn before it was hidden, isn't counted.
- **Rubber bands**: frames drawn moving against the simulation's
  direction, once that direction has held longer than drawing trails
  the simulation.
- **Drift**, for predictions: frames drawn moving more than a tick
  after the player stopped and let go.
- **Slides**: frames drawn faster than `slideSpeed` and shorter than
  most of `snapDistance`, which is how a teleport or a large correction
  looks smeared across frames. Counted while `counting` is `false` too.
- **Overshoots**, for interpolated entities: frames drawn outside every
  position the room sent in the last second.
- **Unevenness**: how far each frame's drawn speed is from the
  simulation's while it holds a speed, as a share of it. For a remote
  entity, the room's last 0.4 seconds of states must share a velocity.

An `angle` field is measured the short way round, so a heading that
crosses from π to -π moves a little. A reckoned entity is drawn ahead of
the room's states, so each of its frames waits a second for the states
around the time it drew before it's judged, and a turn the stepper knew
about, such as a bounce, isn't a rubber band; the last second's frames
aren't judged.

`expectSmooth(probe, limits?)` throws when a source counted more than
`limits` allows, naming each source, what it counted and the limit,
followed by `report()`. Every count is 0 by default. `startDelay` is a
tick plus two of the longest frames, since a press waits for the next
tick's sample; a gap of 100 ms or more between frames is a pause, as
while the page was hidden, not a frame.
`uneven`, the worst frame of a prediction, is 0.15, since drawing eases
by up to a tenth to follow a change of lead; `remoteUneven` is 0.25.

```ts
// smooth.test.ts
import { defineRoom, defineSchema, defineStepper, entity, type ValuesOf } from "@irtio/room";
import { expectSmooth, SmoothnessProbe, testRoom } from "@irtio/testing";
import { test } from "vitest";

const Runner = entity("runner", { owner: "string", x: "f32", vx: "f32" }, { key: "owner" });
const RunInput = entity("input", { dx: "i8" });
type RunInput = ValuesOf<typeof RunInput>;
const stepper = defineStepper<RunInput>({
  step(world, inputs, dt) {
    for (const r of world.all(Runner)) {
      r.vx = (inputs.get(r.owner)?.dx ?? 0) * 120;
      r.x += r.vx * dt;
    }
  },
});
const room = defineRoom({
  schema: defineSchema({ entities: [Runner], input: RunInput }),
  tickRate: 30,
  stepper,
  onJoin(connection, { room }) {
    room.entities.create(Runner, { owner: connection.player, x: 0 });
  },
});

test("running and stopping looks smooth on mobile, to the runner and to a watcher", async () => {
  const t = testRoom(room);
  const mobile = { rttMs: 150, jitterMs: 30 };
  const ada = await t.connect({ player: "ada", network: mobile });
  const bo = await t.connect({ player: "bo", network: mobile });
  let dx = 0;
  const me = ada.predict(stepper, { find: (r) => r.entities.get(Runner, "ada"), sample: () => ({ dx }) });
  const probe = new SmoothnessProbe({ tickRate: 30, snapDistance: 64 });
  probe.predicted("ada", me, { fields: ["x"], velocity: (e) => ({ x: e.vx }), input: () => ({ x: dx }) });
  probe.interpolated("ada seen by bo", bo.client, bo.client.interpolate(Runner, ["x"]), { filter: (r) => r.owner === "ada" });
  await t.host.advance(1500);
  for (const [ms, held] of [[1000, 1], [600, 0], [1000, -1], [600, 0]]) {
    dx = held!;
    for (let at = 0; at < ms!; at += 1000 / 60) {
      await t.host.advance(1000 / 60);
      probe.frame(t.host.clock.now());
    }
  }
  expectSmooth(probe);
});
```

Advance the clock a frame at a time, as a screen draws, rather than a
tick at a time: drawing between ticks is what the probe measures. Give
the clients a second or so to learn the link before the first frame, as
the example's `advance(1500)` does.

- **Hitches.** A page blocked by `hitch(ms)` draws nothing until it
  ends, while other players' pages draw on. Register what each client
  draws on a probe of its own, and don't call `frame()` on the blocked
  client's probe meanwhile. A prediction samples only the last 4 ticks
  a hitch held up and steps the ticks before them with no input, as the
  room does, so a player moving through a longer hitch is drawn a short
  step on the frame after it: allow it with `uneven`.
- **Changes of link.** The client sees a rise in latency only once its
  pings come back, a round trip or more later. The inputs already on
  their way then arrive late and are corrected, and the corrections
  fade over half a second, so set `counting` to `false` for about 1.5
  seconds after changing a link's conditions, and from a `drop()` until
  1.5 seconds after the client has reconnected.
- **Jitter and loss.** On a link with jitter, an input now and then
  arrives after its tick and the lead rises. A press while drawing eases
  to the new lead shows up to a tick later, and the late input's
  correction draws a frame or two off the held speed. On a lossy link an
  input and its repeats are lost now and then too. The counts are
  frames, and one correction draws several, so allow a few corrections'
  worth with `limits`, and a `startDelay` of two ticks and two frames:
  at the dev tools' mobile preset, 30 ticks a second and 60 frames,
  about `expectSmooth(probe, { startDelay: 100, uneven: 0.25, rubberBands: 3, drift: 10 })`.

### Frame rates, hidden pages and drifting clocks

Players' screens draw at 30 to 165 frames a second, some frames take
longer than others, tabs go to the background and phones suspend pages,
and every machine's clock drifts. `Frames` gives the time to each next
frame, for a test to move its clock by:

| Member | Meaning |
|---|---|
| `new Frames({ fps, uneven?, missed?, random? })` | Frames at `fps`. Each frame's time strays from `1000 / fps` by up to `uneven`, a share of it from 0 up to 1, and a `missed` share of frames take twice as long, as when drawing overruns. `random` is uniform in [0, 1), `Math.random` by default |
| `next()` | The time to the next frame, in ms |

A page in the background draws no frames, so skip them while the
client's `hidden` is true. Check that a page coming back resumes, or
reconnects once, and sends no burst of late inputs:

```ts
// background.test.ts
import { defineRoom, defineSchema, defineStepper, entity, type ValuesOf } from "@irtio/room";
import { expectSmooth, Frames, ppm, SmoothnessProbe, testRoom } from "@irtio/testing";
import { expect, test } from "vitest";

const Runner = entity("runner", { owner: "string", x: "f32", vx: "f32" }, { key: "owner" });
const RunInput = entity("input", { dx: "i8" });
type RunInput = ValuesOf<typeof RunInput>;
const stepper = defineStepper<RunInput>({
  step(world, inputs, dt) {
    for (const r of world.all(Runner)) {
      r.vx = (inputs.get(r.owner)?.dx ?? 0) * 120;
      r.x += r.vx * dt;
    }
  },
});
const room = defineRoom({
  schema: defineSchema({ entities: [Runner], input: RunInput }),
  tickRate: 30,
  stepper,
  onJoin(connection, { room }) {
    room.entities.create(Runner, { owner: connection.player, x: 0 });
  },
});

test("a 144 Hz page with a drifting clock comes back from 30 s in the background smoothly", async () => {
  const t = testRoom(room);
  let seed = 1;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const ada = await t.connect({ player: "ada", network: { rttMs: 80, jitterMs: 10 }, random, clockRate: ppm(100) });
  let dx = 0;
  const me = ada.predict(stepper, { find: (r) => r.entities.get(Runner, "ada"), sample: () => ({ dx: ada.hidden ? 0 : dx }) });
  const probe = new SmoothnessProbe({ tickRate: 30, snapDistance: 64 });
  probe.predicted("ada", me, { fields: ["x"], velocity: (e) => ({ x: e.vx }), input: () => ({ x: dx }) });
  const frames = new Frames({ fps: 144, uneven: 0.3, random });
  const draw = async (ms: number) => {
    for (let at = 0; at < ms; ) {
      const frame = frames.next();
      await t.host.advance(frame);
      at += frame;
      if (!ada.hidden) probe.frame(t.host.clock.now());
    }
  };
  await t.host.advance(1500);
  ada.background(true);
  await draw(30_000);
  ada.background(false);
  const sent = ada.inputs.length;
  // Coming back may draw one correction away, for inputs late from the catch-up.
  probe.counting = false;
  await draw(1000);
  probe.counting = true;
  for (const [ms, held] of [[1000, 1], [600, 0], [1000, -1], [600, 0]]) {
    dx = held!;
    await draw(ms!);
  }
  expect(ada.inputs.slice(sent).filter((i) => i.tick <= i.arrived).length).toBeLessThanOrEqual(4);
  expect(ada.reconnects).toBe(0);
  expectSmooth(probe);
});
```

## Complete test file

```ts
// room.test.ts
import { defineRoom, defineSchema, entity, grid, type RoomEntity } from "@irtio/room";
import { createTestHost, RoomStoppedError, testRoom } from "@irtio/testing";
import { describe, expect, it } from "vitest";

const Player = entity("player", { owner: "string", x: "f32", y: "f32" });
const Score = entity("score", { points: "u32" });

const room = defineRoom({
  tickRate: 20,
  schema: defineSchema({ state: Score, entities: [Player] }),
  interest: grid({ cellSize: 10, radius: 1, dims: "xy", around: (c) => c.data.player }),
  onJoin(conn, { room }) {
    const at = (conn.meta as { x: number } | null)?.x ?? 0;
    conn.data.player = room.entities.create(Player, { owner: conn.player, x: at });
    room.send(conn, { welcome: conn.player });
  },
  onMessage(message, { room, connection: conn }) {
    const p = conn.data.player as RoomEntity<typeof Player>;
    if (message === "right") p.x += 15;
    if (message === "score") room.state.points += 1;
  },
  onTick({ room }) {
    if (room.state.points > 2) throw new Error("score overflow");
  },
  onLeave(conn, { room }) {
    room.entities.delete(conn.data.player);
  },
});

describe("the room", () => {
  it("shows players to each other only when they are near", async () => {
    const t = testRoom(room);
    const alice = await t.connect({ player: "alice", meta: { x: 0 } });
    const bob = await t.connect({ player: "bob", meta: { x: 25 } });
    const bobId = bob.view(Player)[0]!.id as number;
    alice.expectNotSees(bobId);
    alice.send("right");
    await t.host.tick();
    alice.expectSees(bobId);
    alice.expectMessage({ welcome: "alice" });
  });

  it("keeps the score across hibernation, reconnects and crashes", async () => {
    const t = testRoom(room);
    const alice = await t.connect({ player: "alice" });
    alice.send("score");
    await t.host.tick();

    alice.drop();
    await alice.reconnected();
    expect(alice.client.state.points).toBe(1);

    await t.host.crash();
    await alice.reconnected();
    expect(alice.client.state.points).toBe(1);

    await t.hibernate();
    expect(alice.closedWith).toBe(4011);
    await t.host.advance(60_000);
    const back = await t.connect({ player: "alice" });
    expect(back.client.state.points).toBe(1);
    expect(t.stored().state.points).toBe(1);
  });

  it("stops only the room whose tick threw", async () => {
    const host = createTestHost(room);
    const a = await host.room("a").connect({ player: "alice" });
    const b = await host.room("b").connect({ player: "bob" });
    for (let i = 0; i < 3; i++) a.send("score");
    await expect(host.tick()).rejects.toThrow(RoomStoppedError);
    expect(a.closedWith).toBe(4007);
    await host.tick();
    expect(host.room("b").status).toBe("active");
    expect(b.client.readyState).toBe("open");
  });
});
```

## With node:test

Nothing in `@irtio/testing` depends on Vitest:

```ts
// counts.node-test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { defineRoom, defineSchema, entity } from "@irtio/room";
import { testRoom } from "@irtio/testing";

const Counter = entity("counter", { n: "u32" });
const room = defineRoom({
  schema: defineSchema({ state: Counter }),
  onMessage(_message, { room }) {
    room.state.n += 1;
  },
});

test("counts messages", async () => {
  const t = testRoom(room);
  const c = await t.connect({ player: "p" });
  c.send("+1");
  await t.settle();
  assert.equal(c.client.state.n, 1);
});
```

## Common mistakes

- **Asserting before the room has sent.** A room with a `tickRate`
  sends state updates at the end of each tick, and one without sends
  them as soon as its code yields. `await t.settle()` before reading a
  client's view, or `t.host.tick()` in a room with a `tickRate`.
- **Calling `tick()` in a room without a `tickRate`.** It throws; use
  `settle()` or `advance(ms)`.
- **Counting ticks from `connect()`.** `connect()` may run a tick of a
  running room. Read `t.live.tick` and the tick the room stored, as the
  round test in [TestHost](#testhost) does.
- **Using real timers.** `setTimeout()` in a test doesn't move the room's
  clock. Use `tick()`, `advance()` and `settle()`.
- **Forgetting `await`.** `tick()`, `advance()`, `connect()`, `hibernate()`,
  `wake()`, `crash()` and `reconnected()` are async; without `await` nothing
  has happened yet.
- **Expecting clients to come back after `hibernate()`.** They are closed
  with 4011 and don't reconnect; connect a new client to wake the room.
- **Testing a stepper only through `predict()`.** `mispredictions`
  says something differs but not where; `checkDeterminism()` names the
  tick, field and likely cause.
- **Catching `RoomStoppedError` too broadly.** It means room code threw
  where that stops the room; assert on its message.
