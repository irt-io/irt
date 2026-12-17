---
title: Lobbies and parties
description: Gather players in a lobby declared in irt.config.ts, with ready and start rules, a countdown and bots, and hand them off to a room of another type; keep a party together across rooms; hand players off from your own room code; and walk them between the zones of a world.
section: Room API
order: 15
---

Most multiplayer games start with players gathering: friends with an
invite code, or strangers quick joining until there are enough. A
**lobby** does this without any room code. It's a
[room type](/docs/guides/concepts#rooms) that IRT runs from settings in
`irt.config.ts`: players join it, mark themselves ready, and when its
start rule holds it counts down and hands everyone off to a new room of
a type with room code. The router makes that room, holds a seat in it
for each player, and tells their clients, which connect by themselves. A failure, such as the project being at its
room limit, leaves everyone in the lobby with the reason.

## Declare a lobby

A lobby is a room type with `lobby` settings instead of a room module,
in `irt.config.ts`:

```ts
// irt.config.ts
import { defineConfig } from "@irtio/cli/config";

export default defineConfig({
  project: "space-race",
  rooms: {
    lobby: {
      lobby: {
        minPlayers: 2,
        maxPlayers: 4,
        start: "allReady",
        countdown: 5,
        to: { type: "match" },
        bots: { wait: 20, upTo: "min", behaviour: "racer" },
      },
    },
    party: {
      party: { maxPlayers: 4, start: "leader", to: { type: "match", quickJoin: true } },
    },
    match: { room: "src/match.ts", maxPlayers: 4 },
  },
});
```

A lobby or party type has its settings and, optionally, its own
`retention`. It runs no code of yours, so it has no room module, schema
or tick rate, and IRT picks its size from its `maxPlayers`.

| Lobby setting | Meaning |
|---|---|
| `maxPlayers` | The lobby's seats, 1 to 256, and at most the `to` type's `maxPlayers` or connection limit |
| `minPlayers` | The fewest people and bots the countdown starts with, 1 to `maxPlayers`. Default 1 |
| `start` | `"allReady"` (the default): every person is ready. `"leader"`: only the leader's `start`. `"full"`: a join, of a person or a bot, brings the lobby to `maxPlayers`. Under every rule the leader can also call `start` |
| `countdown` | Seconds from the start rule holding to the handoff, 0 to 60. Default 5 |
| `to` | `{ type }`, a room type of the build with room code: each handoff makes a new private room of it |
| `bots` | Optional: fill seats with bots; see [Bots](#bots) |

A lobby lets its players go at every handoff: their clients disconnect
from it once they're in the new room. A [party](#parties) keeps them.

`irt build` and `irt deploy` refuse a lobby whose `to.type` isn't a type
of the build with room code, whose `maxPlayers` is more than the target
seats, with `upTo: "min"` and `start: "full"`, or with bots running a
behaviour the target room doesn't declare. They also refuse any field
of a lobby or party type besides its settings and `retention`, such as
`size` or `maxPlayers`, and a type with more than one of `room`, `lobby`
and `party`.

A lobby or party is billed at the lobby price, listed on
[Pricing](/pricing), whatever its `maxPlayers`.

## What players see

A lobby goes through these phases:

```text
waiting -> countdown -> handing-off -> waiting
```

- **waiting**: people join and set ready. The countdown starts when the
  start rule holds, or the leader calls `start`, with at least
  `minPlayers` people and bots.
- **countdown**: ends after `countdown` seconds, or goes back to waiting
  when the lobby drops below `minPlayers`, or, under `allReady`, someone
  un-readies. The leader can cancel it, which clears every ready flag,
  so the countdown doesn't start again at once.
- **handing-off**: the lobby has asked the router for the room and takes
  no one new; a connection arriving now is refused with 4003. It ends
  with the router's answer, or after 15 seconds without one.

Then it's back at waiting with every ready flag cleared. A lobby's
people have moved on, so a public lobby is a standing place to
gather, not one room per game. A lobby that is still full after a
handoff, such as a `"full"` party, doesn't count down again until
someone joins it at `maxPlayers` or the leader calls `start`. A person
whose client couldn't reach the new room stays in the lobby as before,
and the next handoff takes them too.

The client SDK keeps the lobby's state in `client.lobby`, and marks
ready, starts and cancels with calls:

```ts
// web/lobby.ts
import { connect, type ReadyRoomClient } from "@irtio/client";
import { matchSchema, type Race } from "./schema.js";

const lobby = await connect("https://rooms.irt.io/my-game/public-lobby", { type: "lobby", targets: { match: matchSchema } });

lobby.addEventListener("lobby", ({ detail: state }) => {
  if (state.phase === "countdown") console.log(`starting at ${new Date(state.startsAt!)}`);
  if (state.failed) console.log("the last start failed:", state.failed);
});

lobby.addEventListener("handoff", ({ detail: handoff }) => {
  if (handoff.error) return console.log("couldn't join the match:", handoff.error.message);
  play(handoff.as(matchSchema));
});

await lobby.setLobbyReady(true);

declare function play(match: ReadyRoomClient<typeof Race>): void;
```

The match's schema is in a module of its own:

```ts
// web/schema.ts
import { defineSchema, entity } from "@irtio/client";

export const Race = entity("race", { lap: "u8" });
export const matchSchema = defineSchema({ state: Race });
```

`client.lobby` is `{ phase, ready, startsAt, min, max, failed }`:
`ready` lists the ready people, in the order they joined, then every
bot, which is always ready; `startsAt` is when the countdown ends, in
the room's wall-clock milliseconds, so compare it with
`client.serverTime()`; `failed` is why the last handoff failed, until the
next countdown: `players` (too few were still connected), `limit` (the
project is at `limits.maxRooms`, or too few were left once the lobby
left out people handed off into new or inactive rooms 3 times in the
last minute), `spending` or
`unavailable`. A lobby whose handoff names people moved too often hands
off again at once without them; they stay in the lobby for the next
round.

**Following a handoff.** When the router hands the player off, the
client connects to the new room itself, with the schema `targets` names
for its type, and once it holds the room's state it closes its
connection to the lobby, unless it's a party, and fires
`handoff`, whose `detail` has the new room's `room` ID, `url` and
`type`, and its `RoomClient`. Before closing it waits up to 3 seconds
for the replies to its calls in flight to the lobby. If it can't
connect, the `handoff` event carries the error and the client stays in
the lobby. The handoff's client is typed with `any`
kinds, since the type is known only at runtime: `handoff.as(schema)`
returns it typed for `schema`, and throws an `Error` when the room's
schema hash isn't `schema`'s, or the handoff's `IrtError` when it
failed. The router holds each player's seat for 10
seconds from when their client reaches it, through a wake. A token bound
to the lobby by its `room` claim is accepted at a room the lobby's
handoff created, for each person it brought there, so a reconnect later
works too.

## Lobby element

`<irt-lobby>`, from the [UI kit](/docs/client/ui-kit) at `@irtio/client/ui`,
shows an `<irt-invite>` for the code, share link and QR code, the
lobby's players with who is ready and who leads, a ready button, start
and cancel buttons for the leader, a "Make leader" button beside each
other connected player for the leader, the countdown, and why a handoff
failed. Give it the lobby's client, and take the new room's client from
its `handoff` event. Players find the lobby with the invite,
`el.invite`, or the [room browser](/docs/client/ui-kit#irt-room-browser),
and the kit's shared `--irt-*` properties theme it. The element goes in the page, with the
project URL in its `project` attribute, and a script gives it a client:

```html
<irt-lobby project="https://rooms.irt.io/my-game/" qr></irt-lobby>
```

```ts
// web/element.ts
import { RoomClient } from "@irtio/client";
import "@irtio/client/ui";
import { matchSchema } from "./schema.js";

const el = document.querySelector("irt-lobby")!;
el.invite.addEventListener("room-join", (e) => {
  el.client?.close();
  el.client = new RoomClient(e.detail.url, { type: "lobby", targets: { match: matchSchema } });
});
el.addEventListener("handoff", (e) => {
  if (e.detail.client) el.hidden = true;
});
```

The invite joins the room a share link names and fires `room-join`.
Setting `client` points the invite at the client's room, so a lobby
found another way, such as by `createRoom()` or quick join, has a share
link at once. A client can't read its room's join code, so to show the
code too, set `el.invite.code` after `client`. The start button shows to
the leader while the lobby waits, and the cancel button during the
countdown. Its text is in `labels`, as `LobbyLabels`, with
`countdown`'s `{n}` for the seconds left. It takes the kit's theme,
opens as a dialog with the `dialog` attribute, and its parts are listed
on the [UI kit](/docs/client/ui-kit#irt-lobby) page.

## Bots

With `bots`, the lobby fills empty seats so a game can start without
waiting for strangers:

- `wait` seconds after its first person joins, 20 by default, the lobby
  adds bots until people and bots reach `upTo`: `"min"`, the default,
  is `minPlayers`, and `"max"` is `maxPlayers`. It keeps them at that
  number, so each person who joins takes a bot's seat.
- A bot is in presence with a `bot:` ID and a name, never in voice, and
  always ready. In the lobby it only holds a seat.
- The handoff brings the bots along: the new room has them in
  `room.bots`, with the same IDs and names, running the `behaviour`
  named in the settings, before its `onCreate()` runs. See
  [Bots](/docs/room/guides/bots).
- After a handoff the lobby has no bots, since they went with the
  people, and the wait for new ones starts again. An empty lobby has no
  bots, and one that hibernates comes back with none.

## Parties

A **party** is a room type with `party` settings, usually private with
a join code. Its people keep their party connection while they play, so
the party keeps its leader, invite code and presence, and when they're
done with the match they're already back in the party's waiting phase,
ready for the next one. Nothing has to send them back: they never left.
The `party` type in [Declare a lobby](#declare-a-lobby) is one.

| Party setting | Meaning |
|---|---|
| `maxPlayers` | The party's seats, 1 to 256, and at most the `to` type's `maxPlayers` or connection limit |
| `minPlayers` | The fewest people the countdown starts with, 1 to `maxPlayers`. Default 1 |
| `start` | `"allReady"` (the default), `"leader"` or `"full"`, as for a lobby |
| `countdown` | Seconds from the start rule holding to the handoff, 0 to 60. Default 5 |
| `to` | `{ type, quickJoin? }`, a room type of the build with room code |

A party has no bots, and goes through the same phases as a lobby. Where
it takes its people depends on `to`:

- `to: { type }` takes the party to a new private room, as a lobby does.
- `to: { type, quickJoin: true }` takes it into a public room of that
  type whose `meta` matches the party's own `meta`, with space for
  everyone, the fullest first, as quick join picks; else a new public
  room with that `meta`. The router holds a seat for each person, so
  players quick joining at the same moment don't split the party.

A party is billed at the lobby price for every hour anyone is connected
to it, the time they spend in the match included.

## From your own room code

A room with room code and its own idea of a lobby, with team picks or a map
vote, asks the router for the same handoff with `room.handoff()`:

```ts
// src/hall.ts
import { defineRoom, HandoffFailed, isBot } from "@irtio/room";

export default defineRoom({
  async onMessage(message, { room }) {
    if ((message as { type?: string }).type !== "go") return;
    const people = [...room.presence].filter((p) => p.connected && !isBot(p.player));
    try {
      const { room: id } = await room.handoff({ players: people, to: { type: "match", meta: { map: "dunes" } }, stay: true });
      room.broadcast({ type: "started", room: id });
    } catch (e) {
      if (e instanceof HandoffFailed) room.broadcast({ type: "failed", reason: e.reason });
      else throw e;
    }
  },
});
```

It moves people connected to the calling room only, never bots, into a
room of a type of the live build: a new private one with `to.meta`,
with `quickJoin` a public one, or with `to.room` the room of that ID, as
in [A world of zones](#a-world-of-zones), and resolves once their
clients have been told. It rejects with `HandoffFailed`, whose `reason` is `players`,
`limit`, `spending`, `unavailable` or `invalid`, or with `to.room`,
`missing` or `full`, and nobody moves. A
handoff that creates a room, or quick joins one that isn't active
(hibernated, sleeping or waking), may move each person at most 3 times
a minute, and once such handoffs moved 30 people
from one client address in a minute, people from it wait, so a
matchmaking room can make matches as fast as players arrive; past
either, `limit` names who in `players`. A single handoff may move more
than 30 people from one address. A handoff into a room that's already
active counts apart, at most 60 times a minute for each person and not
by address, so it holds back only a room bouncing people around; past
it, too, `limit` names who in `players`.

A call can hand off its own caller and reply with where they're going.
Without `stay`, the client waits up to 3 seconds for the replies to its
calls in flight before it closes its connection to the old room, so
the call resolves, then `handoff` fires:

```ts
// src/matchmaker.ts
import { defineCalls, defineRoom, defineSchema } from "@irtio/room";

export const schema = defineSchema({
  calls: defineCalls<{ play(): { room: string } }>(),
});

export default defineRoom({
  schema,
  calls: {
    async play(_args, { room, connection }) {
      const { room: id } = await room.handoff({ players: [connection.player], to: { type: "match" } });
      return { room: id };
    },
  },
});
```

The room a handoff created has `room.from`, `{ lobby, players, bots }`,
before `onCreate()`: the room they came from and who it brought, with the
names and statuses they had there. It's `null` in a room no handoff
created, and in one a quick join or `to.room` reached.

Each person's connection in the next room has `connection.handoff`,
`{ from, data }`, in `onJoin()`: the room they came from, and whatever
`data` that room gave them in `players`, up to 4 KB of JSON each. A
lobby gives none.

## A world of zones

A world too big for one room splits into zones, each a room of its own
with a fixed ID, such as `town` and `forest`, that every player
shares. When a player walks off the edge of one, it hands them to the
next with `to.room`, and with `data` saying where they arrive:

```ts
// src/zone.ts
import { type Connection, defineRoom, defineSchema, entity, type RoomEntity } from "@irtio/room";

const Hero = entity("hero", { owner: "string", x: "f32", y: "f32" }, { key: "owner" });
export const schema = defineSchema({ entities: [Hero] });

/** Which zone lies past each edge of each zone. */
const exits: Record<string, { east?: string; west?: string }> = {
  town: { east: "forest" },
  forest: { west: "town" },
};
const WIDTH = 100;
/** How long a player handed on stays on their way out: longer than the next zone may take to wake. */
const LEAVING_FOR = 15_000;

type Arrival = { x: number; y: number };

export default defineRoom({
  schema,
  onJoin(connection, { room }) {
    let hero = room.entities.get(Hero, connection.player);
    if (!hero) {
      const arrival = connection.handoff?.data as Arrival | null | undefined;
      hero = room.entities.create(Hero, { owner: connection.player, x: arrival?.x ?? WIDTH / 2, y: arrival?.y ?? 0 });
    }
    connection.data.hero = hero;
  },
  async onMessage(message, { room, connection }) {
    const hero: RoomEntity<typeof Hero> = connection.data.hero;
    if (typeof message !== "number" || leaving(connection, room.now())) return;
    hero.x += message;
    const edge = hero.x >= WIDTH ? "east" : hero.x < 0 ? "west" : undefined;
    const next = edge && exits[room.id]?.[edge];
    hero.x = Math.min(Math.max(hero.x, 0), WIDTH - 1);
    if (!next) return;
    const data: Arrival = { x: edge === "east" ? 0 : WIDTH - 1, y: hero.y };
    connection.data.handingOff = true;
    try {
      await room.handoff({ players: [{ player: connection.player, data }], to: { type: "zone", room: next } });
      connection.data.leavingUntil = room.now() + LEAVING_FOR;
    } catch {
      // The player stays, and can walk on.
    } finally {
      connection.data.handingOff = false;
    }
  },
  onLeave(connection, { room }) {
    if (leaving(connection, room.now())) room.entities.delete(connection.data.hero);
  },
});

function leaving(connection: Connection, now: number): boolean {
  return connection.data.handingOff === true || (connection.data.leavingUntil ?? 0) > now;
}
```

The hero stays in the zone until the player's client has left it.
`handingOff`, while the handoff is under way, and then `leavingUntil`,
while the client goes to the next zone, keep a burst of moves from
handing the player off twice. The next zone may have to wake first,
which can take up to 10 seconds, so `leavingUntil` lasts 15. If the
next zone turns the client away, it stays connected here, and after
that the player can walk again. A player whose connection drops keeps
their hero in the zone they were in, for when they reconnect.

The arrival only places a hero the zone doesn't have yet. A zone whose
room restarts after a crash runs `onJoin()` again for each connection,
with the same arrival, and the hero it kept may have walked on since.

Rooms on irt.io run the newest room runtime, so `to.room` and `data`
work there whichever `@irtio/room` version built the game, though the
types of one before 5.6 don't have them. Under `irt dev` and in
`@irtio/testing`, they need 5.6 or later.

The zone the player walks into may be running, asleep, hibernated or
never made: a handoff with `to.room` joins it as it is, or creates it
as a private room of `to.type` the first time anyone goes there, as
connecting to its ID would, even when the project doesn't let clients
create rooms. A zone of another type than `to.type` fails the handoff
as `invalid`. Leave out `to.type` to join a room of whatever type it
is, or pass `create: false` to join only one that exists; either way a
room that doesn't exist fails the handoff as `missing`.

Things to know:

- **Walking into a running zone counts loosely.** A handoff into a
  room that's already active counts toward 60 a minute for each person
  moved. One that wakes or creates the zone counts apart, toward the 3
  a minute, so a player can't wander through more than 3 sleeping zones
  a minute.
- **`data` is only for the arrival.** The connection the handoff's
  seat lets in has it; a reconnect after a dropped connection doesn't.
  Keep what the zone needs in its own state as the player joins, as the
  hero above does. It comes as JSON, so an object's keys arrive sorted.
- **A full zone fails the handoff.** When the zone's connections and
  the seats held there leave no seat for each person, the handoff
  fails as `full` and the player stays where they are. The seat a
  handoff holds counts against the zone until the player's client
  connects. Give zones a `maxPlayers` that fits the world.
- **Tokens bound to a room.** A token whose `room` claim names the zone
  a player left is accepted in the next zone while the handoff's seat is
  held, 10 seconds, but not after. For a world, give players tokens
  without a `room` claim, so they can reconnect to any zone.
- **One room, one zone.** A zone's entities, private state and
  presence are its own. What a player keeps across the whole world,
  such as their inventory, belongs in
  [player data](/docs/room/guides/player-data) rather than in `data`.

On the client, a handoff connects to the next zone by itself, and the
client's `handoff` event gives the new room's client, as in
[What players see](#what-players-see).

## Testing

`@irtio/testing` runs lobbies and parties in process, on the same code
IRT runs them with. Give `createTestHost()` the lobby's type as
`irt.config.ts` declares it, and the target type in `types`:

```ts
// test/lobby.test.ts
import { defineRoom } from "@irtio/room";
import { createTestHost } from "@irtio/testing";
import { expect, it } from "vitest";

it("moves two ready players into a match", async () => {
  const host = createTestHost({ lobby: { minPlayers: 2, maxPlayers: 2, countdown: 0, to: { type: "match" } } }, {
    types: { match: defineRoom({}) },
  });
  const lobby = host.room("lobby");
  const [ada, bob] = [await lobby.connect({ player: "ada" }), await lobby.connect({ player: "bob" })];
  await ada.client.setLobbyReady(true);
  await bob.client.setLobbyReady(true);
  await lobby.settle();
  expect(ada.handoffs[0]?.room).toBe(bob.handoffs[0]?.room);
});
```
