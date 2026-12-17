---
title: Spectators
description: Seat the first players to join and let everyone after them watch, guests included, from a link with the room's ID.
section: Room API
order: 13
---

A **spectator** is a player in a room who watches rather than plays:
they get the room's state as the players do, and the room refuses
their moves. A connection carries no spectator flag. Room code decides
who plays, such as the first two players to join, and every other
player watches. This guide builds a board game for two that anyone with
its link can watch. It assumes you know [Calls](/docs/room/guides/calls)
and the [Guests](/docs/guides/no-backend#guests) section of Games
without a backend.

## Seating the first players

The room keeps its seats by player ID in its state, which every client
gets and which survives hibernation. A seated player who reconnects, or
comes back after the room hibernated, is still in their seat:

```ts
// watch-schema.ts
import { call, defineCalls, defineSchema, entity, json, string } from "@irtio/client";

export const SEATS = 2;
export const Board = entity("board", { seats: json<string[]>([]), moves: json<string[]>([]) });
export const schema = defineSchema({
  state: Board,
  calls: defineCalls({ move: call({ move: string(8) }) }),
});
```

The room seats players as they join until the seats are taken. A move
is a call, and the room rejects one from anyone but the seated player
whose turn it is:

```ts
// watch-room.ts
import { CallRejected, defineRoom } from "@irtio/room";
import { SEATS, schema } from "./watch-schema.js";

export default defineRoom({
  schema,
  onJoin(connection, { room }) {
    const { seats } = room.state;
    if (seats.includes(connection.player) || seats.length === SEATS) return;
    room.state.seats = [...seats, connection.player];
    // With every seat taken, quickJoin() and listPublic() stop offering the room
    if (room.state.seats.length === SEATS) room.setPublic(false);
  },
  calls: {
    move({ move }, { room, connection }) {
      const { seats, moves } = room.state;
      if (!seats.includes(connection.player)) throw new CallRejected("spectators can't move");
      if (seats[moves.length % SEATS] !== connection.player) throw new CallRejected("it's not your turn");
      room.state.moves = [...moves, move];
    },
  },
});
```

Spectators are players like any other in the rest of the room: they're
in [`room.presence`](/docs/room/room/presence), so a player list shows
them, and they can send messages, such as chat, unless
[`onMessage()`](/docs/room/room-definition/onmessage) checks the seats
too. To keep what only the players may see from spectators, such as a
hand of cards, use restricted fields; see
[Restricted fields](/docs/room/guides/state-sync#restricted-fields).

Seats here are never given up, so a player who leaves for good keeps
theirs. A game that frees a seat does it in a call, such as a `stand`
call the player makes, or from [`onAlarm()`](/docs/room/room-definition/onalarm)
once the player has been away a while, and calls `room.setPublic(true)`
to offer the room again. Freeing seats in
[`onPlayerLeave()`](/docs/room/room-definition/onplayerleave) frees
them at every hibernation too, since it runs then for every player.

## Linking spectators to a room

A guest can watch: the room seats by order of joining, so a spectator
needs no player token and no `meta`. With `players.guests` on, which is
the default, anyone with the room's ID can connect to it. The page puts
the ID in its own URL, so the link in the address bar is the link to
share:

```ts
// watch-page.ts
import { connect, createRoom } from "@irtio/client";
import { schema } from "./watch-schema.js";

const PROJECT = "https://rooms.irt.io/my-game/";
const shared = new URLSearchParams(location.search).get("table");
// 2 players and up to 14 spectators: maxPlayers counts every connection
const id = shared ?? (await createRoom(PROJECT, { maxPlayers: 16 })).id;
const room = await connect(new URL(id, PROJECT), { schema, guest: "browser" });
history.replaceState(null, "", `?table=${room.id}`);

const playing = room.state.seats.includes(room.player);
console.log(playing ? `Invite someone to watch: ${location.href}` : "Watching");
```

`new URL(id, PROJECT)` builds the room's whole URL from the ID in the
link under the project URL, and escapes it, for `connect()`. Each tab is a
new guest by default, so a player who opens the link again in another
tab would watch their own game; `guest: "browser"` keeps one guest per
browser, so they're back in their seat.

A [join code](/docs/client/joinbycode) works as well as a link, for a
player who types it.

## Counting spectators

IRT counts connections, not seats, and spectators are connections:

- A room's `maxPlayers` is its connection limit, spectators included.
  Give a room for spectators enough for its players and its spectators,
  in [`createRoom()`](/docs/client/createroom), as the page does, or as
  its room type's `maxPlayers` in `irt.config.ts`, up to its room
  size's connection limit; see [Limits](/docs/hosting/limits). A
  connection past it is refused with 4003.
- A room made by a handoff from a lobby, a party or `room.handoff()`
  has its type's `maxPlayers`, so give the match's type one with room
  for spectators. For a type without `maxPlayers`, the room has just the
  number of players and bots handed off, and no room for spectators; see
  [Lobbies and parties](/docs/room/guides/lobbies).
- [`quickJoin()`](/docs/client/quickjoin) picks a public room by its
  connections, spectators included, and
  [`listPublic()`](/docs/client/listpublic) gives them as its
  `players`. Neither can leave spectators out, so take the room off both
  with [`room.setPublic(false)`](/docs/room/room/setpublic) once its
  seats are taken, as `onJoin()` does here. Spectators still connect by
  the room's ID.

## Testing

A test seats two players, then checks that a third player watches:

```ts
// watch.test.ts
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import table from "./watch-room.js";

test("the first two players play and everyone after them watches", async () => {
  const t = testRoom(table);
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });
  const carol = await t.connect({ player: "carol" });

  await t.settle(alice.client.calls.move({ move: "e4" }));
  await t.expectRejected(carol.client.calls.move({ move: "e5" }), "spectators can't move");
  await t.expectRejected(alice.client.calls.move({ move: "d4" }), "not your turn");
  await t.settle(bob.client.calls.move({ move: "e5" }));
  expect(t.live.state.moves).toEqual(["e4", "e5"]);
});
```

## Common mistakes

- **Taking a spectator's word for it.** A spectator flag the client
  sends, in a message or a call, is one a modified client sends too.
  Decide who plays in the room, from the seats.
- **A `maxPlayers` of the number of seats.** It's a connection limit,
  so the first spectator is refused with 4003.
- **Leaving a full room public.** `quickJoin()` keeps sending players
  to it while it has connections to spare, and they can only watch.
- **Freeing seats in `onPlayerLeave()`.** It runs for every player
  before the room hibernates, so the players come back to a game with
  no seats.
