---
title: Migrating from Colyseus
description: Port a Colyseus 0.17 or 0.18 project, or one on 0.14 to 0.16, to IRT, with a concept map, a small game ported side by side, what has no equivalent and a checklist that ends in tests.
section: Guides
order: 9
---

Colyseus and IRT have the same shape: authoritative room code that the
framework runs, state synced to clients as binary patches, and a client
SDK that joins rooms. Most of a port is mechanical. The differences that take
thought are that IRT rooms hibernate and wake, so state lives in synced
entities rather than in fields of a class, and that IRT has no matchmaker
you program: rooms are found by ID, join code, the public list or quick
join.

There is no compatibility layer. IRT doesn't run Colyseus room classes
or speak the Colyseus client protocol: Colyseus expects long-running
processes that share a matchmaker and a presence store, which rooms that
hibernate and wake in any room host don't fit.
You rewrite the room against `@irtio/room` and the client against
`@irtio/client`. Game logic carries over nearly line for line.

This page describes Colyseus 0.17 and 0.18, with `@colyseus/schema` 5
and `@colyseus/sdk`. Games on 0.14 to 0.16 port the same way; the
[From Colyseus 0.14 to 0.16](#from-colyseus-014-to-016) section lists
their spellings, and how to port a room that syncs with messages only.

## Concept map

| Colyseus 0.17 and 0.18 | IRT |
|---|---|
| `class MyRoom extends Room`, registered with `defineServer({ rooms: { name: defineRoom(MyRoom) } })` | `export default defineRoom({...})` in a room module, named in `irt.config.ts`'s `rooms` as `name: "src/my-room.ts"`, a [room type](/docs/tools/cli#room-types) |
| `onCreate(options)` | `onCreate({ room })`, once in a room's life. What the room was created as, such as its mode or map, is [`room.meta`](/docs/room/room/meta): the `meta` given to `createRoom()`, to a quick join that created it or to a handoff. A joining player's options don't reach it; see Create and join options in [What has no direct equivalent](#what-has-no-direct-equivalent) |
| `onAuth(client, options, context)` | [Player tokens](/docs/http/player-tokens) your backend signs, checked by the router before the room sees the connection, or guests |
| `onJoin(client, options, auth)` | `onJoin(connection, { room })`. Runs on every reconnect too. `conn.player` is the player, `conn.meta` the token's `meta` claim, in place of `auth` |
| `onDrop(client, code)` and `allowReconnection(client, seconds)` | `onLeave(connection, { room, left })`, which runs for every closed connection, a dropped network included. Clients reconnect by themselves, with nothing to allow: the player's [presence](/docs/room/guides/presence) entry stays for 10 seconds after their last connection drops. The 10 seconds are fixed: a room that gives players longer keeps their entities past `onPlayerLeave()` itself |
| `onReconnect(client)` | `onJoin()` again, with the same `conn.player`. What the room keeps by player is still there |
| `onLeave(client, code)` | `onPlayerLeave(player, { room })`, when the player closed with `client.close()` or didn't come back within the 10 seconds, and before the room hibernates |
| `onDispose()` | `onHibernate()`. An empty room saves its room state and wakes on the next connect; `rooms.retention` decides when it's deleted |
| `client.sessionId` | `conn.player`, stable across reconnects and reloads. `conn.id` is per connection. A player ID isn't a display name: a name to draw over a player goes in presence |
| `client.userData` | `conn.data`, not saved |
| `schema({...}, "Name")` or a `Schema` class with `@type()` fields, as the room's `state` | `defineSchema({ state, private, entities })`: a shared state entity, per-player private state, and entity kinds. Fields can't be called `id`, `kind` or `patch` |
| `t.map(Player)` keyed by session ID | A `Player` kind with a `player` field declared as its [entity key](/docs/room/guides/state-sync#entity-ids-and-lookups), found with `room.entities.get(Player, conn.player)`. The key names whose entity it is but gives the player nothing: a player owns an entity only when it's created with `{ owner: conn.player }` or given with `room.entities.setOwner()`, and writes only the fields its kind lists as `writable`; see [Ownership](/docs/room/guides/ownership) |
| `.view()` fields and a `StateView` per client | [Interest](/docs/room/guides/state-sync#interest) for which entities each connection sees. Fields with a `.view()` tag become [restricted fields](/docs/room/guides/state-sync#restricted-fields), which reach only the entity's owner and connections that share an audience key with it. For fields only the player sees, create the entity with `{ owner: conn.player }`, which needs no writable fields, or give each player an audience key; a room-owned entity keyed by `player` sends them to nobody. Per-player data goes in private state |
| `messages = { move: validate(schema, handler) }` | One `onMessage(message, { room, connection })` hook; switch on a `type` field of your own and check every field. Or [calls](/docs/room/guides/calls) with declared args, which the room checks before the handler runs |
| `client.send("type", msg)`, `this.broadcast("type", msg, { except })` | `room.send(conn, msg)`, `room.broadcast(msg, { except })` |
| A message handler that returns a value, and `room.request()` on the client | Calls: `room.calls.name(args)` resolves to the handler's return value |
| `setFixedTimestep(step, 30)`, `setTimestep()` and `patchRate` | `tickRate: 30` and `onTick({ room, dt })`, or a [stepper](/docs/client/guides/prediction#writing-the-stepper) the room and its clients both run. Changes go out once per tick. A room with no timestep leaves `tickRate` out and sends its changes as they happen |
| `defineInput(Input, { sanitize })` and `this.inputs.get(sessionId).next()` | The stepper's `parseInput()`, where you check and clamp each input, and optionally the schema's `input` kind, which sends inputs as binary rather than JSON. `step()` reads this tick's input with `inputs.get(player)`, and `onTick()` with `connection.input` |
| `allowRewindState()` and `rewind.attachAll(players, { fields })` | [`defineHistory(Player, ["x", "y"])`](/docs/room/guides/lag-compensation), listed in the room's `history` |
| `rewind.lastSeenBy(sessionId)` | `room.rewind(history, connection.viewTick)` in `onTick()`, or at the context's `viewTick` in a message handler or a call, not in the step; see Rewinding inside the step in [What has no direct equivalent](#what-has-no-direct-equivalent) |
| Positions the client sends in a message, for movement the client decides | Writable fields: `entity(..., { writable: ["x", "y"] })`, created with `{ owner: conn.player }`. The client writes `me.x`, and a [`writes`](/docs/room/room-definition/writes) handler checks the move's speed and bounds |
| `this.clock.setTimeout()` | Store when something happens in `room.state`: a tick to check in `onTick()`, or a time for an alarm, set with [`room.setAlarm()`](/docs/room/room/setalarm) and named for what it times, in a room without ticks. Either survives hibernation |
| `client.joinOrCreate(name, options)` with `filterBy()` and `maxClients` | [`quickJoin()`](/docs/client/one-page#room-wide-requests-for-games-without-a-backend) with `type: name`, `meta` and `maxPlayers`, then `connect()` with the same `type` |
| `client.create()`, `client.joinById()` | `createRoom(project)`, then `connect(url)` with the room URL it returns, or `connect(new URL(id, project))` for a room ID under the project URL |
| `room.leave()` and then `joinOrCreate()` another room | [`room.handoff()`](/docs/room/room/handoff) from the room, which moves players to a room of a type and their clients connect by themselves; or `room.close()` and `connect()` on the client |
| Room listing, `LobbyRoom` | `listPublic()` |
| `setMetadata()` | `meta` given to `createRoom()`, fixed at creation, which the room reads as `room.meta` |
| `this.lock()`, `maxClients` | `maxPlayers`; [`room.setPublic(false)`](/docs/room/room/setpublic), which stops quick join picking the room; or `room.kick(conn)` from `onJoin()` |
| `Callbacks.get(room)` with `onAdd()`, `listen()`, `onRemove()` | `room.entities.onEnter()`, `onChange()`, `onLeave()` |
| `Predict.get(room, { mode: "lerp", delay })` and `predict.attachAll()` | `room.interpolate(Player, ["x", "y"])`, which draws behind the newest update by how late updates arrive |
| `Predict`'s `extrapolate` and `reckon` modes | [`prediction.reckon(kind, fields)`](/docs/client/guides/prediction#reckoning-remote-entities), which draws things that move on their own where the stepper moves them |
| `predict.reconciler(self, { input, step, smoothMs })` and `room.input()` | `room.predict(stepper, { find, sample })`, with the stepper the room runs. `render()` smooths mispredictions away |
| `predict.defineEvent()` | [Predicted events](/docs/client/guides/prediction#predicted-events): an event kind in the schema's `events`, emitted with `world.emit()` in the step and handled with `prediction.onEvent()` |
| `predict.spawns()` | [Predicted spawns](/docs/client/guides/prediction#predicted-spawns): `world.create(kind, values, { by })` in the step |
| `room.clock.renderNow()` | `interpolate()` and `render()` choose the time they draw at; `room.serverTime()` and `room.serverTick()` estimate the room's clock |
| `client.reconnect(token)` | Automatic |
| `@colyseus/monitor` | The `irt dev` inspector and tick profiler in the [Dev tools](/docs/tools/dev-tools); for deployed rooms, the dashboard's Stats tab and `irt rooms profile <id>` |
| `@colyseus/loadtest` | [`irt simulate`](/docs/tools/simulate), which runs scripted bots against the room locally on a test clock and checks invariants every tick. For load on a deployed project, run `@irtio/client` from Node; see [Node clients and bots](/docs/client/guides/node) |
| `@colyseus/testing` | [`@irtio/testing`](/docs/tools/testing) |

## Porting a game

A coin chase: players move around a 100 by 100 board, and whoever reaches
the coin scores and moves it. Players pick a name when they join, and
someone who drops has 10 seconds to come back with their score.

### In Colyseus

```ts nocheck
// src/rooms/CoinRoom.ts (Colyseus 0.18)
import { type Client, Room, validate } from "colyseus";
import { schema, t, type SchemaType } from "@colyseus/schema";
import { z } from "zod";

export const Player = schema({
  name: t.string().default(""),
  x: t.number().default(10),
  y: t.number().default(10),
  score: t.number().default(0),
}, "Player");

export const CoinState = schema({
  players: t.map(Player),
  coinX: t.number().default(50),
  coinY: t.number().default(50),
}, "CoinState");

export class CoinRoom extends Room<{ state: SchemaType<typeof CoinState> }> {
  maxClients = 8;
  state = new CoinState();

  messages = {
    move: validate(z.object({ dx: z.number(), dy: z.number() }), (client, { dx, dy }) => {
      const p = this.state.players.get(client.sessionId);
      if (!p) return;
      p.x = Math.min(100, Math.max(0, p.x + Math.sign(dx) * 2));
      p.y = Math.min(100, Math.max(0, p.y + Math.sign(dy) * 2));
      if (Math.hypot(p.x - this.state.coinX, p.y - this.state.coinY) < 3) {
        p.score += 1;
        this.state.coinX = Math.random() * 100;
        this.state.coinY = Math.random() * 100;
        this.broadcast("collected", { by: client.sessionId });
      }
    }),
  };

  onCreate(options: { mode: string }) {
    this.setMetadata({ mode: options.mode });
  }

  onJoin(client: Client, options: { name?: string }) {
    const player = new Player();
    player.name = options.name ?? "anon";
    this.state.players.set(client.sessionId, player);
  }

  onDrop(client: Client) {
    this.allowReconnection(client, 10);
  }

  onLeave(client: Client) {
    this.state.players.delete(client.sessionId);
  }
}

// src/app.config.ts
import { defineRoom, defineServer } from "colyseus";
import { CoinRoom } from "./rooms/CoinRoom";

export const server = defineServer({
  rooms: { coins: defineRoom(CoinRoom).filterBy(["mode"]) },
});
```

```ts nocheck
// client.ts (@colyseus/sdk 0.18)
import { Callbacks, Client } from "@colyseus/sdk";

const client = new Client("wss://coins.example.com");
const room = await client.joinOrCreate("coins", { mode: "classic", name: "Alice" });
const callbacks = Callbacks.get(room);

callbacks.onAdd("players", (player, sessionId) => {
  callbacks.listen(player, "x", () => draw(sessionId, player.x, player.y));
  callbacks.listen(player, "y", () => draw(sessionId, player.x, player.y));
});
callbacks.onRemove("players", (_player, sessionId) => erase(sessionId));
room.onMessage("collected", ({ by }) => console.log(by, "scored"));

addEventListener("keydown", (e) => {
  if (e.key === "ArrowRight") room.send("move", { dx: 1, dy: 0 });
});
```

### In IRT

The schema module is shared by the room and its clients, in place of
the `schema()` declarations that both sides import. The `players` map
keyed by session ID becomes a `Player` kind whose `player` field is its
entity key, so the room and its clients find a player's entity by the
player's ID. The key doesn't make the player the entity's owner: the
room owns it and moves it on the player's messages, as the Colyseus
room does:

```ts
// schema.ts
import { defineSchema, entity } from "@irtio/room";

export const Player = entity("player", { player: "string", x: "f32", y: "f32", score: "u16" }, { key: "player" });
export const Board = entity("board", { coinX: "f32", coinY: "f32" });

export const schema = defineSchema({ state: Board, entities: [Player] });
```

The room. Names go into presence, which every room has, rather than
onto the player entity. `onDrop()` and `allowReconnection()` have no
counterpart because the client reconnects by itself, so the room
keeps a player's entity until `onPlayerLeave()`: 10 seconds after their
last connection dropped, or at once when they leave. The Colyseus room
had no timestep, so this one has no `tickRate`, and what a message
changes goes out as soon as the handler returns:

```ts
// room.ts
import { defineRoom } from "@irtio/room";
import { Player, schema } from "./schema.js";

const clamp = (v: number) => Math.min(100, Math.max(0, v));

export default defineRoom({
  schema,
  onCreate({ room }) {
    room.state.coinX = 50;
    room.state.coinY = 50;
  },
  onJoin(conn, { room }) {
    // A reconnecting player finds the entity they had
    if (room.entities.get(Player, conn.player)) return;
    room.entities.create(Player, { player: conn.player, x: 10, y: 10 });
  },
  onMessage(message, { room, connection: conn }) {
    const m = message as { type?: unknown; name?: unknown; dx?: unknown; dy?: unknown } | null;
    if (m?.type === "name" && typeof m.name === "string") {
      room.presence.set(conn.player, { name: m.name.slice(0, 64) });
      return;
    }
    if (m?.type !== "move" || typeof m.dx !== "number" || typeof m.dy !== "number") return;
    const p = room.entities.get(Player, conn.player);
    if (!p) return;
    p.x = clamp(p.x + Math.sign(m.dx) * 2);
    p.y = clamp(p.y + Math.sign(m.dy) * 2);
    if (Math.hypot(p.x - room.state.coinX, p.y - room.state.coinY) < 3) {
      p.score += 1;
      room.state.coinX = Math.random() * 100;
      room.state.coinY = Math.random() * 100;
      room.broadcast({ type: "collected", by: conn.player });
    }
  },
  onPlayerLeave(player, { room }) {
    const p = room.entities.get(Player, player);
    if (p) room.entities.delete(p);
  },
});
```

The client. `joinOrCreate()` with `maxClients` becomes `quickJoin()`,
which needs `players.quickJoin` on in `irt.config.ts`. Its `meta` groups
rooms by mode, as `filterBy(["mode"])` does, and the room reads it as
`room.meta`:

```ts
// client.ts
import { connect, quickJoin } from "@irtio/client";
import { Player, schema } from "./schema.js";

function draw(player: string, x: number, y: number) {
  console.log("draw", player, x, y);
}
function erase(player: string) {
  console.log("erase", player);
}

// The project URL, which takes the place of the Colyseus server's address
const PROJECT = "https://rooms.irt.io/coins/";
const { url } = await quickJoin(PROJECT, { meta: { mode: "classic" }, maxPlayers: 8 });
const room = await connect(url, { schema });
room.send({ type: "name", name: "Alice" });

room.entities.onEnter(Player, (p) => draw(p.player, p.x, p.y));
room.entities.onChange(Player, (p) => draw(p.player, p.x, p.y));
room.entities.onLeave(Player, (p) => erase(p.player));
room.addEventListener("message", (e) => console.log("message", e.data));

addEventListener("keydown", (e) => {
  if (e.key === "ArrowRight") room.send({ type: "move", dx: 1, dy: 0 });
});
```

`connect()` resolves with the full state applied, and `onEnter()` first
runs for each player already in it, so no loop over `all(Player)` is
needed, as Colyseus's `onAdd()` needs none.

A game on 0.18's netcode, with `defineInput()`, `setFixedTimestep()`
and `Predict`, ports its step to a
[stepper](/docs/client/guides/prediction) that the room passes to
`defineRoom()` with a `tickRate`, and the client to `room.predict()`.
The step's movement carries over; inputs come from `inputs.get(player)`
in place of `this.inputs.get(sessionId).next()`, and `sanitize` becomes
the stepper's `parseInput()`. Sounds and hit markers the step plays
stay in it as predicted events, and what it creates as predicted
spawns. Only the rules the client
can't predict, such as a hit checked against a rewind, move to
`onTick()`, which runs right after the stepper with each player's
`connection.input`.

### Its tests

```ts
// room.test.ts
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import room from "./room.js";
import { Player } from "./schema.js";

test("reaching the coin scores and tells everyone", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });
  t.live.state.coinX = 12;
  t.live.state.coinY = 10;

  alice.send({ type: "move", dx: 1, dy: 0 });
  await t.settle();
  bob.expectMessage({ type: "collected", by: "alice" });
  expect(bob.view(Player).find((p) => p.player === "alice")).toMatchObject({ x: 12, score: 1 });
});

test("a dropped player keeps their score, and a player who left is removed", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });
  t.live.state.coinX = 12;
  t.live.state.coinY = 10;
  alice.send({ type: "move", dx: 1, dy: 0 });
  await t.settle();

  alice.drop();
  await alice.reconnected();
  expect(alice.view(Player)).toEqual(expect.arrayContaining([expect.objectContaining({ player: "alice", score: 1 })]));

  await alice.close();
  await t.settle();
  expect(bob.view(Player).map((p) => p.player)).toEqual(["bob"]);
});
```

## What has no direct equivalent

**`filterBy()` on any option, and custom matchmaking.** `quickJoin()` picks
the fullest public room whose `meta` has equal values for every top-level
key you pass, or creates one. That covers `filterBy` on a few fixed
options with `sortBy({ clients: -1 })`. A lobby that gathers players
before a match, and a party that stays together and quick joins one, are
room types with no room code; see
[Lobbies and parties](/docs/room/guides/lobbies). Anything more, such as
skill ranges or `matchMaker.reserveSeatFor()`, belongs in your backend:
it lists rooms with `GET /projects/{p}/rooms`, creates them with
`POST /projects/{p}/rooms` and signs a [player token](/docs/http/player-tokens)
whose `room` claim limits the player to the room it chose. The token is
the seat reservation.

**Create and join options.** Rooms get no options on join. What a
player brings, such as a name or a team chosen on your site, goes in a
message or call after joining, or, if the room shouldn't trust the
client, in the `meta` claim of a token your backend signs. What a room
is set up with, the `options` of a Colyseus `onCreate()`, goes in the
`meta` it's created with, which the room reads as `room.meta` and
`listPublic()` and `quickJoin()` read too. It's fixed for the room's
life, where `setMetadata()` could change it.

**Several room types.** Each room in `defineServer()`'s `rooms` becomes a
[room type](/docs/tools/cli#room-types) in `irt.config.ts`'s `rooms`, with its
own module, schema and migrations. A room's type is fixed when it's
created; clients name it with `type` in `connect()`, `createRoom()`,
`quickJoin()` and `listPublic()`, and a client of the wrong type is closed
with 4015. Unlike Colyseus, a type isn't chosen by the room ID: a room ID
names one room, whatever its type.

**Presence and cross-room messages.** Colyseus's presence store lets
rooms and processes publish to each other. IRT rooms don't message each
other. A backend sends any room a request at
`/projects/{p}/rooms/{id}/fetch/*`, which the room answers in
`fetch()`, and hears about rooms through [webhooks](/docs/http/webhooks).
IRT's presence is something else: the list of players in one room.

**Nested schemas and collections.** Entity fields are flat scalars,
strings, bytes and JSON. A `t.map()` or an array of schemas becomes an
entity kind; a small nested value becomes a `json` field, which is sent
whole when it changes. Map keys become an entity key
field. Fields called `id`, `kind` or `patch`, common in Colyseus
schemas, need new names, since entity objects have properties of those
names: `entity()` throws for them, and the types reject them.

**Several `.view()` tags on one schema.** A kind's restricted fields
have one audience: a connection gets all of them or none. Fields that
went to two different tags become two kinds.

**Rewinding inside the step.** A 0.18 step can call
`rewind.lastSeenBy(sessionId)` for each input, and judge each player
against the world as their client drew it. A stepper always steps the
present: it also runs on the client, which keeps no history of the
room. Check hits in `onTick()` instead, with `room.rewind()` at
`connection.viewTick`, as the
[Checking a shot](/docs/room/guides/lag-compensation#checking-a-shot)
section of Lag compensation shows. Contacts inside the step, such as a
player landing on a moving car, are judged against where the car is
now. To have the client predict them well, move the car in the stepper,
so the client's prediction has it where the room will; see the
[Riding moving platforms](/docs/client/guides/prediction#riding-moving-platforms)
section of Client prediction.

**Long-lived room objects.** A Colyseus room is an object that lives
until it's disposed, so fields on `this` are safe. An IRT room
hibernates when it empties and may wake in another room host, so only
entities, `room.state`, private state and the tick come back. `conn.data`,
`room.data` and module variables don't: see
[Where player data lives](/docs/room/guides/state-sync#where-player-data-lives).

**HTTP routes beside rooms.** IRT rooms don't serve HTTP. Express routes
that ran in the Colyseus process move to your backend, which reaches
rooms through the [HTTP API](/docs/http). A route a player called with
their `sessionId` becomes a call on the room, which knows the caller as
`connection.player` and reaches your backend itself when it needs to;
see the [Players and your backend](/docs/http#players-and-your-backend)
section of the HTTP API page. A game with no routes needs no backend at
all; see [Games without a backend](/docs/guides/no-backend).

**Clients outside TypeScript.** `@irtio/client` runs in browsers and Node.
There are no Unity, Defold or Haxe clients.

## From Colyseus 0.14 to 0.16

Older Colyseus versions spell the same concepts differently, and some
games on them sync with messages instead of a schema.

### Spellings

These older spellings map to the same IRT concepts as the 0.18 rows of
the [Concept map](#concept-map):

| Colyseus 0.14 to 0.16 | IRT |
|---|---|
| `gameServer.define("name", MyRoom)` | A [room type](/docs/tools/cli#room-types) in `irt.config.ts`'s `rooms` |
| `@type()` fields on `Schema` classes, `MapSchema` and `ArraySchema` | `entity()` kinds, as for `schema()` |
| `setSimulationInterval()` | `tickRate` and `onTick()` |
| `this.onMessage("type", handler)` and `this.onMessage("*", handler)` | The one `onMessage()` hook |
| `onLeave(client, consented)` and `allowReconnection()` | `onLeave(connection, { room, left })`, with `left` as `consented`, then `onPlayerLeave()` once the player is gone |
| `colyseus.js` | `@irtio/client` |
| `getStateCallbacks(room)` (0.16), `room.state.players.onAdd((player, key) => {})` (0.15), `room.state.players.onAdd = ...` (0.14) | `room.entities.onEnter()`, `onChange()`, `onLeave()` |
| `room.onMessage("*", (type, message) => {})` on the client | The [`message` event](/docs/client/room-client/message-event) |

### Rooms synced by messages

Some Colyseus games use no schema at all. The room keeps its players in
a plain object and sends messages such as `CURRENT_PLAYERS`,
`PLAYER_JOINED`, `PLAYER_MOVED` and `PLAYER_LEFT`, and each client keeps
its own copy. To port one, make that object an entity kind and drop the
messages that copy it:

- `connect()` resolves with the full state, and `onEnter()` runs for
  each entity already there, so the message of current players, and any
  delay before sending it, go.
- Joins, moves and leaves arrive as `onEnter()`, `onChange()` and
  `onLeave()`.
- Messages that are events rather than state, such as chat or a sound,
  stay messages.

An object kept in a module variable is shared by every room in a
Colyseus process, so such games often filter by room or map on the
client. In IRT each room's entities are its own, and a module variable
doesn't survive hibernation.

## Checklist

1. Write `schema.ts`: each `schema()` or `Schema` class becomes an
   `entity(...)` kind, the root state becomes `state`, `.view()` fields
   become `restricted` fields of an entity the player owns or shares an
   audience key with, or `private` state, and fields called `id`, `kind`
   or `patch` get new names. Import it from both the room
   and the client.
2. Move each message handler into the one `onMessage()` hook, and
   validate every field: the types in your code are the client's
   promise, not the room's guarantee.
3. Turn handlers that return a value into [calls](/docs/room/guides/calls).
4. Replace `setFixedTimestep()` or `setSimulationInterval()` with
   `tickRate` and `onTick()`, and `clock` timers with tick numbers kept
   in `room.state`. A room with no timestep leaves `tickRate` out, sends
   its changes as they happen, and times things with its alarms.
5. Port `defineInput()` and the step to a stepper with `parseInput()`,
   `Predict`'s reconciler to `room.predict()`, and `predict.attachAll()`
   to `room.interpolate()`. Move hit checks that rewind into `onTick()`.
6. Replace `allowRewindState()` and `rewind.attachAll()` with
   `defineHistory()` in the room's `history`. A history and
   `interpolate()` need a room with a `tickRate`.
7. Key players by `conn.player` in an entity key field such as `player`,
   and in `onJoin()` reuse the entity a player already has; after a
   crash it's still there. Give an entity to a player with
   `{ owner: conn.player }` when they write it or should get its
   restricted fields.
8. Move `onCreate()`'s options and `setMetadata()` to the `meta` the room
   is created with, read as `room.meta`.
9. Decide what each piece of per-room data is: synced state in entities,
   per-player data in private state, a derived cache in `room.data`
   rebuilt in `onCreate()` and `onWake()`.
10. Replace `joinOrCreate()`, `create()` and `joinById()` with `quickJoin()`,
    `createRoom()`, `joinByCode()` and `connect()`, and set the matching
    `players.*` settings in `irt.config.ts`.
11. Move `onAuth()` to your backend as signed player tokens, or allow guests.
12. Write tests with `@irtio/testing` for joining, each message, a dropped
    connection, a crash (`t.host.crash()`) and a hibernation
    (`t.hibernate()`). [Testing rooms](/docs/guides/testing) has a
    pattern for each. Replace a `@colyseus/loadtest` script with
    `irt simulate` for local runs, and with Node clients for load on a
    deployed project.
13. Keep JavaScript you port as it is out of the typecheck until you
    type it. The `tsconfig.json` that `irt init` writes checks JavaScript
    in `src/` and `web/` as strictly as TypeScript (`checkJs` with
    `strict`), and `irt build` and `irt deploy` stop on its errors. Put
    `// @ts-nocheck` on the first line of each ported file, or set
    `checkJs` to `false`. An `exclude` doesn't help for a file other
    code imports, since TypeScript checks every file a checked one
    imports.
14. Run it with `npx irt dev`, check rooms in the inspector, then
    `npx irt deploy`.
