---
title: Migrating from PartyKit
description: Port a PartyKit project, whose hosted platform shut down in October 2026, to IRT rooms, with a concept map, a chat and cursors server ported side by side, what has no equivalent and a checklist that ends in tests.
section: Guides
order: 13
---

PartyKit's hosted platform shut down on October 23, 2026, after deploys
stopped on October 16; its
[docs](https://docs.partykit.io/) say so on the home page, and its
[migration guide](https://docs.partykit.io/guides/migrate-to-partyserver/)
moves projects to PartyServer on your own Cloudflare account. This page
is for moving a PartyKit project to IRT instead.

The two have the same shape: a server class per room, rooms addressed
by an ID in the URL, any ID creating its room on first connect, and
rooms that unload while idle and come back when someone arrives. The
differences that take thought are that IRT syncs state for you, so a
room keeps its state in entities rather than in `room.storage` and
broadcasts, and that IRT rooms serve no public HTTP.

There is no compatibility layer. IRT doesn't run `Party.Server` classes
or speak PartySocket's protocol. You rewrite the server against
`@irtio/room` and the client against `@irtio/client`. The logic in
`onConnect()` and `onMessage()` carries over; most of the code that
loaded, saved and broadcast state goes.

## Concept map

| PartyKit | IRT |
|---|---|
| `class Server implements Party.Server`, as `main` in `partykit.json` | `export default defineRoom({...})` in a room module, as `rooms.default` in `irt.config.ts` |
| `parties` in `partykit.json`, one server class each | [Room types](/docs/tools/cli#room-types) in `irt.config.ts`'s `rooms`. Clients name one with `type` in `connect()` |
| `https://<project>.<user>.partykit.dev/parties/<party>/<room>` | The room URL, `https://rooms.irt.io/<project>/<room ID>`: the project URL then the room ID |
| `room.id` | `room.id` |
| `constructor(room)` and `onStart()` | `onCreate({ room })` once in a room's life, and `onWake(wake, { room })` each time it starts from room state. Derived data goes in the definition's `data`, rebuilt on every start |
| `onConnect(connection, ctx)` | `onJoin(connection, { room })`, which runs on every reconnect too |
| `onMessage(message, sender)` | `onMessage(message, { room, connection })`. A message is JSON or bytes, parsed for you: no `JSON.parse()` |
| `onClose(connection)` | `onLeave(connection, { room, left })` for each closed connection, and `onPlayerLeave(player, { room })` once the player is gone: 10 seconds after their last connection dropped, or at once after `client.close()` |
| `onError(connection, error)` | No hook. The client gets a [close code](/docs/client/errors) and reconnects when the code allows it |
| `onRequest(req)` | [`fetch(request, { room })`](/docs/room/room-definition/fetch), reached by your backend through the server API, not by browsers; see HTTP requests in [What has no direct equivalent](#what-has-no-direct-equivalent) |
| `onAlarm()` | [`onAlarm(alarm, { room })`](/docs/room/room-definition/onalarm), with alarms set by [`room.setAlarm(at, { name })`](/docs/room/room/setalarm). Alarms are named, so a room can keep several |
| `room.storage.get()`, `put()`, `delete()`, `list()` | Nothing to call. Entities, `room.state` and private state are the room's state: they're saved as they change and are there after every wake. See [Room state](/docs/room/guides/room-state) |
| `room.broadcast(msg, [sender.id])` | `room.broadcast(msg, { except: connection })`. State changes need no broadcast: clients get them as entity changes |
| `connection.send(msg)` | `room.send(connection, msg)` |
| `room.getConnections()`, `room.getConnection(id)` | `room.connections` |
| `connection.id`, set by PartySocket's `id` option or random | `connection.id` is per connection. `connection.player` is the player, from a [player token](/docs/http/player-tokens) or a guest ID kept per tab, the same across reconnects and reloads |
| `connection.setState()` and `connection.state` | `connection.data`, not saved, for the room's own use; [presence](/docs/room/guides/presence) for what other clients see of a player, such as a name or a status |
| `getConnectionTags()` and `room.getConnections(tag)` | Keep the tag in `connection.data` and filter `room.connections`, or send to whoever sees an entity with `room.broadcast(msg, { seeing })` |
| `options = { hibernate: true }` | [`sleep: { after }`](/docs/room/room-definition/sleep): the room hibernates with its players' connections held and wakes on their next message. A room whose players have all left hibernates on its own, with no option |
| `static onBeforeConnect()` that checks a token | Player tokens your backend signs, which the router checks before the room sees the connection; or guests, with no backend |
| `static onFetch()`, `serve` | Your page, on an [IRT site](/docs/hosting/sites) or any host; see [Hosting your page](/docs/hosting/pages) |
| `room.context.parties.other.get(id)` | No room-to-room requests. See Rooms talking to rooms in [What has no direct equivalent](#what-has-no-direct-equivalent) |
| `room.env` | `env` in every hook's context, the project's secrets, set with [`irt secrets`](/docs/tools/cli#irt-secrets) |
| `new PartySocket({ host, room })` | `connect(new URL(room, PROJECT), { schema })`, with the whole room URL. It reconnects by itself, as PartySocket does, and resolves once the client holds the room's state |
| PartySocket's `message` event | Entity callbacks, `room.entities.onEnter()`, `onChange()` and `onLeave()`, for state; the [`message` event](/docs/client/room-client/message-event) for messages the room sends |
| `usePartySocket()` | The short hooks on the [React](/docs/client/guides/engines/react) page |
| `npx partykit dev`, `npx partykit deploy` | `npx irt dev`, `npx irt deploy` |

## Porting a game

A chat room with cursors: each line is kept, up to the last 50, and a
new connection gets them; each player's pointer is drawn on the others'
screens; and an HTTP request reads the lines.

### In PartyKit

```ts nocheck
// src/server.ts (PartyKit)
import type * as Party from "partykit/server";

type Incoming = { type: "chat"; text: string } | { type: "cursor"; x: number; y: number };

export default class ChatServer implements Party.Server {
  readonly options = { hibernate: true };

  constructor(readonly room: Party.Room) {}

  async onConnect(conn: Party.Connection) {
    const lines = (await this.room.storage.get<string[]>("lines")) ?? [];
    conn.send(JSON.stringify({ type: "history", lines }));
  }

  async onMessage(message: string, sender: Party.Connection) {
    const msg = JSON.parse(message) as Incoming;
    if (msg.type === "chat") {
      const line = `${sender.id}: ${msg.text.slice(0, 200)}`;
      const lines = (await this.room.storage.get<string[]>("lines")) ?? [];
      await this.room.storage.put("lines", [...lines, line].slice(-50));
      this.room.broadcast(JSON.stringify({ type: "chat", line }));
    } else if (msg.type === "cursor") {
      this.room.broadcast(JSON.stringify({ type: "cursor", id: sender.id, x: msg.x, y: msg.y }), [sender.id]);
    }
  }

  onClose(conn: Party.Connection) {
    this.room.broadcast(JSON.stringify({ type: "gone", id: conn.id }));
  }

  async onRequest() {
    return Response.json((await this.room.storage.get<string[]>("lines")) ?? []);
  }
}
```

```ts nocheck
// client.ts (partysocket)
import PartySocket from "partysocket";

const ws = new PartySocket({ host: "chat.alice.partykit.dev", room: "lobby" });

ws.addEventListener("message", (e) => {
  const msg = JSON.parse(e.data);
  if (msg.type === "history") msg.lines.forEach(show);
  if (msg.type === "chat") show(msg.line);
  if (msg.type === "cursor") drawCursor(msg.id, msg.x, msg.y);
  if (msg.type === "gone") eraseCursor(msg.id);
});

addEventListener("pointermove", (e) => ws.send(JSON.stringify({ type: "cursor", x: e.clientX, y: e.clientY })));
ws.send(JSON.stringify({ type: "chat", text: "hello" }));
```

### In IRT

The schema module is shared by the room and its clients. A line is an
entity, numbered by a counter in the shared state, so a new client gets
the last 50 lines in the room's state and needs no history message. A
cursor is an entity its player owns, with `x` and `y` writable, so the
client sets them and the room sends them on; the room never handles a
cursor message:

```ts
// schema.ts
import { defineSchema, entity, string } from "@irtio/room";

export const Chat = entity("chat", { lines: "u32" });
export const Line = entity("line", { n: "u32", player: "string", text: string(200) });
export const Cursor = entity("cursor", { player: "string", x: "f32", y: "f32" }, { key: "player", writable: ["x", "y"] });

export const schema = defineSchema({ state: Chat, entities: [Line, Cursor] });
```

The room. `room.storage` and its `get()` and `put()` go: the lines are
entities, saved with the room. A chat room has no simulation, so it has
no `tickRate`, and what a hook changes goes out as soon as it returns.
`sleep` takes the place of `hibernate: true`, and `fetch()` the place of
`onRequest()`:

```ts
// room.ts
import { defineRoom } from "@irtio/room";
import { Cursor, Line, schema } from "./schema.js";

const KEEP = 50;
const clamp = (v: number) => Math.min(4000, Math.max(0, v));

export default defineRoom({
  schema,
  sleep: { after: 60_000 },
  onJoin(conn, { room }) {
    // A reconnecting player finds the cursor they had
    if (room.entities.get(Cursor, conn.player)) return;
    room.entities.create(Cursor, { player: conn.player }, { owner: conn.player });
  },
  writes: {
    cursor: (write) => ({
      ...(write.x === undefined ? {} : { x: clamp(write.x) }),
      ...(write.y === undefined ? {} : { y: clamp(write.y) }),
    }),
  },
  onMessage(message, { room, connection }) {
    const m = message as { type?: unknown; text?: unknown } | null;
    if (m?.type !== "chat" || typeof m.text !== "string") return;
    const n = ++room.state.lines;
    room.entities.create(Line, { n, player: connection.player, text: m.text.slice(0, 200) });
    for (const line of [...room.entities.all(Line)]) {
      if (line.n <= n - KEEP) room.entities.delete(line);
    }
  },
  onPlayerLeave(player, { room }) {
    const cursor = room.entities.get(Cursor, player);
    if (cursor) room.entities.delete(cursor);
  },
  fetch(_request, { room }) {
    const lines = [...room.entities.all(Line)].sort((a, b) => a.n - b.n);
    return Response.json(lines.map((l) => `${l.player}: ${l.text}`));
  },
});
```

The client. `PartySocket`'s `host` and `room` become one room URL, the
project URL followed by the room ID. The message switch splits into
entity callbacks, and `onEnter()` runs first for every line and cursor
already in the room, which is what the history message did:

```ts
// client.ts
import { connect } from "@irtio/client";
import { Cursor, Line, schema } from "./schema.js";

declare function show(player: string, text: string): void;
declare function drawCursor(player: string, x: number, y: number): void;
declare function eraseCursor(player: string): void;

// The project URL, which takes the place of PartyKit's host
const PROJECT = "https://rooms.irt.io/chat/";
const room = await connect(new URL("lobby", PROJECT), { schema });

room.entities.onEnter(Line, (line) => show(line.player, line.text));
room.entities.onEnter(Cursor, (c) => drawCursor(c.player, c.x, c.y));
room.entities.onChange(Cursor, (c) => drawCursor(c.player, c.x, c.y));
room.entities.onLeave(Cursor, (c) => eraseCursor(c.player));

addEventListener("pointermove", (e) => {
  for (const mine of room.entities.mine(Cursor)) {
    mine.x = e.clientX;
    mine.y = e.clientY;
  }
});
room.send({ type: "chat", text: "hello" });
```

A pointer moves many times a frame, but the client sends a writable
field at most once every 16 milliseconds in a room without ticks, so
there's no throttle to write. The client draws its own cursor where
it set it, and others' as they arrive.

A page that lists the lines in order sorts them by `n`.

### Its tests

`@irtio/testing` runs the room in the test, with clients that connect
to it, and hibernates and wakes it on demand:

```ts
// room.test.ts
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import room from "./room.js";
import { Cursor, Line } from "./schema.js";

test("a new connection gets the lines said before it came", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  alice.send({ type: "chat", text: "hello" });
  await t.settle();

  const bob = await t.connect({ player: "bob" });
  expect(bob.view(Line)).toMatchObject([{ n: 1, player: "alice", text: "hello" }]);
});

test("the room keeps the last 50 lines through a hibernation", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  for (let i = 1; i <= 60; i++) alice.send({ type: "chat", text: `line ${i}` });
  await t.settle();
  await alice.close();
  await t.hibernate();

  const bob = await t.connect({ player: "bob" });
  const lines = bob.view(Line);
  expect(lines).toHaveLength(50);
  expect(lines[0]).toMatchObject({ n: 11, text: "line 11" });
});

test("cursors stay on the page and leave with their player", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });
  const [cursor] = alice.mine(Cursor);
  cursor!.x = 120;
  await t.settle();
  expect(bob.view(Cursor).find((c) => c.player === "alice")).toMatchObject({ x: 120 });
  await alice.expectWriteRejected(cursor!, { x: -5 });

  await alice.close();
  await t.settle();
  expect(bob.view(Cursor).map((c) => c.player)).toEqual(["bob"]);
});

test("a request to the room reads its lines", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  alice.send({ type: "chat", text: "hello" });
  await t.settle();

  const res = await t.fetch("/");
  expect(await res.json()).toEqual(["alice: hello"]);
});
```

## What has no direct equivalent

**HTTP requests.** A PartyKit room answered HTTP at its own URL, from
browsers and from anything else. An IRT room's `fetch()` answers only
the [server API](/docs/http#room-requests), at
`/projects/{p}/rooms/{id}/fetch/*` with your API key, so it's for your
backend. A page that read a room over HTTP connects to the room, or
reads what the room publishes with [`view()`](/docs/room/room-definition/view),
which pages read without waking it.

**`room.storage` as a key-value store.** There are no keys to get and
put: room state is entities, the shared state and private state, which
the room reads and writes as objects and IRT saves. Data stored under a
key becomes an entity kind, a field of `room.state`, or private state
for data per player. Data that outlives a room, or is shared between
rooms, goes in [player data, collections and leaderboards](/docs/room/guides/player-data).
A room's state is capped by its size, 8 MB for `standard`, and an
entity at 61,376 bytes; see [Limits](/docs/hosting/limits).

**Rooms talking to rooms.** IRT rooms don't send each other requests,
as `room.context.parties` did. A room moves players to another room
with [`room.handoff()`](/docs/room/room/handoff), and reads another
room's [`view()`](/docs/room/room-definition/view) entry, which needs
no request to that room. Anything else goes through your backend.

**Yjs.** There's no `y-partykit` counterpart. A shared document becomes
entities, or a `bytes` field the room patches.

**Very large rooms.** A hibernating PartyKit room held up to 32,000
connections. An IRT room holds at most 512, in an `extra-large` room,
and 64 in a `standard` one. An audience that large becomes many rooms:
see [Spectators](/docs/room/guides/spectators) for one room's game
shown to many.

**Connection IDs chosen by the client.** PartySocket's `id` option let
a client pick its connection ID. In IRT a player is who their token
says, or a guest the router names, so a client can't claim another's
identity.

**Unvalidated messages.** A PartyKit room got strings and parsed them
itself. An IRT room gets parsed JSON, but nothing checks its shape:
check every field, as the room above does, or use
[calls](/docs/room/guides/calls), whose arguments the room checks
against declared field types.

## Moving the data

PartyKit's guide says the hosted platform deleted remaining projects
and their room storage when it shut down. If you exported a room's
storage before then, write it into a new room as it starts: create the
room from your backend with the server API, then send the export to its
`fetch()` with a route that creates the entities, and remove the route
once every room is imported.

## Checklist

1. Write `schema.ts`: each value the server kept in `room.storage` or
   broadcast to every client becomes an entity kind or a field of the
   shared state. Import it from both the room and the client.
2. Move `onConnect()` to `onJoin()`, and reuse what a reconnecting
   player already has.
3. Move `onMessage()`'s branches into the one `onMessage()` hook, without
   `JSON.parse()`, and check every field. Turn branches that answer the
   sender into [calls](/docs/room/guides/calls), and branches that set a
   player's own value, such as a cursor, into writable fields of an
   entity they own.
4. Drop the broadcasts that copied state to clients: entity changes reach
   them. Keep `room.broadcast()` for events, such as a sound.
5. Move `onClose()`'s cleanup to `onPlayerLeave()`, so a dropped network
   doesn't read as leaving.
6. Replace `options.hibernate` with `sleep`, keep deadlines in alarms set
   with `room.setAlarm()`, and rebuild derived data in the definition's
   `data` rather than in `onStart()`.
7. Move `onRequest()` to `fetch()` for your backend, or to `view()` for
   pages.
8. Move `onBeforeConnect()` auth to your backend as signed player
   tokens, or allow guests.
9. Replace `PartySocket` with `connect()`, and each message the client
   switched on with entity callbacks or the `message` event.
10. Write tests with `@irtio/testing` for joining, each message, a dropped
    connection, a crash (`t.host.crash()`) and a hibernation
    (`t.hibernate()`). [Testing rooms](/docs/guides/testing) has a
    pattern for each.
11. Run it with `npx irt dev`, check rooms in the inspector, then
    `npx irt deploy`.
