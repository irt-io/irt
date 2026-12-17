---
title: Migrating from Hathora
description: Port a web game from Hathora Cloud, which wound down its game hosting in 2026, to IRT rooms, with a concept map, a lobby and room game ported side by side, what has no equivalent and a checklist that ends in tests.
section: Guides
order: 14
---

Hathora wound down its game server hosting in 2026. In a
[joint announcement](https://www.gamespress.com/Nitrado-and-Hathora-collaborate-on-customer-transition-to-GameFabric)
dated March 4, 2026, Nitrado and Hathora said Hathora's customers would
be moved to Nitrado's GameFabric, and
`hathora.dev` now redirects there. GameFabric runs dedicated game server
builds, as Hathora did. This page is for a web game, whose server is
JavaScript or TypeScript and whose clients are browsers, moving to IRT
instead.

Hathora ran your server: a container image, started as processes in
the region you asked for, each holding some rooms. Your code listened
on a port, took connections and kept each room's state in memory, and
clients reached it through the host and port Hathora gave them. IRT
runs room code: a module that handles one room, which IRT starts,
places, saves and wakes. There's no container, port or process to
manage, and the room's state is synced to clients and saved for you.

There is no compatibility layer. IRT doesn't run container images, and
its rooms aren't reached at a host and port. You rewrite the server's
per-room logic against `@irtio/room` and the client against
`@irtio/client`. The game rules carry over; the code that accepted
sockets, found a connection's room, and kept and broadcast state goes.

## Concept map

The left column is in the terms of Hathora's last TypeScript SDK,
`@hathora/cloud-sdk-typescript` 2.25.

| Hathora | IRT |
|---|---|
| An application, its `appId` | A project, its [project URL](/docs/guides/concepts#rooms), such as `https://rooms.irt.io/tap-race/` |
| A build, a Docker image uploaded with `buildsV3` | `npx irt deploy`, which builds the room modules named in `irt.config.ts`; see [Builds and deploys](/docs/hosting/builds) |
| A deployment, with `containerPort`, `transportType` and `roomsPerProcess` | A [room type](/docs/tools/cli#room-types) in `irt.config.ts`, with a room `size` and `maxPlayers`. IRT decides how many rooms run together |
| A deployment's `env` | `env` in every hook's context, the project's secrets, set with [`irt secrets`](/docs/tools/cli#irt-secrets) |
| A process, `processesV3`, `createProcess()` to warm one up | Nothing to manage: room hosts run many rooms each, and a room starts on its first connection |
| Your server's socket handling, and a map from room ID to that room's state | `defineRoom({...})`: one module per room type, whose hooks run for one room. Each room's state is its own |
| A room, `roomsV2.createRoom({ region, roomConfig })` | [`createRoom(project, { meta })`](/docs/client/createroom) from a client, or `POST /projects/{p}/rooms` from your backend, which takes a `region`. Connecting to a room ID that doesn't exist also creates it |
| `roomConfig`, a string read back with `getRoomInfo()` | `meta`, any JSON up to 1 KB, which room code reads as [`room.meta`](/docs/room/room/meta). Fixed for the room's life |
| `updateRoomConfig()` | No counterpart for `meta`. A setting that changes goes in `room.state` |
| `getConnectionInfo()`, polled until `status` is `active`, then `exposedPort.host` and `port` | `connect(url)`, with the room URL that `createRoom()`, `joinByCode()` or `listPublic()` returns. It waits while the room starts |
| `transportType` `tcp`, `udp` or `tls` | WebTransport, or WebSocket where it isn't available, chosen by the client. `send()`'s `unreliable` option uses datagrams where there are any |
| A `region` such as `"Frankfurt"` | A room created by a client goes in the region nearest that client; your backend can name one. Clients never name a region when they connect |
| `destroyRoom()` | Nothing, usually: an empty room hibernates by itself, and `rooms.retention` decides when it's deleted. `DELETE /projects/{p}/rooms/{id}` from your backend deletes one at once, and [`room.hibernate()`](/docs/room/room/hibernate) from room code closes its connections |
| `suspendRoomV2Deprecated()`, `resumeRoom()` | [Hibernation](/docs/room/guides/hibernation), which IRT does when a room empties, and undoes when someone connects |
| `getActiveRoomsForProcess()` | Not needed: a hook's `room` is the room it runs for |
| A deployment's `idleTimeoutEnabled` | Hibernation: an idle room costs no room-hours |
| A lobby, `lobbiesV3.createLobby(security, { visibility, region, roomConfig })` | `createRoom(project, { public, joinCode, meta })`. An IRT room is its own lobby, with nothing wrapped around it |
| `visibility: "public"` | `public: true`: the room is on [`listPublic()`](/docs/client/listpublic) and quick join while it's active |
| `visibility: "private"` | `public: false`, the default, with a join code to share |
| `visibility: "local"` | Rooms under `npx irt dev`, at its own project URL |
| `shortCode`, `getLobbyInfoByShortCode()` | A [join code](/docs/client/joinbycode): `joinCode: true` for a random one, or `code` for one the game picks; `joinByCode(project, code)` returns the room URL |
| `listActivePublicLobbies(region)` | `listPublic(project)`, which lists every region's public rooms, each with `players`, `maxPlayers` and `meta` |
| `getLobbyInfoByRoomId()` | `GET /projects/{p}/rooms/{id}` from your backend |
| `authV1.loginAnonymous()` | Guests: `connect()` with no token joins as a guest, kept per tab |
| `authV1.loginNickname({ nickname })` | A guest, with the name in the player's [presence](/docs/room/guides/presence); or a `meta.name` claim in a token your backend signs |
| `authV1.loginGoogle({ idToken })` | Your backend checks the sign-in and signs a [player token](/docs/http/player-tokens) |
| The player token your server decoded from a client's first message | `connection.player` and `connection.meta`, checked by the router before the room sees the connection |
| `logsV1`, `metricsV1` | [`irt logs`](/docs/tools/cli#irt-logs---follow---since-time---room-id---level-level), [`irt stats`](/docs/tools/cli#irt-stats) and the dashboard's Stats tab |

## Porting a game

A tap race: a player hosts a race with a goal, from 5 to 100 taps;
others find it in the public list or by its code; and the first to
reach the goal wins.

### In Hathora

The client signs in with a nickname, creates a public lobby with the
goal in `roomConfig`, waits for the room to be active and connects to
the port Hathora exposed:

```ts nocheck
// client.ts (@hathora/cloud-sdk-typescript 2.25)
import { HathoraCloud } from "@hathora/cloud-sdk-typescript";

const hathora = new HathoraCloud({ appId: "app-af469a92-5b45-4565-b3c4-b79878de67d2" });
const { token } = await hathora.authV1.loginNickname({ nickname: "Alice" });

export async function host(goal: number) {
  const lobby = await hathora.lobbiesV3.createLobby(
    { playerAuth: token },
    { visibility: "public", region: "Frankfurt", roomConfig: JSON.stringify({ goal }) },
  );
  console.log("short code", lobby.shortCode);
  return play(lobby.roomId);
}

export async function browse() {
  for (const lobby of await hathora.lobbiesV3.listActivePublicLobbies()) console.log(lobby.roomId, lobby.roomConfig);
}

export async function joinCode(code: string) {
  return play((await hathora.lobbiesV3.getLobbyInfoByShortCode(code)).roomId);
}

async function play(roomId: string) {
  let info = await hathora.roomsV2.getConnectionInfo(roomId);
  while (info.status !== "active") {
    await new Promise((r) => setTimeout(r, 1000));
    info = await hathora.roomsV2.getConnectionInfo(roomId);
  }
  const { host, port } = info.exposedPort!;
  const ws = new WebSocket(`wss://${host}:${port}`);
  ws.onopen = () => ws.send(JSON.stringify({ token, roomId }));
  ws.onmessage = (e) => draw(JSON.parse(e.data));
  addEventListener("keydown", (e) => {
    if (e.key === " ") ws.send(JSON.stringify({ type: "tap" }));
  });
}
```

The server ran in the container. Each process held several rooms, so
it learned a connection's room from its first message, kept every
room's state in a map, read the goal from the room's config, and
destroyed the room when the last player left:

```ts nocheck
// server.ts (in the container Hathora ran)
import { HathoraCloud } from "@hathora/cloud-sdk-typescript";
import { WebSocketServer, type WebSocket } from "ws";

const hathora = new HathoraCloud({ appId: process.env.APP_ID, hathoraDevToken: process.env.DEV_TOKEN });

type Race = { goal: number; taps: Map<string, number>; sockets: Set<WebSocket>; winner?: string };
const races = new Map<string, Promise<Race>>();

function race(roomId: string) {
  if (!races.has(roomId)) {
    races.set(roomId, hathora.roomsV2.getRoomInfo(roomId).then((info) => {
      const { goal } = JSON.parse(info.roomConfig ?? "{}");
      return { goal: goal ?? 20, taps: new Map(), sockets: new Set() };
    }));
  }
  return races.get(roomId)!;
}

new WebSocketServer({ port: 4000 }).on("connection", (ws) => {
  ws.once("message", async (first) => {
    const { token, roomId } = JSON.parse(String(first));
    const player = playerFromToken(token); // the token's user ID, checked with the app's secret
    const r = await race(roomId);
    r.sockets.add(ws);
    r.taps.set(player, r.taps.get(player) ?? 0);
    const send = () => r.sockets.forEach((s) => s.send(JSON.stringify({ taps: [...r.taps], goal: r.goal, winner: r.winner })));
    send();

    ws.on("message", (raw) => {
      if (JSON.parse(String(raw)).type !== "tap" || r.winner) return;
      r.taps.set(player, r.taps.get(player)! + 1);
      if (r.taps.get(player)! >= r.goal) r.winner = player;
      send();
    });
    ws.on("close", () => {
      r.sockets.delete(ws);
      if (r.sockets.size > 0) return;
      races.delete(roomId);
      void hathora.roomsV2.destroyRoom(roomId);
    });
  });
});
```

### In IRT

The schema module is shared by the room and its clients. The goal and
the winner are the shared state; each racer is an entity keyed by their
player ID, so the room and its clients find a racer by player:

```ts
// schema.ts
import { defineSchema, entity } from "@irtio/room";

export const Race = entity("race", { goal: "u16", winner: "string" });
export const Racer = entity("racer", { player: "string", taps: "u16" }, { key: "player" });

export const schema = defineSchema({ state: Race, entities: [Racer] });
```

The room. It runs for one race, so there's no map of rooms, no first
message naming the room and no `sockets` set: `room.meta` is the race's
setup, the router has checked who the player is, and changes to the
state reach every client. The room needs no `tickRate`: nothing moves
between taps:

```ts
// room.ts
import { defineRoom } from "@irtio/room";
import { Racer, schema } from "./schema.js";

function goalOf(meta: unknown) {
  const goal = (meta as { goal?: unknown } | null)?.goal;
  return typeof goal === "number" && Number.isInteger(goal) && goal >= 5 && goal <= 100 ? goal : 20;
}

export default defineRoom({
  schema,
  onCreate({ room }) {
    room.state.goal = goalOf(room.meta);
  },
  onJoin(conn, { room }) {
    // A reconnecting player keeps their taps
    if (!room.entities.get(Racer, conn.player)) room.entities.create(Racer, { player: conn.player });
  },
  onMessage(message, { room, connection: conn }) {
    const m = message as { type?: unknown; name?: unknown } | null;
    if (m?.type === "name" && typeof m.name === "string") {
      room.presence.set(conn.player, { name: m.name.slice(0, 32) });
      return;
    }
    if (m?.type !== "tap" || room.state.winner) return;
    const racer = room.entities.get(Racer, conn.player);
    if (!racer) return;
    racer.taps += 1;
    if (racer.taps >= room.state.goal) {
      room.state.winner = conn.player;
      // A finished race leaves the public list
      room.setPublic(false);
    }
  },
  onPlayerLeave(player, { room }) {
    const racer = room.entities.get(Racer, player);
    if (racer && !room.state.winner) room.entities.delete(racer);
  },
});
```

The client. `createLobby()` becomes `createRoom()`, with the goal as
`meta`; `listActivePublicLobbies()` becomes `listPublic()`; and the
short code becomes a join code. Each returns a room URL for `connect()`,
which waits while the room starts, so there's no polling for its
status, and no host and port:

```ts
// client.ts
import { connect, createRoom, joinByCode, listPublic } from "@irtio/client";
import { Racer, schema } from "./schema.js";

declare function drawBar(player: string, taps: number, goal: number): void;

// The project URL, which takes the place of the appId
const PROJECT = "https://rooms.irt.io/tap-race/";

export async function host(goal: number) {
  const { url, joinCode } = await createRoom(PROJECT, { public: true, joinCode: true, meta: { goal }, maxPlayers: 8 });
  console.log("join code", joinCode);
  return play(url);
}

export async function browse() {
  for (const race of await listPublic(PROJECT)) console.log(race.url, race.players, race.maxPlayers, race.meta);
}

export async function joinCode(code: string) {
  return play(await joinByCode(PROJECT, code));
}

async function play(url: string) {
  const room = await connect(url, { schema });
  room.send({ type: "name", name: "Alice" });

  room.entities.onEnter(Racer, (r) => drawBar(r.player, r.taps, room.state.goal));
  room.entities.onChange(Racer, (r) => drawBar(r.player, r.taps, room.state.goal));
  room.addEventListener("update", () => {
    if (room.state.winner) console.log(room.state.winner, "won");
  });
  addEventListener("keydown", (e) => {
    if (e.key === " ") room.send({ type: "tap" });
  });
  return room;
}
```

To gather players before a race starts, rather than letting them join a
race in progress, declare a lobby room type in `irt.config.ts`: players
join it, mark themselves ready, and it hands them all off to a new race
room, with no room code; see [Lobbies and parties](/docs/room/guides/lobbies).

### Its tests

A test host stands in for the router, with the same `createRoom()`,
`joinByCode()` and `listPublic()` the client calls:

```ts
// room.test.ts
import { createTestHost, testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import room from "./room.js";
import { Racer } from "./schema.js";

test("a hosted race is listed with its goal, and found by its code", async () => {
  const host = createTestHost(room);
  const { id, joinCode } = await host.createRoom({ public: true, joinCode: true, meta: { goal: 5 } });
  await host.room(id).connect({ player: "alice" });

  expect(await host.listPublic()).toMatchObject([{ id, players: 1, meta: { goal: 5 } }]);
  expect(await host.joinByCode(joinCode!)).toContain(id);
  expect(host.room(id).live.state.goal).toBe(5);
});

test("the first to the goal wins, and the race leaves the list", async () => {
  const host = createTestHost(room);
  const { id } = await host.createRoom({ public: true, meta: { goal: 5 } });
  const alice = await host.room(id).connect({ player: "alice" });
  const bob = await host.room(id).connect({ player: "bob" });

  bob.send({ type: "tap" });
  await host.room(id).settle();
  for (let i = 0; i < 6; i++) alice.send({ type: "tap" });
  bob.send({ type: "tap" });
  await host.room(id).settle();

  expect(bob.client.state.winner).toBe("alice");
  expect(bob.view(Racer)).toMatchObject([{ player: "alice", taps: 5 }, { player: "bob", taps: 1 }]);
  expect(await host.listPublic()).toEqual([]);
});

test("a goal out of range falls back to 20", async () => {
  const host = createTestHost(room);
  const { id } = await host.createRoom({ meta: { goal: 5000 } });
  await host.room(id).connect({ player: "alice" });
  expect(host.room(id).live.state.goal).toBe(20);
});

test("a dropped player keeps their taps", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  alice.send({ type: "tap" });
  await t.settle();

  alice.drop();
  await alice.reconnected();
  expect(alice.view(Racer)).toMatchObject([{ player: "alice", taps: 1 }]);
});
```

## What has no direct equivalent

**Native server builds.** Hathora ran any container: a Unity, Unreal or
Godot headless server, or a server in Go, C# or Rust. IRT runs room
code in TypeScript or JavaScript only, and its client SDK is for
browsers and Node. A game whose server is an engine build, or whose
players use native clients, needs a host for dedicated server builds,
such as GameFabric.

**Your own ports and protocols.** A Hathora process listened on ports
you chose, over TCP, UDP or TLS, with a protocol of your own. IRT rooms
are reached only through the client SDK, over WebTransport or
WebSocket, with JSON or binary messages of up to 64 KB and state synced
by IRT.

**State in memory, shared across a process.** A Hathora server could
keep anything in memory for as long as the process ran, and share it
between the rooms of one process. An IRT room hibernates when it empties
and may wake in another room host, so only its room state comes back;
module variables are shared by whichever rooms run in one room host and
are lost when it restarts. Data shared between rooms goes in
[player data, collections and leaderboards](/docs/room/guides/player-data).
See [Where player data lives](/docs/room/guides/state-sync#where-player-data-lives).

**Choosing a region by name from the client.** A Hathora client passed
a region, such as `"Frankfurt"`, when it created a lobby. An IRT client
doesn't: its room goes in the region nearest it. A backend that knows
where a match's players are names a region when it creates the room
with the server API.

**Pre-warmed processes and GPUs.** There's nothing to pre-allocate: a
room starts on its first connection, waking included, and the client's
[`waking` event](/docs/client/room-client/waking-event) lets a page say
so. Rooms have no GPU.

**Large rooms.** A room holds at most 64 connections at the `standard`
size, 256 at `large` and 512 at `extra-large`, with a quarter of a
core, half a core and a core of CPU; see [Limits](/docs/hosting/limits).
A game whose rooms need more splits them, or keeps a dedicated server
host.

**Lobby rooms around a room.** A Hathora lobby wrapped a room with
visibility, a short code and config. In IRT those are the room's own:
`public`, its join code and `meta`, set when it's created. A lobby that
gathers players before a match is a lobby room type, which hands them
off to the match.

## Checklist

1. Write `irt.config.ts` with a room type for each deployment, and
   `schema.ts`: the state each room kept in memory becomes the shared
   state and entity kinds. Import the schema from both the room and the
   client.
2. Move the server's per-room logic into `defineRoom()`: the code that
   ran for a room's first player into `onCreate()`, for each player into
   `onJoin()`, and for each message into `onMessage()`. Check every
   field of every message.
3. Drop the socket handling: the map from room ID to state, the first
   message naming the room, the set of sockets and the broadcasts of
   state.
4. Move `roomConfig` to `meta`, and read it as `room.meta`. Check it
   too: a client chose it.
5. Replace `createLobby()` with `createRoom()`, `shortCode` with a join
   code and `joinByCode()`, and `listActivePublicLobbies()` with
   `listPublic()`. Replace `getConnectionInfo()` and the WebSocket with
   `connect()`.
6. Replace `loginAnonymous()` and `loginNickname()` with guests, and
   other sign-ins with player tokens your backend signs.
7. Drop `destroyRoom()`, and set `rooms.retention` for how long an
   empty room is kept. A room your backend must end at once is deleted
   with the server API.
8. Write tests with `@irtio/testing` for joining, each message, a dropped
   connection, a crash (`t.host.crash()`) and a hibernation
   (`t.hibernate()`). [Testing rooms](/docs/guides/testing) has a
   pattern for each.
9. Run it with `npx irt dev`, check rooms in the inspector, then
   `npx irt deploy`.
