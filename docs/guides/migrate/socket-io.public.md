---
title: Migrating from Socket.IO
description: Port a Socket.IO 4 game server, or one on raw WebSockets, to IRT rooms, with a concept map, a game ported side by side, what has no equivalent and a checklist that ends in tests.
section: Guides
order: 11
---

A Socket.IO game server is usually one Node process holding every game in
a `Map`, with Socket.IO rooms as broadcast channels over it. On IRT each
game is a **room**, run by room code you write with `@irtio/room`,
addressed by a room ID, with its own state that's synced to its clients
and saved when the room hibernates. The `Map`, the `"state"` events and
the seat bookkeeping go away, and what's left is the game's rules.

There is no compatibility layer. IRT doesn't speak the Socket.IO
protocol, and a Socket.IO server can't run in a room host: Socket.IO
rooms are channels inside one process, and IRT rooms hibernate and wake
in whichever room host has space. You rewrite the server's handlers as
room hooks and the client against `@irtio/client`; handlers usually carry
over with small changes.

This page describes Socket.IO 4.

## Concept map

| Socket.IO 4 | IRT |
|---|---|
| `new Server()` and `io.on("connection", ...)` | A room module, `export default defineRoom({...})`. IRT runs it for each room on its own |
| `socket.join(roomId)` | `connect("https://rooms.irt.io/<project>/<room ID>")`, or `connect(new URL(roomId, project))` with the project URL: a connection belongs to one room. `room.close()` leaves it |
| A socket in several rooms | A client in several rooms holds a connection to each |
| A `Map` of game state keyed by room | `room.state`, entities and private state, [declared in a schema](/docs/room/guides/state-sync) and synced to clients as deltas |
| `io.to(roomId).emit("state", game)` after each change | Nothing: changes to entities go out as soon as the code that made them yields, or at the end of each tick in a room with a `tickRate` |
| `socket.id` | `conn.id` for the connection, `conn.player` for the player, stable across reconnects |
| `socket.data` | `conn.data`, not saved |
| `socket.handshake.auth` and `io.use()` middleware | [Player tokens](/docs/http/player-tokens) checked by the router; `conn.meta` holds their `meta` claim. `onJoin()` can `room.kick(conn)` |
| `socket.on("event", handler)` | One `onMessage(message, { room, connection })` hook; switch on a `type` field of your own |
| `socket.emit()` from the server | `room.send(conn, msg)` |
| `io.to(roomId).emit()` | `room.broadcast(msg)` |
| `socket.to(roomId).emit()` | `room.broadcast(msg, { except: conn })` |
| An ack callback, or `emitWithAck()`, from the client | [Calls](/docs/room/guides/calls): `await room.calls.name(args)`, answered by `calls.name(args, { room, connection })` in the room |
| `socket.timeout(ms).emitWithAck(...)` | `room.calls.name(args, { timeout: ms })`; 10 seconds by default |
| `socket.volatile.emit()` | `send(msg, { unreliable: true })` |
| `socket.on("disconnect")` | `onLeave(connection, { room })` |
| `setInterval` game loops | `tickRate` and `onTick({ room, dt })`. A room with no loop leaves `tickRate` out and sends its changes as they happen |
| In a real-time game, an event per key and a server loop that moves players and emits the state | The schema's input kind and a [stepper](/docs/client/guides/prediction#writing-the-stepper) the room and the client share, with [`room.predict()`](/docs/client/guides/prediction#predicting-on-the-client) on the client, so the player's own moves show without a round trip; see [Real-time games](#real-time-games) |
| Client `connect()`, `disconnect` events and reconnection | The `reconnecting`, `open` and `close` events, with `room.addEventListener`. Reconnecting and resyncing are automatic |
| Connection state recovery | Automatic: a reconnecting client gets the full state again |
| Long-polling, then upgrade to WebSocket | WebTransport, with WebSocket as the fallback. No long-polling |

## Porting a game

Tic-tac-toe in rooms named by an ID the players share. The first two
players take `x` and `o`, moves are acknowledged, and players can chat.

### In Socket.IO

```ts nocheck
// server.ts (Socket.IO 4)
import { Server } from "socket.io";

type Game = { cells: string[]; x?: string; o?: string; turn: "x" | "o"; winner: string };
const games = new Map<string, Game>();
const io = new Server(3000, { cors: { origin: "https://ttt.example.com" } });

io.on("connection", (socket) => {
  socket.on("join", (roomId: string, ack) => {
    let game = games.get(roomId);
    if (!game) games.set(roomId, (game = { cells: Array(9).fill(""), turn: "x", winner: "" }));
    const mark = !game.x ? "x" : !game.o ? "o" : null;
    if (!mark) return ack({ error: "room full" });
    game[mark] = socket.id;
    socket.data.roomId = roomId;
    socket.join(roomId);
    ack({ mark });
    io.to(roomId).emit("state", game);
  });

  socket.on("play", (cell: number, ack) => {
    const game = games.get(socket.data.roomId);
    if (!game || game.winner || game[game.turn] !== socket.id || game.cells[cell] !== "") {
      return ack({ error: "not your move" });
    }
    game.cells[cell] = game.turn;
    game.winner = winnerOf(game.cells);
    game.turn = game.turn === "x" ? "o" : "x";
    ack({ ok: true });
    io.to(socket.data.roomId).emit("state", game);
  });

  socket.on("chat", (text: string) => {
    socket.to(socket.data.roomId).emit("chat", { from: socket.id, text });
  });

  socket.on("disconnect", () => {
    const game = games.get(socket.data.roomId);
    if (game?.x === socket.id) game.x = undefined;
    if (game?.o === socket.id) game.o = undefined;
  });
});
```

```ts nocheck
// client.ts (socket.io-client 4)
import { io } from "socket.io-client";

const socket = io("https://ttt.example.com");
const { mark, error } = await socket.emitWithAck("join", "kitchen-table");
socket.on("state", (game) => render(game));
socket.on("chat", ({ from, text }) => console.log(from, text));

const reply = await socket.emitWithAck("play", 4);
if (reply.error) console.log(reply.error);
```

The `Map` is lost when the process restarts, a dropped player loses
their seat because `socket.id` changes on reconnect unless connection
state recovery restores it, and running a
second process needs an adapter and sticky sessions.

### In IRT

The schema, shared by room and client, declares the board and the `play`
call. `parse` checks the cell on the room before the handler sees it:

```ts
// schema.ts
import { defineCalls, defineSchema, entity, json } from "@irtio/room";

export const Board = entity("board", {
  cells: json<string[]>(Array(9).fill("")),
  x: "string",
  o: "string",
  turn: "string",
  winner: "string",
});

export const schema = defineSchema({
  state: Board,
  calls: defineCalls<{ play(args: { cell: number }): string }>({
    play(raw) {
      const cell = (raw as { cell?: unknown } | null)?.cell;
      if (typeof cell !== "number" || !Number.isInteger(cell) || cell < 0 || cell > 8) throw new Error("cell is 0 to 8");
      return { cell };
    },
  }),
});
```

The room. Seats are player IDs, so a player who reconnects, or reloads
the page, still has theirs. A third player watches. The game has no
loop, so the room has no `tickRate`, and a move goes out as soon as its
call has run:

```ts
// room.ts
import { defineRoom } from "@irtio/room";
import { schema } from "./schema.js";

const LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]];

function winnerOf(cells: string[]): string {
  for (const [a, b, c] of LINES) if (cells[a!] && cells[a!] === cells[b!] && cells[a!] === cells[c!]) return cells[a!]!;
  return cells.every((m) => m) ? "draw" : "";
}

export default defineRoom({
  schema,
  onCreate({ room }) {
    room.state.turn = "x";
  },
  onJoin(conn, { room }) {
    const s = room.state;
    if (s.x === conn.player || s.o === conn.player) return;
    if (!s.x) s.x = conn.player;
    else if (!s.o) s.o = conn.player;
  },
  onMessage(message, { room, connection: conn }) {
    const m = message as { type?: unknown; text?: unknown } | null;
    if (m?.type !== "chat" || typeof m.text !== "string") return;
    room.broadcast({ type: "chat", from: conn.player, text: m.text.slice(0, 200) }, { except: conn });
  },
  calls: {
    play({ cell }, { room, connection }) {
      const s = room.state;
      const mover = s.turn === "x" ? s.x : s.o;
      if (s.winner || mover !== connection.player || s.cells[cell] !== "") throw new Error("not your move");
      // A json field is sent when it's assigned, so build a new array.
      s.cells = s.cells.map((m, i) => (i === cell ? s.turn : m));
      s.winner = winnerOf(s.cells);
      s.turn = s.turn === "x" ? "o" : "x";
      return s.cells[cell]!;
    },
  },
});
```

The client. There's no join event: connecting is joining, and the
client reads its seat from the state. Rooms named by the players need
`players.createRooms` on, which is the default, so the first connection
creates the room:

```ts
// client.ts
import { connect, IrtError } from "@irtio/client";
import { schema } from "./schema.js";

const room = await connect("https://rooms.irt.io/tic-tac-toe/kitchen-table", { schema });
const mark = room.state.x === room.player ? "x" : room.state.o === room.player ? "o" : "watching";
console.log("you are", mark);

room.addEventListener("update", () => console.log(room.state.cells?.join(""), room.state.turn, room.state.winner));
room.addEventListener("message", (e) => console.log("chat", e.data));

export async function play(cell: number) {
  try {
    await room.calls.play({ cell });
  } catch (e) {
    if (e instanceof IrtError) console.log(e.message);
    else throw e;
  }
}

export function chat(text: string) {
  room.send({ type: "chat", text });
}
```

A room ID anyone can guess is fine for a demo. For private tables, use
`createRoom(project, { joinCode: true })` and share the code; see
[Games without a backend](/docs/guides/no-backend). To turn the third player
away instead of letting them watch, create rooms with `maxPlayers: 2`,
and a third connection closes with 4003.

### Its tests

```ts
// room.test.ts
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import room from "./room.js";

test("players take turns, and the room refuses moves out of turn", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });
  expect(t.live.state).toMatchObject({ x: "alice", o: "bob", turn: "x" });

  expect(await t.settle(alice.client.calls.play({ cell: 4 }))).toBe("x");
  await expect(alice.client.calls.play({ cell: 0 })).rejects.toThrow("not your move");
  await expect(bob.client.calls.play({ cell: 4 })).rejects.toThrow("not your move");
  await expect(bob.client.calls.play({ cell: 9 })).rejects.toThrow("cell is 0 to 8");
  expect(bob.client.state.cells).toEqual(["", "", "", "", "x", "", "", "", ""]);
});

test("a player keeps their seat across a reconnect and a hibernation", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  await t.connect({ player: "bob" });
  alice.drop();
  await alice.reconnected();
  await t.connect({ player: "carol" });
  expect(t.live.state).toMatchObject({ x: "alice", o: "bob" });

  await t.hibernate();
  await t.connect({ player: "bob" });
  expect(t.live.state).toMatchObject({ x: "alice", o: "bob" });
});

test("chat goes to everyone else", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });
  alice.send({ type: "chat", text: "good luck" });
  await t.settle();
  bob.expectMessage({ type: "chat", from: "alice", text: "good luck" });
  expect(alice.messages).toEqual([]);
});
```

### Real-time games

Tic-tac-toe waits for the room, which suits turns. A game where players
move and jump in real time, with a `socket.on()` for each key that
changes the game at once and a `setInterval` loop that steps it and
emits the state, ports differently. Ported to messages and `onTick()`
as the concept map does for a turn-based game, each player sees their
own moves a round trip late.

Instead, keys become fields of the schema's input kind, which the
client sends each tick. The loop's step becomes a stepper, a module the room
and the client both import, which the room runs each tick with every
player's input, and the client runs ahead for its own player with
`room.predict()`, reconciling when the room's state arrives. Other
players are interpolated, or reckoned with their last input, and hits
and kills become predicted events. The
[Client prediction](/docs/client/guides/prediction) guide covers each
part, from writing the stepper to testing it, and the
[Input](/docs/client/guides/input) guide reads keys and gamepads into
the input.

## What has no direct equivalent

**Namespaces.** IRT has no namespaces. Separate parts of a product that
share nothing, such as a game and its admin tools, become separate
[projects](/docs/guides/concepts). Kinds of room within one game share one room
module, which tells them apart by a room ID prefix you choose, such as
`duel-` and `ffa-`.

**Cross-room messages and global broadcasts.** `io.emit()` to every socket,
`io.to(otherRoom).emit()` from a handler, `serverSideEmit()` and
`fetchSockets()` across rooms have no counterpart. IRT rooms don't message
each other, and a room's code sees only its own connections. Do it from
your backend: it lists rooms with `GET /projects/{p}/rooms`, sends any
room a request at `/projects/{p}/rooms/{id}/fetch/*`, which the room
answers in `fetch()`, and learns about joins and leaves
from [webhooks](/docs/http/webhooks). For something every player sees at once,
such as site-wide chat in a small game, every client can also hold a
connection to one shared room, up to its room size's connection limit.

**Emits at any rate.** Socket.IO sends every `emit()`. A room accepts
240 messages a second from each connection, calls included, and closes
one that sends more with close code 4005, after which the client
reconnects and resyncs. A client that emits its position or aim on
every animation frame passes that on a 360 Hz display. Make a value
sent every frame a [writable field](/docs/room/guides/ownership), whose
writes the client sends at most once per room tick, or the input of a
[stepper](/docs/client/guides/prediction), sampled once per tick.

**Acks from server to client.** The room can't call a client and wait
for its answer. Send a message, and have the client answer with a
message or a call.

**Many rooms per socket.** A Socket.IO socket can be in any number of
rooms and receive all their broadcasts over one connection. An IRT
connection is to one room. Hold a connection per room, or put the
channels into one room, such as one entity per channel with
[interest](/docs/room/guides/state-sync#interest) deciding who sees which.

**Arbitrary events and binary blobs as state.** Socket.IO sends whatever
you emit. IRT syncs state as typed entities, and messages are JSON or a
`Uint8Array`, at most 64 KB each. Big data, such as a map, goes in
`bytes` fields of chunk entities.

**Your own HTTP server.** A room can't share an Express app with the
socket server, and players' pages don't reach it over HTTP. Sort the
routes by who calls them:

- A route the game's page calls about its room, such as
  `POST /rooms/:id/rematch`, becomes a [call](/docs/room/guides/calls):
  `await room.calls.rematch()` over the connection the page already
  holds, answered by the room's handler with the player already known.
- A route your backend calls on a room, such as an admin tool or a
  payment webhook that grants a player an item, can become the room's
  [`fetch()`](/docs/room/room-definition/fetch) hook, which your backend
  reaches at `/projects/{p}/rooms/{id}/fetch/*` in the
  [HTTP API](/docs/http) with an API key.
- A route that touches no room stays on your backend.

Static files move to the project's [site](/docs/hosting/sites).

**Adapters and sticky sessions.** There's nothing to configure. The
router sends each connection to the room host running its room, wakes
hibernated rooms on connect, and many rooms share a room host.

## From raw WebSockets

A game server on raw WebSockets, such as `ws` or `websocket-server`,
ports as a Socket.IO server does, with a protocol of its own in place of
named events: each message type becomes a call, or a case of
`onMessage()`. What such a server built by hand takes more change:

- **Zones and areas of interest.** A server that splits the map into
  zones, lists each client the entities of the zones around it, and
  sends spawns and despawns as the player moves is [`grid()`](/docs/room/grid)
  interest. The client's entities appear and go with `onEnter()` and
  `onLeave()`, and its own zone bookkeeping goes.
- **Broadcasts that are an entity's state.** A message sent to everyone
  near an entity, such as an attack target, gear or a death, becomes a
  field of it, which reaches whoever sees it and later arrivals too.
  The client's `onChange()` says which fields changed. An event with no
  lasting value, such as a teleport, becomes a counter the room bumps
  each time.
- **The handshake.** A hello that sends what the player typed and
  answers with a welcome becomes `connect()`, then a call whose reply
  is the welcome. `onJoin()` runs before the client can send anything,
  so it can't take a name the player typed.
- **Rules the client decided.** Old servers often trust the client:
  "I hit it for 12", "this mob noticed me". Move each such rule into the
  room, and have the client send what the player did.

The example below has all four: a hero kind with a field for its attack
target and a counter of its teleports, a grid of zones, a `hello` call
whose reply is the welcome, and a teleport the room decides.

```ts
// zones/schema.ts
import { call, defineCalls, defineSchema, entity, string } from "@irtio/room";

export const Hero = entity(
  "hero",
  { player: "string", name: string(16), x: "u16", y: "u16", target: "u32", warps: "u16" },
  { key: "player" },
);

export const schema = defineSchema({
  entities: [Hero],
  calls: defineCalls({
    hello: call({ name: string(16) }).returns<{ x: number; y: number }>(),
  }),
});
```

```ts
// zones/room.ts
import { defineRoom, grid } from "@irtio/room";
import { Hero, schema } from "./schema.js";

export default defineRoom({
  tickRate: 10,
  schema,
  // Each player sees the heroes within 3 zones of 28 tiles of their own
  interest: grid({
    cellSize: 28,
    radius: 3,
    dims: "xy",
    around: (connection, { room }) => room.entities.get(Hero, connection.player),
  }),
  calls: {
    hello({ name }, { room, connection }) {
      const hero =
        room.entities.get(Hero, connection.player) ??
        room.entities.create(Hero, { player: connection.player, x: 40, y: 200 });
      hero.name = name;
      return { x: hero.x, y: hero.y };
    },
  },
  onMessage(message, { room, connection }) {
    const hero = room.entities.get(Hero, connection.player);
    if (!hero) return;
    if (message === "warp") {
      [hero.x, hero.y] = [40, 200];
      // A one-shot event: clients see the count change
      hero.warps = (hero.warps + 1) % 65536;
    }
  },
});
```

```ts
// zones/client.ts
import { connect } from "@irtio/client";
import { Hero, schema } from "./schema.js";

const room = await connect("hall", { schema });
room.entities.onEnter(Hero, (hero) => console.log("spawn", hero.name));
room.entities.onLeave(Hero, (hero) => console.log("despawn", hero.id));
room.entities.onChange(Hero, (hero, changed) => {
  if (changed.includes("warps")) console.log("teleport", hero.name, hero.x, hero.y);
  if (changed.includes("target")) console.log("attack", hero.name, hero.target);
});
const welcome = await room.calls.hello({ name: "Ada" });
console.log("welcome at", welcome.x, welcome.y);
addEventListener("keydown", (e) => {
  if (e.key === "t") room.send("warp");
});
```

## Checklist

1. Write `schema.ts`: each per-room object you kept in a `Map` becomes
   `state`, an entity kind, or private state for what one player alone
   should see. Import it from both the room and the client.
2. Move each `socket.on()` handler into `onMessage()`, or into a call if the
   client waited on an ack. Validate every field.
3. Delete every `emit()` of state; set entity fields instead. Keep emits
   of events, such as chat, as `room.send()` and `room.broadcast()`.
4. Replace `socket.id` with `conn.player` wherever you meant the player,
   such as seats and scores.
5. Replace `setInterval` loops with `tickRate` and `onTick()`. A room
   with no loop, like this one, leaves `tickRate` out. In a real-time
   game, the loop's step becomes a stepper the client predicts with; see
   [Real-time games](#real-time-games).
6. Replace the join event with `connect()`, and room choice with a room ID,
   `createRoom()`, `joinByCode()`, `listPublic()` or `quickJoin()`.
7. Move `io.use()` authentication to [player tokens](/docs/http/player-tokens)
   your backend signs, or allow guests, and anything that crosses rooms
   to your backend and the HTTP API.
8. Write tests with `@irtio/testing` for each message and call, a dropped
   connection (`drop()` and `reconnected()`), a crash (`t.host.crash()`)
   and a hibernation (`t.hibernate()`). The
   [Testing rooms](/docs/guides/testing) has a pattern for each.
9. Keep JavaScript you port as it is out of the typecheck until you
   type it. The `tsconfig.json` that `irt init` writes checks JavaScript
   in `src/` and `web/` as strictly as TypeScript (`checkJs` with
   `strict`), and `irt build` and `irt deploy` stop on its errors. Put
   `// @ts-nocheck` on the first line of each ported file, or set
   `checkJs` to `false`. An `exclude` doesn't help for a file other
   code imports, since TypeScript checks every file a checked one
   imports.
10. Run it with `npx irt dev`, check rooms in the
    [Dev tools](/docs/tools/dev-tools) inspector, then `npx irt deploy`.
