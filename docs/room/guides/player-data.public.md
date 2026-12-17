---
title: Player data, collections and leaderboards
description: Keep a player's progress across rooms, store what players make, and rank players, from room code or the client, with no backend of your own.
section: Room API
order: 9
---

A room's state lasts as long as the room. Some data outlives every
room: a player's progress, the levels players build, a high score
table. IRT keeps it for you in the **data service**, the same from room
code, from a client and from the [server API](/docs/http):

- **Player data**: keys per player per project, each a JSON or bytes
  value of at most 64 KB with a version that goes up on every write. A
  player has at most 256 keys and 1 MB.
- **Collections**: named sets of **entries** you declare in
  `irt.config.ts`. An entry has an `id`, a value, flat `meta` you filter
  on, an optional `score` you sort on, an optional `owner`, a `version`,
  its `created` and `updated` times, and any [files](#files) room code
  keeps with it. A collection is the project's, or with a
  [scope](#scopes) each player's or each room's.
- **Leaderboards**: collections with leaderboard settings, holding one
  score per player per period, written by `submit`.

Data for one player in one room needs none of this: keep it in the
room's [private state](/docs/room/guides/room-state), which is room state.

## Declaring it

Declare which keys clients may write and the project's collections
under `settings.data` in `irt.config.ts`:

```ts
// irt.config.ts
import { defineConfig } from "@irtio/cli/config";

export default defineConfig({
  project: "my-game",
  rooms: { default: "src/room.ts" },
  settings: {
    data: {
      player: {
        clientWrite: ["settings"],
      },
      collections: {
        levels: { clientRead: true, clientWrite: "own", maxOwn: 50 },
        highscores: {
          clientRead: true,
          leaderboard: { order: "desc", keep: "best", periods: ["all", "week"] },
        },
      },
    },
  },
});
```

| Setting | Default | Meaning |
|---|---|---|
| `data.player.clientWrite` | none | The player data keys a client may write for its own player. A client always reads its own player's data. |
| `collections.<name>` | | Names are 1 to 32 of `a-z 0-9 _ -`, starting with a letter; at most 64 collections, or fewer on the account's [plan](/docs/hosting/plans) |
| `scope` | `"global"` | `"global"`, `"player"` or `"room"`: whose entries the collection holds; see [Scopes](#scopes) |
| `clientRead` | `false` | `true`: any client may get and list the entries, or read the board. `"own"`: a client gets and lists only the entries it owns; not on a leaderboard |
| `clientWrite` | none | `"own"`: a client may create entries and change and delete the ones it owns, or submit its own score |
| `maxOwn` | `100` | The most entries one player creates from clients, 1 to 10,000; global collections only |
| `files` | none | Up to 4 file fields, each `{ maxBytes? }`; see [Files](#files). Not on a leaderboard |
| `leaderboard.order` | `"desc"` | `"desc"` or `"asc"`; it also decides what the best score is |
| `leaderboard.keep` | `"best"` | `"best"`, `"latest"` or `"sum"` |
| `leaderboard.periods` | `["all"]` | Any of `"all"`, `"day"`, `"week"` and `"month"`, in UTC; weeks are ISO weeks from Monday |

Room code may do anything with any declared collection; the client
settings only limit clients. A board's `order` and `keep` can't change
once a live build declared it: declare a board under a new name for a
new rule. Nor can a collection's `scope`, even after a build dropped
it: declare a collection under a new name instead. A collection you
remove keeps its entries, unreachable, until you declare it again.

## From room code

This room loads a player's save when they join, and on finishing a
level saves their progress and submits their score:

```ts
// src/room.ts
import { DataError, defineRoom } from "@irtio/room";

interface Save {
  level: number;
  coins: number;
}

export default defineRoom({
  async onJoin(conn, { room }) {
    // Load once, then keep it in memory for the rest of the visit.
    const save = await room.playerData(conn.player).get<Save>("save");
    conn.data.save = save?.value ?? { level: 1, coins: 0 };
    conn.data.version = save?.version ?? 0;
  },
  async onMessage(message, { room, connection: conn }) {
    const m = message as { type?: string; score?: unknown };
    if (m.type === "level-done" && typeof m.score === "number") {
      const save: Save = { ...conn.data.save, level: conn.data.save.level + 1 };
      try {
        const { version } = await room.playerData(conn.player).set("save", save, { version: conn.data.version });
        conn.data.save = save;
        conn.data.version = version;
      } catch (e) {
        if (!(e instanceof DataError)) throw e;
        room.send(conn, { error: e.code });
      }
      await room.leaderboard("highscores").submit(conn.player, m.score, { meta: { level: save.level } });
    }
  },
});
```

`room.playerData(player)` has `get()`, `set()`, `increment()`,
`delete()`, `list()` and `refresh()`:

- `get(key)` resolves with `{ value, version }`, or `undefined` when the
  key has none. A value is any JSON or a `Uint8Array`.
- `set(key, value, { version?, once? })` resolves with `{ version }`. Without
  `version` the write is unconditional. With it, the write fails with
  `E_VERSION` unless the key has that version; `version: 0` means the key
  must have none.
- `increment(key, by, { once? })` adds to a number in one step, creating it at 0,
  and resolves with the new number. On a value that isn't a number it
  fails with `E_TYPE`.
- `delete(key, { version?, once? })` resolves with whether the key existed.
- `list()` gives every key with its value and version.

`room.collection(name)` has `get(id)`, `put({ id?, value, meta?, score?,
owner?, version?, once? })`, which resolves with `{ id, version }` and
makes up an ID when you give none, `list({ where?, owner?, order?,
limit?, after? })` and `delete(id, { version?, once? })`. `once` makes
a write safe to repeat; see
[Writes that may or may not have happened](#writes-that-may-or-may-not-have-happened). `put()` replaces the whole entry:
`meta`, `score` and `owner` left out become empty.

This helper publishes a level, then lists the newest ice levels and the
player's own:

```ts
// levels.ts
import type { Connection, Room } from "@irtio/room";

export async function publish(room: Room, conn: Connection, tiles: number[]) {
  const levels = room.collection("levels");
  const { id } = await levels.put({ value: { tiles }, meta: { theme: "ice", size: tiles.length }, owner: conn.player });
  const page = await levels.list({ where: { theme: "ice" }, order: "-created", limit: 20 });
  const mine = await levels.list({ owner: conn.player });
  return { id, newest: page.entries, count: mine.entries.length, more: page.next !== null };
}
```

The helpers on this page take a bare `Room`, which is the type of a
room with no schema. A room whose schema declares state or private
state isn't a bare `Room`, so in such a room type a helper's room as
`RoomOf<typeof schema>`, as the [Room](/docs/room/one-page#room)
section of the Room API on one page shows.

A list gives at most 100 entries a page, 20 by default, each **without
its value**, so a page stays small; `get()` fetches one value. Pass
`next` as `after` for the next page; it's `null` on the last. `where`
matches `meta` keys by equality, all of them; `order` is `score`,
`-score`, `created`, `-created` (the default), `updated` or `-updated`.

`room.leaderboard(name)` has `submit(player, score, { meta?, once? })`, which
applies the board's `keep` rule to the player's entry of every period at
once and resolves with what each keeps, `top({ period?, limit?, after?
})`, `around(player, { period?, count? })`, the player's rank and up
to `count` entries either side, or `undefined` when they have no entry,
and `delete(player, { once? })`, which deletes the player's entry in
every period and resolves with whether there was one.
A period is `"all"` (the default), `"day"`, `"week"` or `"month"` for
the current one, or a full name such as `"week:2026-W45"` for one of the
three before it, which are kept; older ones are deleted. Ranks go by
score, then by who reached it first.

To take a score off a board by hand, such as one a test against the
deployed project left, list the board with `irt leaderboards top
<board>`, which prints each entry's player ID, and delete it with `irt
leaderboards delete <board> <player ID>`; see
[`irt leaderboards`](/docs/tools/cli#irt-leaderboards). A backend does
the same through the [HTTP API](/docs/http#data) with
`{"op": "entry.delete", "collection": "<board>", "id": "<player ID>"}`.

## Caching in the room

Each room keeps what it read and wrote of player data and entries for 5
seconds: a `get()` within 5 seconds of the room's last read or write of
the same key or entry is answered from memory, with no call. So:

- A room always sees its own writes. After its own `put()`, the next
  `get()` of that entry is a call, since the data service sets the
  entry's times; the rest is cached for 5 seconds.
- Another writer's change, from another room, a client or your backend,
  shows within 5 seconds. Call `refresh()` on the player's data or the
  collection to drop what the room holds and read it again.
- `list()`, `top()` and `around()` are never cached; each is a call.

The cache is what keeps a `get()` in `onTick()` from reaching the limits,
but a hit doesn't extend it: a `get()` every tick still makes a call
every 5 seconds. Load what a player
needs in `onJoin()`, keep it in `conn.data` or private state, and write it
back when it changes, rather than calling `get()` every tick for data the
room is the only writer of. Don't call `list()` or `top()` per tick; call
them on an event, or every few seconds.

## Writing from a call

Each write is a call to the data service. A call handler or hook that
awaits one replies only once the data service has answered, so await a
write when the reply needs it: its new version, an ID it made up, or
telling the player it failed. Otherwise start the write without
awaiting it, and reply at once:

```ts
// go.ts
import { call, defineCalls, defineRoom, defineSchema, entity } from "@irtio/room";

const Board = entity("board", { moves: "u16" });
const schema = defineSchema({ state: Board, calls: defineCalls({ play: call({ point: "u16" }) }) });

export default defineRoom({
  schema,
  calls: {
    play({ point }, { room, connection }) {
      room.state.moves++;
      // The move stands whether or not the player's list of games catches up
      room
        .collection("games")
        .put({ id: `${room.id}.black`, value: { point }, owner: connection.player, meta: { moves: room.state.moves } })
        .catch((e: unknown) => console.error(`games list not updated: ${e}`));
    },
  },
});
```

Two things hold for every write room code starts:

- **Catch a write you don't await.** A rejection that nothing handles
  crashes the room host, which restarts the rooms on it.
- **A hibernation waits for writes.** A room that hibernates or goes to
  sleep waits up to 5 seconds for every data call its code started,
  awaited or not. A write still unanswered then fails with
  `E_UNAVAILABLE`, though the data service may have made it; see
  [Writes that may or may not have happened](#writes-that-may-or-may-not-have-happened).

## From a client

Clients use the same calls for the player they are, over the router's
HTTP API, with or without a room connection:

```ts
// client-data.ts
import { connect, dataClient } from "@irtio/client";

const data = dataClient("https://rooms.irt.io/my-game/");
await data.playerData.set("settings", { volume: 0.5 });
const best = await data.leaderboard("highscores").top({ period: "week", limit: 10 });
const me = await data.leaderboard("highscores").around({ count: 2 });

const room = await connect("https://rooms.irt.io/my-game/arena");
const levels = await room.collection("levels").list({ order: "-score" });
console.log(best.entries, me?.rank, levels.entries);
```

`client.playerData`, `client.collection(name)` and
`client.leaderboard(name)` on a connected `RoomClient` are the same as
`dataClient()`'s. A guest with no token gets one from `POST /v1/guest` on
its first call, kept where `connect()` keeps its guest token, so a guest
is one player across rooms and data calls. A player token from your
backend works too: pass `token`. A client may:

- Read its own player's data, and write only the keys in
  `data.player.clientWrite`.
- Get and list entries and read a board with `clientRead: true`, or
  get and list only the entries it owns with `clientRead: "own"`.
- With `clientWrite: "own"`, create entries, change and delete its own,
  and submit its own score. `owner` is always set to the client's
  player, whatever it sends, and `maxOwn` caps how many it creates.
- In a player-scoped collection, reach its own entries, and another
  player's under `clientRead: true` with `.of(player)`. Never a
  room-scoped one.

**Boards for anyone.** A start screen that shows a board before the
player joins anything needn't make a guest for it. With `players.guests`
on, `top()` and `around()` with a `player` work with no token, on boards
with `clientRead: true`. With guests off, turn on
`players.readLeaderboardsWithoutToken` for the same. `dataClient()` sends
them without one until it has a token. Those reads are metered like any
other and count toward the client address's 10 calls a second and the
project's 2000. An address gets 60 of them a minute for each project;
past that, the client gets a guest and reads with its token, or with
guests off the read rejects with `E_LIMIT`. Everything else, including
`around()` for the caller's own rank, still needs a token.

**A score a client submits can be faked**: any player can send any
number. Submit from room code, which decides the score, for any board
that matters.

## Writes that may or may not have happened

Every call has a 5-second deadline. When the data service can't be
reached in time, room code and clients get `E_UNAVAILABLE`; nothing is
queued. A write that timed out may or may not have been made. A room can
also wake after a host failure without the last 30 seconds of its room
state, while the data writes it made in them are kept. Either way, room
code may make a write again that already happened.

From room code, give each write a `once` key built from what happened,
and repeating it is safe. A write whose key the project used in the
last day doesn't run again, or in a room-scoped collection, whose key
the room used: it resolves as the first one did, without
counting as a write. The same key with different arguments fails with
`E_INVALID`. Every write takes it: `set()`, `increment()` and `delete()` on
player data, `put()` and `delete()` on a collection, and `submit()` on a
leaderboard. Keys are 1 to 64 characters of letters, digits, `_`, `.`,
`:` and `-`.

```ts
// reward.ts
import { DataError, type Room } from "@irtio/room";

// The match's ID was in room state since the match began, so a room that wakes after a host
// failure still knows it, and rewarding the match again adds nothing.
export async function reward(room: Room, matchId: string, winners: string[]): Promise<void> {
  for (const player of winners) {
    for (let attempt = 0; ; attempt++) {
      try {
        await room.playerData(player).increment("coins", 50, { once: `reward:${matchId}:${player}` });
        break;
      } catch (e) {
        if (e instanceof DataError && e.code === "E_UNAVAILABLE" && attempt < 3) continue;
        throw e;
      }
    }
  }
}
```

To pair a write with room state, keep what you're about to do in room
state first, such as the matches still to reward, then write with a
`once` key derived from it, then clear it. In `onWake()`, finish whatever
is still there. The key has to come from something in room state from
before the write, not from a counter the lost seconds could reset, or
the repeat gets a new key and runs again. A repeated `increment()`
resolves with the number the first one made, which may have changed
since; `get()` reads it now.

Clients can't use `once`, so a player can't take a room's key first.
Retry a client's write with `version`, which fails with `E_VERSION` if
it was made:

```ts
// retry.ts
import { DataError, type PlayerData } from "@irtio/room";

export async function saveOnce(data: PlayerData, value: unknown, version: number): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    try {
      return (await data.set("save", value, { version })).version;
    } catch (e) {
      if (!(e instanceof DataError)) throw e;
      if (e.code === "E_UNAVAILABLE" && attempt < 3) continue;
      if (e.code === "E_VERSION") {
        const now = await data.get("save");
        // Written by the try that timed out, or by another writer: compare before writing again.
        if (now && JSON.stringify(now.value) === JSON.stringify(value)) return now.version;
      }
      throw e;
    }
  }
}
```

## Who wrote an entry

Use `owner` for authorship, not `meta`. A client's writes always carry
its own player as `owner`, set by the data service, while `meta` is
whatever the writer sent, so a `meta.author` a client set proves
nothing. `list({ owner })` finds a player's entries, and deleting a
player through the server API deletes every entry they own.

With `clientWrite: "own"`, a client can tell that an ID is another
player's, since deleting or putting it fails with `E_FORBIDDEN`, even
under `clientRead: "own"`. Don't put secrets in the IDs of a collection
clients write.

## Each player's games

An async game needs each player's list of games in progress, across
rooms that are mostly hibernated. Keep it in a collection with
`clientRead: "own"`, one entry per seat that the game's room code
writes, owned by the seat's player:

```ts nocheck
// in irt.config.ts, under settings.data
collections: {
  games: { clientRead: "own" },
},
```

The game's room code records each seat:

```ts
// games.ts
import type { Room } from "@irtio/room";

// An entry ID is at most 64 of A-Z, a-z, 0-9, _ . : and -, and a player ID can be any 128 bytes,
// so the ID names the seat and owner names the player.
export async function recordSeat(room: Room, seat: number, player: string, status: "active" | "done", yourTurn: boolean) {
  // put replaces the whole entry, owner included: without owner the entry has none, and
  // vanishes from the player's list.
  await room.collection("games").put({ id: `${room.id}.${seat}`, value: null, owner: player, meta: { status, yourTurn } });
}
```

A client lists the games where it's the player's turn:

```ts
// my-games.ts
import { dataClient } from "@irtio/client";

const data = dataClient("https://rooms.irt.io/my-game/");
const mine = await data.collection("games").list({ where: { status: "active", yourTurn: true } });
console.log(mine.entries.map((e) => e.id));
```

Under `"own"`:

- A client's `list()` gives only its own entries, with or without
  `owner`; `owner` naming another player is `E_FORBIDDEN`. `where`,
  `order` and paging work as usual within its entries.
- A client's `get()` of an entry it doesn't own resolves with `undefined`,
  as a missing entry does.
- An entry with no owner is invisible to every client, including
  entries written while the collection was `clientRead: true`.
- Room code and the server API read every entry, as always.
- Pass `owner` on every `put()` from room code, since a `put()` without it
  takes the entry from its player.
- A list reads through all of the player's entries to sort them, so
  delete a game's entries when it ends, or once the player has seen the
  result, rather than keeping every finished game.

Metering is as for any read: a `list()` counts a read per 100 entries
returned, at least one, and a `get()` counts one even when it resolves
with `undefined`.

## Rooms' published views

Reading another room's state wakes it, and a page can't read it at all.
A room publishes what others need to see of it with
[`view()`](/docs/room/room-definition/view) instead: IRT writes what
`view()` returns as the room's entry, under its room ID, in the
collection the project flags for views, at most once a second as the
room changes and once more as it hibernates. Pages, backends and other rooms read it as any
collection, and nothing they read wakes a room or shows what `view()`
leaves out.

Flag one collection with `views: true` in `irt.config.ts`, and say who
reads it with `clientRead`. It takes nothing else, since only views
write it, and the dashboard can't set the flag, since rooms read it
from their build. This guide calls it `rooms`:

```ts nocheck
// in irt.config.ts, under settings.data
collections: {
  rooms: { views: true, clientRead: true },
},
```

Every room type of the project writes to that one collection, so put
the room's type in `meta` when a list should hold only one type. A view
runs on a change to state, entities or presence, not to `room.data`,
`setPublic()` or the time, so leave those out of it.

### A world of rooms

Each district of a world is a room, and a district's page draws the
edge rows of its four neighbours. The district's view holds its edges,
which the page reads with `get()`:

```ts
// district.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const District = entity("district", { tiles: "bytes", x: "i16", y: "i16" });
const schema = defineSchema({ state: District });

export default defineRoom({
  schema,
  view({ room }) {
    const tiles = room.state.tiles;
    const edges = { north: [...tiles.subarray(0, 4 * 48)], south: [...tiles.subarray(44 * 48)] };
    return { value: edges, meta: { type: "district", x: room.state.x, y: room.state.y, players: room.presence.size } };
  },
});
```

```ts
// neighbours.ts
import { dataClient } from "@irtio/client";

type Edges = { north: number[]; south: number[] };
const rooms = dataClient("https://rooms.irt.io/my-game/").collection("rooms");

// The world list is the views' meta, without their values.
const world = await rooms.list({ where: { type: "district" }, limit: 100 });
const north = await rooms.get<Edges>("d_0_1");
console.log(world.entries.map((e) => [e.id, e.meta.players]), north?.value.south);
```

### Each player's games, and open challenges

A correspondence game's room shows who plays it, whose turn it is and
whether it waits for an opponent. A player's games are the views
naming them; open challenges are the views still waiting:

```ts
// game.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Game = entity("game", { black: "string", white: "string", toMove: "string", size: "u8", over: "bool" });
const schema = defineSchema({ state: Game });

export default defineRoom({
  schema,
  view({ room }) {
    const { black, white, toMove, size, over } = room.state;
    if (over) return null;
    return { meta: { type: "game", black, white, toMove, size, open: white === "" } };
  },
});
```

```ts
// lobby.ts
import { dataClient } from "@irtio/client";

const data = dataClient("https://rooms.irt.io/my-game/");
const rooms = data.collection("rooms");
const me = await data.player();

const asBlack = await rooms.list({ where: { type: "game", black: me } });
const asWhite = await rooms.list({ where: { type: "game", white: me } });
const myTurn = [...asBlack.entries, ...asWhite.entries].filter((e) => e.meta.toMove === me);
const challenges = await rooms.list({ where: { type: "game", open: true }, order: "-updated" });
console.log(myTurn.map((e) => e.id), challenges.entries.map((e) => e.id));
```

With `clientRead: true` anyone may list anyone's games. For a list
only the player sees, keep a [`clientRead: "own"`](#each-players-games)
collection with an entry per seat.

### What a view costs

- Each write is a metered data write and counts toward the project's
  calls a second, 50 a second in each region on Hobby. A room whose view
  changes all the time writes once a second, so 50 such rooms use all of
  Hobby's. Show what changes less often than every tick, and leave out
  positions and timers. A write the data service refuses or doesn't
  answer is tried again later, waiting longer each time, up to a minute
  more.
- Entries count toward the project's global data, at most 64 KB of value
  and 1 KB of `meta` each, as [Limits](#limits) has it.
- A deleted room's entry is deleted too, each delete one write for the
  project. A room deleted for its retention has it deleted as it's
  deleted, up to about 90 rooms of a project each few minutes, and
  again about a day later: two writes. One deleted any other way,
  through the server API or by a `retention: "none"` room type as it
  empties, has it deleted about a day later, or once its replays and
  clips are gone. Return `null` from `view()` when a room is done, as
  `game.ts` does for a finished game, so its entry goes at once.

## Scopes

A collection's entries are the project's by default. `scope` gives each
player, or each room, entries of their own:

```ts
// irt.config.ts
import { defineConfig } from "@irtio/cli/config";

export default defineConfig({
  project: "my-game",
  rooms: { default: "src/room.ts" },
  settings: {
    data: {
      collections: {
        inventory: { scope: "player", clientRead: "own", clientWrite: "own" },
        chunks: { scope: "room" },
      },
    },
  },
});
```

- **`"global"`**, the default: one set of entries for the project, as
  in the rest of this guide.
- **`"player"`**: each player's own entries, such as an inventory.
  Room code names the player with
  [`of(player)`](/docs/room/collection/of), and the server API with a
  `player` field; a call without one fails with `E_INVALID`. A client
  reaches its own without `of()`, and another player's with it only
  under `clientRead: true`. An entry's `owner` is always its player,
  and deleting a player deletes their entries.
- **`"room"`**: each room's own entries, such as the chunks of a world
  too big for room state. Only the room writes them, and reads them
  with `room.collection(name)`; clients never reach them, so
  `clientRead`, `clientWrite` and `maxOwn` aren't allowed. Your backend
  reads any room's with a `room` field and can't write them. A room
  deleted and created again with the same ID starts with none. A
  deleted room's entries are deleted about a day after the room, or
  when a room is created again with its ID.

IDs are unique within a player's or room's entries, so every player
can have an entry `sword`, and `list()` lists one player's or one
room's. Pass no `owner` to a scoped collection's `put()` or `list()`,
and call `of()` only on a player-scoped one; both fail with
`E_INVALID`. Leaderboards are always global, and `maxOwn`
is for global collections only: a scoped collection's 1,000,000
entries are per player or per room.

This room keeps its world's chunks in the room-scoped `chunks` and each
player's items in the player-scoped `inventory`:

```ts
// world.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  async onMessage(message, { room, connection }) {
    const m = message as { type?: string; x?: number; y?: number; item?: string };
    if (m.type === "dig" && typeof m.x === "number" && typeof m.y === "number") {
      const chunks = room.collection("chunks");
      const id = `${m.x}:${m.y}`;
      const chunk = await chunks.get<number[]>(id);
      const tiles = chunk?.value ?? new Array<number>(256).fill(1);
      tiles[0] = 0;
      await chunks.put({ id, value: tiles, version: chunk?.version ?? 0 });
      room.send(connection, { type: "chunk", id, tiles });
    }
    if (m.type === "pick-up" && typeof m.item === "string") {
      const items = room.collection("inventory").of(connection.player);
      const held = await items.get<number>(m.item);
      await items.put({ id: m.item, value: (held?.value ?? 0) + 1 });
    }
  },
});
```

While a room moves between room hosts, a host that still runs it after
another has taken over can't write its entries: the old host's writes
fail with `E_FORBIDDEN`, so they never land on top of the new one's.

## Files

An entry can keep files too big for its 64 KB value, such as a level's
map or a replay of a player's best run, up to 32 MB each. Declare a
collection's file fields under `files`, each with an optional
`maxBytes`, 1 to 33,554,432, which is the default:

```ts
// irt.config.ts
import { defineConfig } from "@irtio/cli/config";

export default defineConfig({
  project: "my-game",
  rooms: { default: "src/room.ts" },
  settings: {
    data: {
      collections: {
        levels: { clientRead: true, files: { map: {}, thumbnail: { maxBytes: 65536 } } },
      },
    },
  },
});
```

Room code puts files with an entry as `Uint8Array`s in `put()`'s
`files`, and reads one back with its `bytes()`:

```ts
// maps.ts
import type { Room } from "@irtio/room";

export async function saveMap(room: Room, id: string, map: Uint8Array, thumbnail: Uint8Array) {
  const levels = room.collection("levels");
  await levels.put({ id, value: { name: id }, files: { map, thumbnail } });
}

export async function loadMap(room: Room, id: string): Promise<Uint8Array | undefined> {
  const level = await room.collection("levels").get(id);
  return level?.files?.map?.bytes();
}

export async function rename(room: Room, id: string, name: string) {
  const levels = room.collection("levels");
  const level = await levels.get(id);
  if (!level) return;
  // Without files, put() keeps the entry's files as they are.
  await levels.put({ id, value: { name }, version: level.version });
}

export async function newThumbnail(room: Room, id: string, thumbnail: Uint8Array) {
  const levels = room.collection("levels");
  const level = await levels.get(id);
  if (!level?.files?.map) return;
  // With files, put() names every file the entry keeps: pass a file back to keep it.
  await levels.put({ id, value: level.value, files: { map: level.files.map, thumbnail }, version: level.version });
}
```

- An entry's `files` has a `{ key, size, sha256 }` for each field
  with a file, `sha256` in lowercase hex, and is absent when it has
  none; `get()` and `list()` give it alike. In room code each also has
  `bytes()`, which reads the file and checks it against its size and
  SHA-256, and `url()`, which [hands it to players](#handing-a-file-to-players).
- `put()` with `files` names every file the entry has after it: a
  `Uint8Array` puts a new one, a file of the entry's from `get()` or
  `list()` keeps that one in its field, and a field left out has no
  file. `put()` without `files` keeps them all, so a write that only
  changes the value doesn't move any file.
- Only room code writes and reads files. Clients and the server API
  see an entry's `files` but can't read the bytes, unless room code
  hands a player a URL or the field is [public](#public-files), and a
  `put()` with `files` from either fails with `E_FORBIDDEN`.
- A file a `put()` replaced or dropped, or whose entry was deleted,
  can still be read for an hour, so a room holding the entry from
  before still finds it; after that `bytes()` fails with
  `E_NOT_FOUND`. Read the entry again for its current file.
- Each new file is a data call of its own, so a `put()` with two new
  files is three calls, and so are `bytes()` and `url()`. The room
  moves a file's bytes straight to and from storage, over its outbound
  network, so they count toward the 10 MB a second of
  [outbound calls](/docs/hosting/limits#outbound-calls-from-rooms) like
  any `fetch()`.

### Handing a file to players

A player's browser can download a file straight from storage, without
the room sending its bytes over the connection. The room gets a URL
with the file's `url()` and sends it, with the file's `size` and
`sha256`, in a message of its own; the client downloads it with
[`fetchFile()`](/docs/client/fetchfile), which checks the bytes against
them:

```ts
// room.ts
import { defineRoom } from "@irtio/room";

export default defineRoom({
  async onJoin(connection, { room }) {
    const level = await room.collection("levels").get("castle");
    const map = level?.files?.map;
    if (!map) return;
    // One data call; the URL works for 5 minutes.
    room.send(connection, { type: "map", file: await map.url({ expiresIn: 300 }) });
  },
});
```

```ts nocheck
// client.ts
import { connect, fetchFile } from "@irtio/client";

const room = await connect("https://rooms.irt.io/my-game/castle");
room.addEventListener("message", async ({ data: m }) => {
  if (m.type !== "map") return;
  const map = await fetchFile(m.file.url, m.file);
  drawMap(map);
});
```

- A URL is a bearer link: anyone holding it can read the file until
  it expires, whoever they are. Send it only to players who may see the
  file, and never put it in shared state such as entities or presence
  unless every player may.
- `url()` takes `expiresIn` in seconds, from 60 to 600, 60 by default,
  and gives `{ url, size, sha256, expiresAt }`, `expiresAt` in
  wall-clock milliseconds. The URL reads the file until `expiresAt`.
  For a file in its hour after a `put()` replaced or dropped it, the
  URL lasts no longer than that hour, so it can expire sooner than
  `expiresIn` asks. A player who joins or reconnects later needs
  a fresh one, so send it in `onJoin` rather than once.
- Each `url()` is one data call, counted against the room's 200 a
  second. A file that's gone fails with `E_NOT_FOUND`.
- Storage serves every file as `application/octet-stream`, to be
  downloaded rather than shown, so opening the URL in a tab saves it.
  To show an image, make a `Blob` of the bytes `fetchFile()` gives,
  with the type you know it has.
- `fetchFile()` rejects with a `DataError`: `E_NOT_FOUND` once the file
  is gone, and `E_UNAVAILABLE` when the download fails, the URL has
  expired, or the bytes don't match; ask the room for a fresh URL.

### Public files

A file field with `public: true` serves its files to anyone, at a URL
that doesn't expire, without the room: a level's thumbnail in a list of
levels, a run's share image, a player's avatar. Declare it on a global
or player collection:

```ts
// irt.config.ts
import { defineConfig } from "@irtio/cli/config";

export default defineConfig({
  project: "my-game",
  rooms: { default: "src/room.ts" },
  settings: {
    data: {
      collections: {
        levels: {
          clientRead: true,
          files: { map: {}, thumbnail: { maxBytes: 65536, public: true } },
        },
      },
    },
  },
});
```

Each file in a public field has a `publicUrl`, in room code, in a
client's reads and in the server API's, so a page shows thumbnails from
a list of entries with no room at all:

```ts
// level-list.ts
import { dataClient } from "@irtio/client";

const data = dataClient("https://rooms.irt.io/my-game/");
const page = await data.collection("levels").list({ order: "-created" });
for (const level of page.entries) {
  const img = document.createElement("img");
  img.src = level.files?.thumbnail?.publicUrl ?? "/no-thumbnail.png";
  img.alt = level.id;
  document.body.append(img);
}
```

- The URL is on your project's site,
  `https://<project>.irt-serve.com/_irt/files/<name>`, and names the
  file's bytes: a `put()` with a new file gives it a new URL, so pages
  showing the old one keep showing the old bytes until they read the
  entry again.
- A file is served from a cache at the edge, kept up to an hour there
  and 5 minutes in browsers. Room code never runs for it, and no data
  call of the room's is spent on it.
- Once the entry replaces or drops the file, or is deleted, or the field
  stops being public, the URL answers 404 within the hour, as the cache
  expires. Making a field public serves the files it already has.
- PNG, JPEG, GIF, WebP, AVIF and ICO files are served as images, by
  what their bytes are, so `<img>`, CSS, favicons and link previews show
  them. Anything else, SVG and HTML included, is served as
  `application/octet-stream` to download, so no file runs script on
  your site.
- Any page may show or read a public file: it's served with
  `Access-Control-Allow-Origin: *` and
  `Cross-Origin-Resource-Policy: cross-origin`, so it works on a
  cross-origin isolated page and in a canvas.
- Public files count toward the project's files in its home region like
  any other. Serving them costs nothing per download. Each time the
  cache fetches a file that's there, about once an hour in each place
  it's asked for, is one read; it isn't one of the account's monthly
  downloads.
- Public files stop, answering 503, while the project is over its
  stored data or files for 7 days or over its spending limit. More
  than 100 fetches a second answer 429.
- `irt dev` serves public files at the same path on its own address,
  without caching; listening on every interface, `publicUrl` names
  this machine's network address. A
  [self-hosted](/docs/tools/self-hosting) room host serves them under
  `IRT_PUBLIC_URL`. Under `@irtio/testing`, `publicUrl` is a local
  address nothing listens on; read the file with `bytes()`.

## Errors

Calls reject with `DataError`, whose `code` is one of:

| Code | When |
|---|---|
| `E_INVALID` | A malformed call, or one over a size limit |
| `E_FORBIDDEN` | The caller may not do it, such as a client writing a key not in `clientWrite`, or listing another player's entries under `clientRead: "own"` (a `get` of one resolves with `undefined`); a server write to a room-scoped collection; a room's write after another host took it over; `files` in a put from a client or your backend |
| `E_UNKNOWN` | The collection isn't declared in the live build, or it's the wrong kind for the call |
| `E_NOT_FOUND` | A file's `bytes()` over an hour after its entry replaced or dropped it |
| `E_VERSION` | `version` didn't match |
| `E_TYPE` | `increment()` on a value that isn't a number |
| `E_QUOTA` | Over a player's 256 keys or 1 MB, a collection's 1,000,000 entries, a player's or room's in a scoped one, `maxOwn`, or the project's global and player data or room data in a region, 10 MB each on Hobby, 1 MB on free usage, 1 GB on Indie and 5 GB on Pro, or its files in a region, 10 MB on Hobby, 1 MB on free usage, 20 GB on Indie and 40 GB on Pro; after 7 days over one, every call to that data but deletes, until it's back under. Also a file upload or download once the account has used its month of that kind under its plan's fair use, until the next UTC month |
| `E_LIMIT` | Over a rate limit |
| `E_SPENDING` | The project is over its spending limit, or out of credit |
| `E_UNAVAILABLE` | The data service couldn't be reached, storage refused or didn't take a file within 60 seconds, or a file read back not matching its size and SHA-256; a write may or may not have happened |

## Limits

| What | Limit |
|---|---|
| A value | 64 KB of JSON or bytes |
| A player | 256 keys, 1 MB |
| `meta` | 1 KB, flat strings, numbers and booleans |
| A file | 32 MB, or its field's `maxBytes`; 4 file fields a collection |
| A collection | 1,000,000 entries; in a scoped one, per player or per room |
| A project | On Hobby, 3 collections, 50 calls a second in each region, 10 MB of global and player data, 10 MB of room data and 10 MB of files in each region, or 1 MB each on [free usage](/docs/hosting/plans#free-usage); on Indie, 32 collections, 2000 calls a second in each region, 1 GB, 1 GB and 20 GB; on Pro, 64 collections, 4000 calls a second, 5 GB, 5 GB and 40 GB |
| A room | 200 calls a second, 64 at once |
| A client address, and a player | 10 calls a second |
| Guests minted per client address, for each project | 30 a minute |
| A request | 128 KB |

A guest's player data and player-scoped entries are deleted 90 days
after the guest last wrote either; a guest whose token is lost can't
get back to them. Entries a guest owns in a global collection, and
their scores, stay. Player data of your own player IDs is kept until
your backend deletes the player with `player.purge`, which it repeats
until `done`, as the [HTTP API](/docs/http#data) says. A project's bytes
are its values and its entries' `meta`; files count apart, from when
they're put until they're deleted, so a replaced file counts for
another hour. Calls are
metered and free within the limits; see
[Limits](/docs/hosting/limits#player-data-collections-and-leaderboards).

## Locally and in tests

`irt dev` and [self-hosted](/docs/tools/self-hosting) room hosts run the same
calls on SQLite, in `data.sqlite` in the data directory, `.irt/data` for
`irt dev`, with files under its `files` directory, and serve `POST /v1/data/{project}` and `POST /v1/guest` as
the router does. `@irtio/testing` keeps it in memory and lets a test seed
and read it:

```ts
// data.test.ts
import { createTestHost } from "@irtio/testing";
import { expect, test } from "vitest";
import room from "./src/room.js";

// The host doesn't read irt.config.ts: pass its default export as `config`, or the settings here.
test("a finished level is saved and scored", async () => {
  const host = createTestHost(room, {
    settings: { data: { collections: { highscores: { leaderboard: { periods: ["all", "week"] } } } } },
  });
  await host.playerData("ada").set("save", { level: 3, coins: 0 });
  const arena = host.room("arena");
  const ada = await arena.connect({ player: "ada" });
  ada.send({ type: "level-done", score: 1200 });
  await arena.settle();
  expect(await host.playerData("ada").get("save")).toMatchObject({ value: { level: 4 } });
  const top = await host.leaderboard("highscores").top({ period: "week" });
  expect(top.entries[0]).toMatchObject({ player: "ada", score: 1200 });
});
```
