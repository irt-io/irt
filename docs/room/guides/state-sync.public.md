---
title: State sync and interest
description: Declare entities, sync them as binary deltas, look them up by ID, and send each connection only the entities and fields it should see.
section: Room API
order: 3
---

All synced state is typed **entities** of kinds the room declares. Each
tick, every changed entity is encoded once as a binary delta, and each
connection gets the deltas of the entities it sees. With no interest
set, every connection sees every entity.

## Declaring kinds

A schema module declares the entity kinds, the shared state and the
private state, and the room and its clients both import it:

```ts
// schema.ts
import { defineSchema, entity } from "@irtio/room";

export const Player = entity(
  "player",
  { owner: "string", x: "f32", y: "f32", z: "f32", hp: "u8" },
  // Found by its owner's player ID; see Entity IDs and lookups
  { key: "owner" },
);

export const Chunk = entity("chunk", {
  cx: "i32",
  cy: "i32",
  cz: "i32",
  blocks: "bytes",
});

export const Match = entity("match", { round: "u16", phase: "string" });
export const Hand = entity("hand", { cards: "json" });

export const schema = defineSchema({
  state: Match,
  private: Hand,
  entities: [Player, Chunk],
});
```

`entity(name, fields)` takes a name matching `[A-Za-z_][A-Za-z0-9_]{0,63}`
and up to 255 fields. Field names `id`, `kind` and `patch` are reserved,
since entity objects have properties of those names; using one is a type
error at the `entity()` call, and an error when the module loads. Kind
names starting with `irt_` are reserved too: every schema ends with the
built-in `irt_presence` kind of [presence](/docs/room/guides/presence), so the
schema hash covers it the same way for every room.

| Type | Holds | Size |
|---|---|---|
| `bool` | `true` or `false` | 1 byte |
| `u8`, `u16`, `u32` | unsigned integers | 1, 2, 4 bytes |
| `i8`, `i16`, `i32` | signed integers | 1, 2, 4 bytes |
| `f32` | finite numbers, rounded with `Math.fround()` | 4 bytes |
| `f64` | finite numbers | 8 bytes |
| `angle` | an angle in radians, as an `f32`, which `interpolate()` turns the short way round | 4 bytes |
| `quat` | a rotation, read as a frozen `{ x, y, z, w }` and kept at length 1; a write takes any object with those numbers, such as a `THREE.Quaternion` | 16 bytes |
| `string` | UTF-8 text | at most 16 KB |
| `string(max)` | a `string` of at most `max` characters, counted as `value.length` counts them | at most 16 KB |
| `bytes` | `Uint8Array` | at most 48 KB |
| `json` | anything JSON can encode, replaced whole when set | at most 16 KB serialized |

An `f32` or `angle` field is rounded when it's set, in room code as on
clients, so it reads back as the nearest 32-bit float: after
`tank.power = 0.1`, `tank.power` is `0.10000000149011612`, and
`tank.power === 0.1` is `false`. Compare it with a number rounded the
same way, such as `tank.power >= Math.fround(target)`, or declare the
field `f64` if code compares it exactly with other numbers.

A `json` field declared as `"json"` reads as `unknown`. Declare it with
`json<T>(initial)` to give it a type and the value every new record
starts with, so room and client code reads it without casts or null
checks:

```ts
// scores.ts
import { defineSchema, entity, json } from "@irtio/room";

export const Match = entity("match", {
  round: "u16",
  scores: json<Record<string, number>>({}),
  winner: json<string>(),
});
export const schema = defineSchema({ state: Match });

export function addPoint(state: { scores: Record<string, number> }, player: string) {
  // Assign a new value: mutating the one the field holds in place sends nothing.
  state.scores = { ...state.scores, [player]: (state.scores[player] ?? 0) + 1 };
}
```

- **With an initial value,** the field is typed `T`, and every entity,
  shared state and private state created after the declaration starts
  with its own copy, so pushing to one entity's array never changes
  another's. The value must be JSON of at most 16 KB, a kind with every
  field at its initial value must fit in an entity, and the schema's
  `input` kind can't have one. Declaring an invalid one throws when the
  module loads.
- **Without one,** as `winner` in `scores.ts`, the field holds `null` until it's
  first set and is typed `T | null`, so reads must check.
  `json<T>()` is the string `"json"` at runtime, with the same schema
  hash as a field declared `"json"`; `json<T | null>(null)` is the same
  declaration.
- **The initial value is part of the schema hash,** so changing it is a
  schema change that clients of the old build see as 4004. It changes
  nothing already stored: a record that exists keeps the values it has.
  Adding an initial value to a field that had none leaves `null` in
  every stored record where the field was never set; write a migration
  that sets them if the game needs that. A field added to a kind wakes
  with its initial value.
- The type isn't checked when the field is set.

Each change to a `json` field sends its whole value to every connection
that sees the entity, however little of it changed, and setting a value
over 16 KB serialized throws a `RangeError`. So don't keep a list that
grows an item at a time, such as a game log, a chat history or a game's
moves, in one `json` field: each item sends every item before it again,
and the field stops taking items at 16 KB. Make each item an entity of
its own, which a connection is sent once, when it first sees it. Each
item counts toward the 16,384 entities a connection sees, and a full
update, as after a reconnect, sends every item again, so delete old
items from a list that would otherwise grow without end.

`string(max)` declares a string with a bound, such as a player's chosen
name:

```ts
// tags.ts
import { defineSchema, entity, string } from "@irtio/room";

export const Player = entity("player", { owner: "string", tag: string(16) }, { writable: ["tag"] });
export const schema = defineSchema({ entities: [Player] });
```

It counts characters as `value.length` and `<input maxlength="16">` do,
so an emoji outside the Basic Multilingual Plane counts as 2. The room
refuses and logs a longer value, like any value its field can't hold,
and on the owner's client setting one throws a `RangeError` naming the
field. The 16 KB of UTF-8 every string has still applies. The bound is part of the schema hash.

An entity with every field encoded must fit in 61,376 bytes (60 KB minus
64), so it can enter a view within one state update part. A write that
would make it bigger throws a `RangeError` naming the entity and field;
split large data across several entities, as chunks do.

`defineSchema({ state?, private?, entities? })` returns the room's
`Schema`. The order of `entities` is part of the schema hash: reordering
them is a schema change.

## Shared, private and entity state

| In room code | Who sees it | Kept by |
|---|---|---|
| `room.state` | every connection | the room |
| `room.private(conn)` | that connection's player only | player ID, so it survives reconnects |
| `room.entities` | connections whose interest includes it | entity ID |
| `room.entities` of a hidden kind | no connection | entity ID |

This room uses all three: a shared phase, a private hand per player,
and player and chunk entities:

```ts
// match-room.ts
import { defineRoom, type RoomEntity } from "@irtio/room";
import { Chunk, Player, schema } from "./schema.js";

export default defineRoom({
  tickRate: 20,
  schema,
  onCreate({ room }) {
    room.state.phase = "lobby";
    for (let cx = -2; cx <= 2; cx++) {
      room.entities.create(Chunk, { cx, cy: 0, cz: 0, blocks: new Uint8Array(32 * 32 * 32) });
    }
  },
  onJoin(conn, { room }) {
    // After a room host restart the player's entity is still there; see Where player data lives
    conn.data.player = room.entities.get(Player, conn.player) ?? room.entities.create(Player, { owner: conn.player, hp: 100 });
    room.private(conn).cards = ["ace", "king"];
  },
  onMessage(message, { room, connection: conn }) {
    const m = message as { dig?: [number, number] };
    if (!m.dig) return;
    const [cx, index] = m.dig;
    const chunk = [...room.entities.all(Chunk)].find((c) => c.cx === cx);
    if (!chunk || !Number.isInteger(index) || index < 0 || index >= 32 * 32 * 32) return;
    // A block edit sends three bytes and the offset, not the chunk.
    chunk.patch("blocks", index, new Uint8Array([0]));
    const player = conn.data.player as RoomEntity<typeof Player>;
    player.hp = Math.max(0, player.hp - 1);
  },
  onPlayerLeave(player, { room }) {
    const p = room.entities.get(Player, player);
    if (p) room.entities.delete(p);
  },
});
```

How writes are tracked:

- Setting a field records it; the delta goes out with the next state
  update: at the end of the tick, or in a room without ticks once the
  code that set it yields. There's no diff of the whole state.
- Within one update the last write to a field wins, and a replace after
  a patch wins.
- Setting a field to its current value records nothing. For `json`, a
  deep-equal value records nothing; mutating a `json` value in place
  records nothing until you set the field again.
- `entity.patch(field, offset, bytes)` writes into a `bytes` field and
  sends only the range. It grows the field when it writes past the end,
  filling the gap with zeros, so empty bytes is a fine starting value for
  data that's mostly blank, such as an all-air chunk.
- Read a `bytes` field from the entity again after a patch. A patch that
  grows it replaces the `Uint8Array`, so an array you held from before is
  the old, shorter one; on the client every change is a new array.
- Writes to `f32` fields go through `Math.fround()` in the room and on the
  client, so both hold the same number.
- A write of a value the field can't hold, such as `1.5` to a `u8` or
  `NaN` to an `f32`, is refused and logged with the line that wrote it,
  and the field keeps its value. The room keeps running.
- Writing a deleted entity throws.

## Where player data lives

A player's data can live in three places, and they last differently.
What decides it is when `onLeave()` and `onPlayerLeave()` run. `onLeave()`
runs when a connection closes, which includes a dropped network before
the client reconnects. `onPlayerLeave()` runs when the player's presence
ends: at once after its client's `room.close()`, or 10 seconds after its
last connection dropped with no new one. Both run before the room
hibernates, whatever the reason, and neither when a room host crashes.

| Data in | Leave and rejoin | Dropped network, reconnect | Room host crash | Hibernate and wake |
|---|---|---|---|---|
| An entity `onPlayerLeave()` deletes | lost | kept, within 10 s | kept, and `onJoin()` runs again | lost |
| An entity `onLeave()` deletes | lost | lost | kept, and `onJoin()` runs again | lost |
| An entity the room keeps | kept | kept | kept | kept |
| A [hidden entity](#hidden-entities) | kept | kept | kept | kept |
| `room.state`, such as a `json` map by player ID | kept | kept | kept | kept |
| `room.private(conn)` | kept for `privateRetention`, 24 hours by default | kept | kept | kept for `privateRetention` |
| `conn.data`, `room.data`, module variables | lost | lost | lost | lost |
| A presence status | kept for 10 s | kept for 10 s | lost | lost |

- **Entities** are the room's synced objects, seen through interest. A
  player's avatar is usually an entity created in `onJoin()` and deleted in
  `onPlayerLeave()`, so it's on screen while the player is in the room and
  survives a dropped network.
  Anything stored on it goes with it: don't keep a score there that
  should outlive a visit. An entity the player owns goes, when their
  presence ends, as its kind's `onOwnerLeave` says: back to the room by
  default, or deleted with `onOwnerLeave: "delete"`, which saves writing
  `onPlayerLeave()` for an avatar; see
  [Ownership](/docs/room/guides/ownership#when-the-owner-leaves).
- **`room.state`** is one entity every connection sees. Keep standings
  every player sees here, such as `scores: json<Record<string, number>>({})`
  keyed by player ID.
- **Private state** is kept by player ID and only that player sees it.
  It's created empty at a player's first join, comes back when they
  rejoin, and is dropped once the player has been away for the room's
  `privateRetention` of wall-clock time, hibernated time included: 24
  hours by default, so it can expire before the room does. A player
  connected when the room [slept](/docs/room/guides/hibernation#sleeping-rooms)
  counts as connected while it sleeps. Set
  `privateRetention` in `defineRoom()`, in milliseconds or `"forever"`,
  when players come back over days; see
  [Room state and the managed store](/docs/room/guides/room-state#whats-saved). Keep a player's own data
  here, such as a hand of cards or an inventory. Room code reaches any
  player's private state by player ID, `room.private("alice")`, connected
  or not; it's `undefined` for a player with none, and
  `room.private("alice", { create: true })` creates it.
  `room.privatePlayers()` lists the players that have it.
- **A rejoining player's first state is their last session's private
  state.** Their client gets it as it was when they left, before any
  async work in `onJoin()` has finished. A field that describes the
  session rather than the player, such as `loaded` set once a backend
  answers, still holds the old session's value. Reset such fields in
  `onJoin()` before it awaits anything: what `onJoin()` sets synchronously
  is in the player's first state update. Reset them in `onLeave()` too,
  which runs before every hibernation, so private state is never kept
  with them set.
- **Hidden entities** are entities no connection ever sees, such as a
  deck's order. They're room state like any entity; see
  [Hidden entities](#hidden-entities).
- **`conn.data`** is the room's own scratch space for one connection,
  such as a reference to its avatar entity. It isn't room state.
- **`room.data`** is the same for the whole room, for data derived from
  its entities, such as a lookup table. Module variables are shared by
  every room in the room host, so don't keep one room's data in them;
  see [Room data and module scope](/docs/room/one-page#room-data-and-module-scope).
- **[Presence](/docs/room/guides/presence)** is who's connected now: an
  entry per player with a name and a small status, which every
  connection sees. The runtime keeps it, and it isn't room state.

After a room host crash, the room wakes from its room state with every
entity as it was, clients reconnect and `onJoin()` runs for each of them
again, with no `onLeave()` before it. A room that creates an avatar in
`onJoin()` finds the one from before instead, as `match-room.ts` does:

```ts nocheck
conn.data.player = room.entities.get(Player, conn.player) ?? room.entities.create(Player, { owner: conn.player });
```

An avatar whose player doesn't come back after a crash stays in the
room, and in its room state, until room code deletes it. A room that
cares can delete, in `onTick()`, avatars whose owner has had no connection
for a few seconds. `onWake()` is too early: it runs before any client has
reconnected.

## Hidden entities

Some room state must reach no client at all: a deck's order, a puzzle's
answer, a bot's plan. `room.data` isn't room state, so it's gone after a
wake, and hiding an entity with `interest` is hard to get right: without
an interest every connection sees every entity, and an interest that
gives the entity `EVERYWHERE` or a key some connection subscribes to
shows it too. Declare the kind hidden instead:

```ts
// cards.ts
import { defineRoom, defineSchema, entity, json } from "@irtio/room";

export const Table = entity("table", { drawPile: "u8" });
export const Hand = entity("hand", { cards: json<string[]>([]) });
export const Deck = entity("deck", { order: json<string[]>([]) }, { hidden: true });
export const schema = defineSchema({ state: Table, private: Hand, entities: [Deck] });

function shuffled(cards: string[]): string[] {
  const out = [...cards];
  for (let i = out.length - 1; i > 0; i--) {
    const j = crypto.getRandomValues(new Uint32Array(1))[0]! % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export default defineRoom({
  schema,
  onCreate({ room }) {
    const deck = room.entities.create(Deck, { order: shuffled(["1a", "2a", "3a", "1b", "2b", "3b"]) });
    room.state.drawPile = deck.order.length;
  },
  onMessage(message, { room, connection: conn }) {
    if ((message as { type?: unknown }).type !== "draw") return;
    const deck = [...room.entities.all(Deck)][0]!;
    const [card, ...rest] = deck.order;
    if (card === undefined) return;
    deck.order = rest;
    const hand = room.private(conn);
    hand.cards = [...hand.cards, card];
    room.state.drawPile = rest.length;
  },
});
```

- A hidden entity is room state like any other: it's saved, restored
  on wake and kept across a room host crash, and hooks and calls read
  and write it through `room.entities`.
- Don't read hidden entities in a stepper. The client runs the same
  `step` to predict, on a world that never holds them, so a step that
  depends on them predicts something other than what the room does.
  The room's `world` is `room.entities`, so it does hold them; nothing
  stops a stepper reading them, and only the prediction's
  [drift](/docs/client/guides/prediction#drift) shows it.
- The room never sends it to a connection. It gets no interest keys, so
  `keysOf` isn't called for it, whatever `interest` is; voice's default
  rule doesn't see it; and creating, changing or deleting it sends
  nothing. The inspector in `irt dev` shows it, marked hidden, since
  it's for you and not for players.
- A hidden kind can't have writable fields, so no player can own one of
  its entities.
- The kind's declaration is in the schema, so it's in the client's
  bundle and the schema hash; its values never leave the room.

What the room sends is still yours to check. Data reaches clients in
other ways than entities:

- **What you copy out.** A card moved into a hand, `room.state`, a
  message, a call's reply or error, and presence all reach clients.
- **Entity IDs.** Automatic IDs count up for every entity, hidden ones
  included, so a gap between two IDs a client sees says how many
  entities were created in between. Give visible entities `{ id }` of
  your own where that matters.
- **Counts and timing.** A `drawPile` count, how long a reply takes, or
  which tick a change lands in can say what a hidden value is.

In a test with `@irtio/testing`, `client.view(Deck)` stays empty however
the game goes, and `room.stored()` shows the deck in room state.

## Entity IDs and lookups

Most things a game names already have a name: a player's ID, a door's ID
from a level file. Declare that field as the kind's **entity key**, and
the room and its clients find the entity by it, with no index of your
own:

```ts
// doors.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

export const Door = entity("door", { name: "string", open: "bool" }, { key: "name" });
export const schema = defineSchema({ entities: [Door] });

export default defineRoom({
  schema,
  onCreate({ room }) {
    for (const name of ["gate", "vault"]) room.entities.create(Door, { name });
  },
  onMessage(message, { room }) {
    const door = room.entities.get(Door, (message as { open?: string }).open ?? "");
    if (door) door.open = true;
  },
});
```

- The key is one of the kind's `string` fields, named by `key` in
  `entity()`. It's synced like any field and isn't in the schema hash.
  It can't be `writable` or `restricted`, and the shared state, private
  state and input kinds can't have one.
- `room.entities.get(kind, key)` finds the live entity with that key. On
  the client, `room.entities.get(kind, key)` finds it while it's in the
  client's view, and is undefined otherwise. Both are map lookups.
- `create()` throws when the key is missing or `""`, or when a live entity
  of the kind has it. Setting the key after that throws: it's fixed for
  the entity's life. Deleting the entity frees it for a new one.
- Keys are kept in room state, so lookups work the same after a wake or
  a room host crash. Room state with two live entities of a kind with one
  key, or one with an empty key, stops the room on wake; a migration
  that adds a key to a kind fills it in for the entities already there.

An entity's ID is assigned from 2 by default; ID 0 is the shared
state, which a stepper reads as `world.get(SHARED_ID)`, and ID 1 the
private state. Pass `{ id }` to choose
it, so the room and its clients can compute it: a chunk's ID from its
chunk coordinates, a tile's from its row and column. Then a stepper, a
hook or a client finds static data with `world.get(id)` instead of
searching. A stepper's world looks entities up by ID only. An explicit ID is at most `MAX_ENTITY_ID`, `0xFFEF_FFFF`; the IDs above it are kept for clients' [predicted spawns](/docs/client/guides/prediction#predicted-spawns).

```ts
// voxel-room.ts
import { defineRoom, defineStepper, type Entity, type RoomEntity, type World } from "@irtio/room";
import { Chunk, Player, schema } from "./schema.js";

const SIZE = 16;
const N = 8;

/** A chunk's entity ID, from its chunk coordinates; the world is N × N × N chunks. */
export const chunkId = (cx: number, cy: number, cz: number) => 2 + cx + cz * N + cy * N * N;

/** Where a block is in its chunk's `blocks`, for whole block coordinates from 0. */
const indexOf = (x: number, y: number, z: number) => (x % SIZE) + (z % SIZE) * SIZE + (y % SIZE) * SIZE * SIZE;

export function blockAt(world: World, x: number, y: number, z: number): number {
  const bx = Math.floor(x);
  const by = Math.floor(y);
  const bz = Math.floor(z);
  if (Math.min(bx, by, bz) < 0 || Math.max(bx, by, bz) >= N * SIZE) return 0;
  const chunk = world.get(chunkId(Math.floor(bx / SIZE), Math.floor(by / SIZE), Math.floor(bz / SIZE)));
  // Blocks start empty above the ground; reading past the end gives air.
  return (chunk as Entity<typeof Chunk> | undefined)?.blocks[indexOf(bx, by, bz)] ?? 0;
}

export const fall = defineStepper<{ jump: boolean }>({
  step(world, inputs, dt) {
    for (const p of world.all(Player)) {
      if (blockAt(world, p.x, p.y - 0.01, p.z) === 0) p.y -= 10 * dt;
      else if (inputs.get(p.owner)?.jump) p.y += 1;
    }
  },
});

export default defineRoom({
  tickRate: 20,
  schema,
  stepper: fall,
  onCreate({ room }) {
    for (let cy = 0; cy < N; cy++) {
      for (let cz = 0; cz < N; cz++) {
        for (let cx = 0; cx < N; cx++) {
          const blocks = cy === 0 ? new Uint8Array(SIZE ** 3).fill(1) : new Uint8Array(0);
          room.entities.create(Chunk, { cx, cy, cz, blocks }, { id: chunkId(cx, cy, cz) });
        }
      }
    }
  },
  onJoin(conn, { room }) {
    conn.data.player = room.entities.get(Player, conn.player) ?? room.entities.create(Player, { owner: conn.player, x: 8, y: 20, z: 8 });
  },
  onMessage(message, { room, connection: conn }) {
    const m = message as { place?: [number, number, number] };
    if (!m.place || !m.place.every((v) => Number.isInteger(v) && v >= 0 && v < N * SIZE)) return;
    const [x, y, z] = m.place;
    const chunk = room.entities.get(chunkId(Math.floor(x / SIZE), Math.floor(y / SIZE), Math.floor(z / SIZE)));
    // Grows an empty chunk's blocks as far as this block.
    (chunk as RoomEntity<typeof Chunk>).patch("blocks", indexOf(x, y, z), new Uint8Array([1]));
  },
});
```

- An explicit ID is an integer from 2 that no live entity has; `create()`
  throws otherwise, naming the entity that has it. A deleted entity's ID
  can be used again, even in the same tick.
- Automatic IDs are always above the highest ID the room has used, so
  they never take an explicit one. An explicit ID can still meet an
  automatic one created earlier, so create the entities with computed
  IDs first, in `onCreate()`, as this room does.
- IDs are kept in room state, so they're the same after a wake.

What lookups cost, in a stepper or anywhere else:

- `world.get(id)` is one map lookup, in the room and on the client.
- `world.all(kind)` visits every entity of that kind each time it's
  called: in the room, every one the room has; on the client, every one
  the client sees. A stepper runs every tick in the room, and on the
  client again for each input it replays, so a stepper that searches
  `all(Chunk)` for each player does chunks × players work every time.
  Loop over the few entities that move with `all()`, and reach static data
  by ID.

## Interest

A connection sees an entity when they share an **interest key**. Keys
are strings or numbers your room assigns. An interest is an object of
these functions:

```ts nocheck
interface Interest<R = Room> {
  // One function, or one for each entity kind by kind name
  keysOf:
    | ((entity: RoomEntity, context: HookContext<R>) => Iterable<InterestKey>)
    | { [kind: string]: (entity: RoomEntity<Kind>, context: HookContext<R>) => Iterable<InterestKey> };
  subscriptionsOf(connection: Connection, context: HookContext<R>): Iterable<InterestKey>;
  sees?(connection: Connection, entity: RoomEntity, context: HookContext<R>): boolean;
  limit?: { max: number; priority(connection: Connection, entity: RoomEntity, context: HookContext<R>): number };
}
```

Each function takes what it's asked about first and the hook context
last, as hooks do, so a rule can read the room's own state from
`context.room`, such as a player's block list. At the end of each tick the room calls `keysOf` for entities that
changed and `subscriptionsOf` for every connection. An entity that newly
shares a key with a connection enters its view with all its fields; one
that no longer shares any leaves it. `sees`, when given, narrows that
further: it runs each tick for every connection and entity that share a
key, and the connection sees the entity only when it returns `true`.
`limit` applies last.

`keysOf` is one function for every entity, or an object with a function
for each entity kind, by its name. Each function gets entities of its
kind, with their fields typed, so `{ unit: (unit) => [unit.team] }`
needs no cast. An entity of a kind the object leaves out has no keys, so
only its owner's connections see it. `defineRoom()` throws for a name
that isn't one of the schema's entity kinds.

### Grids

`grid()` makes the keys from positions, so entities near a connection
are the ones it sees:

```ts nocheck
function grid(opts: {
  cellSize: number;
  dims: "xy" | "xz" | "xyz";
  position?: (entity: RoomEntity, context: HookContext) => [x: number, y: number, z?: number] | undefined;
  around(connection: Connection, context: HookContext): RoomEntity | [x: number, y: number, z?: number] | undefined;
  prefix?: string;
  kinds?: Kind[];
} & ({ range: number } | { radius: number })): InterestPart;

type InterestPart = Pick<Interest, "subscriptionsOf" | "sees"> & {
  keysOf(entity: RoomEntity, context: HookContext): Iterable<InterestKey>;
};
```

- An entity's key is the cell at `position(entity)`; by default its `x`,
  `y` and `z` fields. `dims` picks the axes: `"xz"` for a 3D world split
  on the ground plane.
- `position` and `around` return `[x, y, z]` whatever `dims` is, and the
  grid reads only the axes `dims` names. With `"xz"` it reads elements 0
  and 2, so return `[x, 0, z]` or the real height.
- When `around` returns an entity, the grid places it with `position`
  too. A `position` written for chunk fields gives a player no position,
  and its connection then subscribes only to `EVERYWHERE`; have `around`
  return the player's point, `[p.x, p.y, p.z]`, or make `position`
  handle both kinds.
- `kinds` limits the grid to entities of those kinds: others get no key
  from it, rather than `EVERYWHERE`, and its `sees` lets them through.
- `prefix` starts every key the grid gives, `EVERYWHERE` included, so
  `grid({ ..., prefix: "p:" })` gives `"p:3,-1"` and `"p:*"`.
- The key format is `cellKey(...cell)`: the cell coordinates joined by
  commas, such as `"3,-1"` or `"3,-1,0"`, where a cell coordinate is
  `Math.floor(position / cellSize)`.
- Entities with no position on those axes get `EVERYWHERE` (`"*"`),
  which every connection subscribes to, so every connection sees them.
- While `around(connection)` returns `undefined`, the connection
  subscribes only to `EVERYWHERE`.

Give the grid either a `range` or a `radius`:

- **`range`**, in world units: a connection sees the entities within
  that straight-line distance of `around(connection)` on the chosen axes,
  a circle for `"xy"` and `"xz"` and a sphere for `"xyz"`. The grid
  subscribes it to the cells that overlap that circle, and its `sees`
  drops the entities in those cells that are further away. Visibility is
  exact: an entity at distance `range` is seen and one a little past it
  isn't, wherever either stands in its cell.
- **`radius`**, a whole number of cells: a connection subscribes to its
  own cell and every cell within `radius` cells of it on each axis, a
  square of (2 × radius + 1)² cells, or a cube for `"xyz"`. It sees
  every entity in them, so how far it sees depends on where it stands in
  its cell: at least `radius × cellSize` along an axis, up to
  `(radius + 1) × cellSize`, and further across the corners. `sees` is
  undefined. Use it when cells, such as voxel chunks, are what matters.

What it costs: each tick the room works out every connection's view,
which takes time in proportion to its candidates, the entities in the
cells it subscribes to, and a `range` grid adds a distance check for
each of them. So the work grows with connections × candidates: smaller
cells fit a `range` circle more closely but give more cells to walk.
Cells of a quarter to a half of `range` cost about the same; measure
before going further. The tick
profile in the [inspector](/docs/tools/dev-tools) shows this as `interest`,
part of `flush()`.

### Combining grids and keys

`combine(...parts)` joins grids, and parts with keys of your own, into
one interest. A connection sees an entity when, in at least one part,
they share a key and that part's `sees`, if it has one, returns `true`.
So each grid keeps its own semantics: a `radius` grid shows its whole
cells, and a `range` grid's distance check applies only to what it
placed, not to what another part shows.

```ts nocheck
function combine(...parts: InterestPart[]): Required<InterestPart>;
```

Give each grid the `kinds` it places, or every grid also places the
other grids' entities, as `EVERYWHERE` when they have no position on its
axes, which shows them to everyone. Give each grid a `prefix` too, so
cells of different sizes don't share keys; `combine()` stays exact without
one, but entities in a cell with the same key as one of another grid
are then checked by `sees` for nothing. Put `limit` beside it:

```ts
// world-room.ts
import { combine, defineRoom, grid, type Connection, type RoomEntity } from "@irtio/room";
import { Chunk, Player, schema } from "./schema.js";

type P = RoomEntity<typeof Player>;
const CHUNK = 32;
const at = (p: P | undefined) => (p ? ([p.x, p.y, p.z] as const) : undefined);

// Chunks within 2 chunks on each axis, placed by chunk coordinates.
const chunks = grid({
  cellSize: CHUNK,
  radius: 2,
  dims: "xyz",
  kinds: [Chunk],
  prefix: "c:",
  position: (e) => {
    const c = e as RoomEntity<typeof Chunk>;
    return [c.cx * CHUNK, c.cy * CHUNK, c.cz * CHUNK];
  },
  // A point, since `position` reads chunk fields.
  around: (conn) => at(conn.data.player),
});

// Players within 80 units, by their x, y and z.
const players = grid({ cellSize: 32, range: 80, dims: "xyz", kinds: [Player], prefix: "p:", around: (conn) => conn.data.player });

// Every player sees its own entity, however far it is from where `around` says.
const self = {
  keysOf: (e: RoomEntity) => (e.kind === Player ? [`me:${(e as P).owner}`] : []),
  subscriptionsOf: (conn: Connection) => [`me:${conn.player}`],
};

export default defineRoom({
  schema,
  interest: {
    ...combine(chunks, players, self),
    limit: {
      max: 500,
      // Chunks rank first, players by distance.
      priority: (conn, e) => {
        const me = conn.data.player as P | undefined;
        if (!me || e.kind !== Player) return Infinity;
        const p = e as P;
        return -Math.hypot(p.x - me.x, p.y - me.y, p.z - me.z);
      },
    },
  },
  onJoin(conn, { room }) {
    conn.data.player = room.entities.get(Player, conn.player) ?? room.entities.create(Player, { owner: conn.player });
  },
});
```

The same goes for a `range` grid and keys of your own: with `combine()`,
what the keys show isn't dropped by the grid's distance check. Here
a soldier sees nearby soldiers and every teammate:

```ts
// near-room.ts
import { combine, defineRoom, defineSchema, entity, grid, type Connection, type RoomEntity } from "@irtio/room";

const Soldier = entity("soldier", { team: "string", x: "f32", y: "f32", z: "f32" });
const teamOf = (c: Connection) => (c.meta as { team: string }).team;

// Teammates are seen at any distance, everyone else within 600 units.
const near = grid({ cellSize: 100, range: 600, dims: "xz", around: (c) => c.data.soldier });
const team = {
  keysOf: (e: RoomEntity) => [`team:${(e as RoomEntity<typeof Soldier>).team}`],
  subscriptionsOf: (c: Connection) => [`team:${teamOf(c)}`],
};

export default defineRoom({
  schema: defineSchema({ entities: [Soldier] }),
  interest: combine(near, team),
  onJoin(conn, { room }) {
    conn.data.soldier = room.entities.create(Soldier, { team: teamOf(conn) });
  },
});
```

Writing `keysOf`, `subscriptionsOf` and `sees` by hand works too. Then
give the grids prefixes, and remember that an interest's `sees` applies
to every entity, so it must let through what other keys show:
`sees: (c, e, context) => isTeammate(c, e) || near.sees!(c, e, context)`.

### Custom keys

Interest isn't tied to coordinates. Teams, zones and levels are keys too. Here each connection sees its own
team's units, and every flag on the map. `keysOf` has a function for
each kind, so `unit.team` and `flag.color` are typed:

```ts
// team-room.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Unit = entity("unit", { team: "string", level: "u8" });
const Flag = entity("flag", { color: "string" });

export default defineRoom({
  schema: defineSchema({ entities: [Unit, Flag] }),
  interest: {
    keysOf: {
      unit: (unit) => [`team:${unit.team}`, `level:${unit.level}`],
      flag: (flag) => ["flags", `flag:${flag.color}`],
    },
    subscriptionsOf: (conn) => [`team:${(conn.meta as { team: string }).team}`, "flags"],
  },
});
```

### Messages at an entity

A one-shot event, such as a gunshot or a spark, suits a message better
than a field. With interest, send it only to the connections that see
where it happens: `room.broadcast(message, { seeing: entity })` sends it
to the connections whose last state update showed them `entity`, and
[`room.sees(connection, entity)`](/docs/room/room/sees) asks the same
for one connection. Both read the views the room kept from that update,
so they run none of the interest's functions and cost nothing in a room
that doesn't call them.

```ts
// shots-room.ts
import { defineRoom, defineSchema, entity, grid, type RoomEntity } from "@irtio/room";

const Soldier = entity("soldier", { x: "f32", y: "f32" });

export default defineRoom({
  tickRate: 30,
  schema: defineSchema({ entities: [Soldier] }),
  interest: grid({ cellSize: 100, range: 400, dims: "xy", around: (conn) => conn.data.soldier }),
  onJoin(conn, { room }) {
    conn.data.soldier = room.entities.create(Soldier);
  },
  onMessage(message, { room, connection }) {
    if (message !== "fire") return;
    const soldier = connection.data.soldier as RoomEntity<typeof Soldier>;
    // The shooter plays its own shot when it fires, so it's left out
    room.broadcast({ sound: "shot", at: soldier.id }, { seeing: soldier, except: connection });
  },
});
```

Who sees an entity is what the last state update sent, not what the
next one will: an entity created since then is seen by no one, and one
deleted since is still seen by those it was shown to, so a message about
its end reaches them before the update that removes it. Without
`interest`, every connection sees every entity that isn't hidden, from
its first state update on.

### Limits and hysteresis

`limit: { max, priority }` keeps the `max` entities with the highest
priority in each connection's view. A visible entity stays until it
ranks below `max` plus 10%, so entities near the cut don't enter and
leave every tick.

### Caps

| Cap | Value | Over it |
|---|---|---|
| Interest keys a connection subscribes to | 4096 | an error in the room's log; the extra keys are left out |
| Entities a connection sees, presence entries included | 16,384 | an error in the room's log; the newest entities are left out, keeping a player's own first |

## Restricted fields

Interest decides which entities a connection sees at all. **Restricted
fields** decide, for an entity a connection sees, whether it gets some of
its fields: an enemy unit's health, the next pieces in an opponent's
well, a card's face. A kind lists them in `restricted`, and a connection
gets them when it has **access** to the entity: its player owns the
entity, or it shares an **audience key** with it. Every other connection
holds their defaults and gets no changes to them.

### Giving out audience keys

`audiences` on the room definition gives entities and connections their
audience keys, as `interest` gives interest keys:

```ts nocheck
interface Audiences<R = Room> {
  // One function, or one for each entity kind by kind name, as interest's
  keysOf:
    | ((entity: RoomEntity, context: HookContext<R>) => Iterable<AudienceKey>)
    | { [kind: string]: (entity: RoomEntity<Kind>, context: HookContext<R>) => Iterable<AudienceKey> };
  subscriptionsOf(connection: Connection, context: HookContext<R>): Iterable<AudienceKey>;
}
```

The room calls `keysOf` when an entity of a kind with restricted fields
is created, restored, changed or given to another owner, and
`subscriptionsOf` for every connection each tick. Keys are strings or
numbers, and a room can use the same ones as its interest, such as a
team's. Without `audiences`, only an owner's connections get an
entity's restricted fields. A room whose schema has no restricted
fields never calls it.

Here teammates and spectators get a unit's health, ammo and plan, and
enemies see the unit move but hold `0`, `0` and `""`:

```ts
// skirmish.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Unit = entity(
  "unit",
  { team: "u8", x: "f32", y: "f32", hp: "u8", ammo: "u8", plan: "string" },
  { restricted: ["hp", "ammo", "plan"] },
);
const teamOf = (meta: unknown) => (meta as { team?: number } | null)?.team;

export default defineRoom({
  schema: defineSchema({ entities: [Unit] }),
  audiences: {
    keysOf: {
      unit: (unit) => [`team:${unit.team}`, "spectators"],
    },
    subscriptionsOf: (connection) => {
      const team = teamOf(connection.meta);
      return team === undefined ? ["spectators"] : [`team:${team}`];
    },
  },
  onJoin(connection, { room }) {
    const team = teamOf(connection.meta);
    if (team !== undefined) room.entities.create(Unit, { team, hp: 100, ammo: 30 }, { owner: connection.player });
  },
});
```

An entity has one audience: a connection gets all of its restricted
fields or none of them. A kind that needs two, such as a player's
private aim beside its team-visible health, is two kinds.

### Gaining and losing access

Access changes when a connection's keys change, when an entity's keys
change, or when an entity gets another owner:

- A connection that gains access gets the restricted fields in the same
  state update.
- A connection that loses access is sent their defaults. A previous
  owner is sent the change of owner first, so its client holds the
  defaults even of writable fields.
- A connection that resumes after a reconnect gets every entity of a
  kind with restricted fields again, with the values its access gives
  it then.

A key that depends on something other than the entity, such as a team
table in `room.data`, takes effect when the entity next changes, as an
interest key does.

A client can't tell a restricted field at its default from one it has no
access to. Decide what to show from a field every connection gets, such
as the unit's `team` against the player's, not from the restricted
values.

Room code, hooks and the room's stepper read every field. A client's
[prediction](/docs/client/guides/prediction) reads what the client holds,
so a stepper that reads another entity's restricted fields predicts with
the defaults on a client without access.

## On the client

The client follows chunks as they enter, change and leave its view, and
interpolates players:

```ts
// client.ts
import { connect } from "@irtio/client";
import { Chunk, Player, schema } from "./schema.js";

const room = await connect("https://rooms.irt.io/my-game/forest-7", { schema });

room.entities.onEnter(Chunk, (chunk) => console.log("mesh chunk", chunk.cx, chunk.blocks.length));
room.entities.onChange(Chunk, (chunk, changed) => {
  if (changed.includes("blocks")) console.log("remesh", chunk.id);
});
room.entities.onLeave(Chunk, (chunk) => console.log("drop", chunk.id));
room.addEventListener("update", (e) => console.log("applied update", e.detail.update, room.state.phase, room.private.cards));

const players = room.interpolate(Player, ["x", "y", "z"]);
for (const p of room.entities.all(Player)) console.log(p.owner, players.get(p));
```

- A tick's state update is applied at once, then the `onEnter()`,
  `onChange()` and `onLeave()` callbacks run, then the `update` event. A client never
  sees a change before an enter.
- A big tick, such as a new player entering a hundred chunks, spans
  several messages; the client applies them together. The room
  compresses messages of 1 KB or more with DEFLATE, which shrinks voxel
  chunks about 17 times, and the client inflates them; nothing in the
  game changes for it, `patch` included.
- On a reconnect to the same room generation the client resumes: it
  tells the room what it holds, and the room sends only what it doesn't
  hold or what changed since, and a `leave` for what it no longer sees.
  Entities that didn't change keep their objects, and the client fires
  `open` with `reconnected` true. On a change of the room's generation, or a reconnect the
  room can't resume, such as after a room host restart, the client gets
  a full update: every entity leaves and enters again.
- `interpolate(kind, fields)` draws numeric fields of remote entities a
  little behind the room's clock, between the last two states: behind
  it by how late state updates have lately arrived, plus a tick and
  50 ms, so the update after the time drawn is usually already there.
  When updates start arriving later, as when latency rises, or sooner,
  that time eases to the new delay by speeding up or slowing down by a
  tenth, or a quarter once it has drawn past the newest update, rather
  than jumping, and it never runs backward. Once updates have come later
  than it allows for, as after a stalled room host, it waits at the
  newest update rather than drawing past it; while the client is
  reconnecting it holds, and a resume draws what was missed. Where late
  updates fill in a time it already drew, and after a full update, it
  eases from what it drew rather than jumping. On a LAN that's about
  100 ms behind at 30 ticks a second, and at a 250 ms round trip about
  210 ms. A main-thread hitch doesn't count as late updates. An `angle` field turns the short
  way round, so a heading going from 3.1 to -3.1 turns a little, not
  almost a full circle, and a `quat` field blends on the same side by
  normalized lerp, so it never flips. Declare a 3D rotation as one `quat`
  rather than four `f32` fields: lerped one by one, those can turn the
  long way.

## Common mistakes

- **Duplicating an entity to show some of its fields to fewer
  connections.** Mark those fields `restricted` and give the
  connections that should get them an audience key; see
  [Restricted fields](#restricted-fields).

- **Expecting `room.state` changes to be seen at once.** Changes go out
  at the end of the tick, or in a room without ticks once the handler
  yields. Reliable messages sent with `room.send()` or
  `room.broadcast()` in the same tick or handler arrive before the
  state update.
- **Mutating a `json` field in place.** Set the field again after
  changing the value, or the change isn't sent.
- **Keeping a score on an entity `onLeave()` deletes.** It's gone when the
  player leaves, drops off the network or the room hibernates. Keep it in
  `room.state` or private state; see
  [Where player data lives](#where-player-data-lives).
- **Expecting `radius` to be a distance.** It counts cells, in a square.
  Use `range` for "everything within 600 units".
- **Putting a whole world in one entity.** An entity must fit in 61,376
  bytes. Split worlds into chunk entities.
- **Using a `string` for big data.** Strings are capped at 16 KB; use
  `bytes` (48 KB) and patch it.
- **Grid entities without a position.** They get `EVERYWHERE` and every
  connection sees them; pass `position` when your coordinates aren't
  called `x`, `y` and `z`, and `kinds` when the grid shouldn't place
  them at all.
- **Merging two grids' keys by hand without prefixes.** Their cell keys
  and `EVERYWHERE` collide, and a `range` grid's `sees` drops what the
  other grid shows. Use `combine()`.
- **A `position` for chunks with an `around` that returns the player.**
  The grid places that entity with `position` too; return a point
  instead.
- **Reading `all(kind)` as an array.** It returns an iterator, so
  `room.entities.all(Car).length` is `undefined` and arithmetic with it
  gives `NaN`, with no error at run time. Spread it,
  `[...room.entities.all(Car)]`, to count, sort or index the entities,
  or loop over it with `for...of`. TypeScript reports the mistake, so
  run `npm run typecheck` as well as your tests; see
  [`Entities.all()`](/docs/room/entities/all).
- **Searching `all(kind)` in a stepper for static data.** It visits every
  entity of the kind on every call. Give the data computed IDs and use
  `world.get()`; see [Entity IDs and lookups](#entity-ids-and-lookups).
- **Assuming `subscriptionsOf` runs only on change.** It runs for every
  connection every tick; keep it cheap.
- **Hiding data with `interest`.** Without an interest every
  connection sees every entity, and one key in common shows it. Declare
  the kind `{ hidden: true }`; see [Hidden entities](#hidden-entities).
- **Writing entities on the client.** They are read-only and a write
  throws, except the writable fields of entities the player owns; see
  [Ownership](/docs/room/guides/ownership).
