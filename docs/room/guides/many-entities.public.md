---
title: Many moving entities
description: Keep a room with hundreds or thousands of moving entities within its CPU and each client's bandwidth, by measuring, syncing what entities intend rather than where they are and keeping scratch out of entities.
section: Room API
order: 12
---

A room with thousands of moving entities, such as a tower defense's
creeps, pays for every entity it writes in CPU time and in bytes to
every client that sees it. This guide shows how to measure both and how
to sync less, building on
[State sync and interest](/docs/room/guides/state-sync) and
[What writes cost](/docs/room/guides/room-state#what-writes-cost).

## Measuring a room

Measure before you change anything, on both sides:

- On the client,
  [`room.stats.lastUpdate`](/docs/client/wire-stats/lastupdate) gives
  the size of the last state update the client applied, as sent,
  compressed or not, and whether it was a full update or a delta.
- On the room, the
  [tick profiler](/docs/tools/dev-tools#tick-profiler) times each tick
  and splits its `flush`, which saves the tick's changes and sends the
  state updates, into `store`, which encodes every entity written, and
  `assemble`, `pack` and `send`, which make and send the updates. Under
  `irt dev` it's in the inspector and the dev panel's Stats menu. For a
  deployed room, run `irt rooms profile <id>`.

This client logs what its state updates cost each second, leaving out
full updates, which a client gets on joining and on a reconnect that
couldn't resume:

```ts
// measure.ts
import type { ReadyRoomClient } from "@irtio/client";

export function logUpdateCost(room: ReadyRoomClient) {
  let bytes = 0;
  let deltas = 0;
  room.addEventListener("update", () => {
    const last = room.stats.lastUpdate;
    if (!last || last.full) return;
    bytes += last.bytes;
    deltas++;
  });
  setInterval(() => {
    console.log(`${(bytes / 1024).toFixed(1)} KB/s in ${deltas} updates`);
    bytes = 0;
    deltas = 0;
  }, 1000);
}
```

Measure with entities that behave as they will in play. Compression
makes identical values almost free, so bots that all move the same way
make a room look far cheaper than real players do. For a check that
runs every time, [`irt simulate`](/docs/tools/simulate)'s `bandwidth`
invariant fails when the room sends one connection more than
`maxTickBytes` in a tick.

## Counting an update's bytes

Each tick, the room encodes each entity that changed once, with only
the fields that changed. Setting a field to the value it already holds
changes nothing and costs nothing. A changed entity costs:

| Part | Bytes |
|---|---|
| The op and the length of its changes | 2, or 3 once the changes pass 127 bytes |
| The entity's ID | 1 under 128, 2 under 16,384, 3 under 2,097,152, and up to 5 above |
| The number of changed fields | 1 |
| Each changed field | 1 for which field it is (2 past a kind's 64th field), then its value: 2 bytes for a `u16`, 4 for an `f32` |

So an entity whose `x` and `y` change every tick costs 14 or 15 bytes
as `f32` fields and 10 or 11 as `u16` fields. Automatic IDs count up and
aren't reused, so a long-running room's IDs grow: one that creates an
entity a second passes 16,384 in under 5 hours, and from there each ID
takes 3 bytes. An entity that enters a connection's view is sent with
every field, its kind and its owner, and one that leaves costs 1 byte
and its ID. Each update adds a header of a few bytes.

The room packs an update into messages of about 60 KB at most, and
compresses each message with 1 KB or more of changes with DEFLATE,
keeping the compressed copy only when it's at least an eighth smaller.
Entities with similar values compress well: in a tower defense room
that wrote 1000 creeps' `f32` positions every tick, each update came to
about 4 KB, under 4 bytes a creep.

In a room without `interest`, every connection is sent the same update,
apart from what's only for one player, and the room encodes and
compresses that shared part once, so a flush costs no more with 16
clients than with 1. With `interest`, the room works out and packs each
connection's update apart, so `assemble` and `pack` grow with the
connections.

A room's state updates don't count against the
[bandwidth of outbound calls](/docs/hosting/limits#outbound-calls-from-rooms),
10 MB a second per VM, which covers `fetch()` and files. A 100-player
room that sends each player 1 KB 30 times a second sends about 3 MB a
second in all, and traffic is free; see [Plans](/docs/hosting/plans).

## Syncing intents, not positions

The largest saving is to stop writing what clients can work out. When
the rules say where an entity goes, sync what it was told to do and
when, and let the room and the clients compute where it is at any tick.
A creep that walks a fixed path at a fixed speed needs only the tick it
set out: one write for its whole walk. The same goes for an RTS unit's
move order or an arrow's launch.

The schema module declares the creep and the path, and the function
that turns a tick into a position, for the room and the client alike:

```ts
// shared.ts
import { defineSchema, entity } from "@irtio/room";

/** A creep walks the path from tick `born`; `bar` is its health bar, in 32 steps. */
export const Creep = entity("creep", { born: "u32", bar: "u8" });
export const Tower = entity("tower", { x: "u16", y: "u16" });
export const schema = defineSchema({ entities: [Creep, Tower] });

const TICKS_PER_CELL = 8;
/** The corners of the path, in cells. */
const PATH = [
  { x: 0, y: 4 },
  { x: 12, y: 4 },
  { x: 12, y: 16 },
  { x: 30, y: 16 },
];
const LEGS = PATH.slice(1).map((to, i) => {
  const from = PATH[i]!;
  return { from, to, ticks: (Math.abs(to.x - from.x) + Math.abs(to.y - from.y)) * TICKS_PER_CELL };
});
/** Ticks from a creep's birth to the exit. */
export const LIFETIME = LEGS.reduce((sum, leg) => sum + leg.ticks, 0);

/** Where a creep born at tick `born` is at `tick`, which may have a fraction. */
export function positionAt(born: number, tick: number) {
  let t = Math.min(Math.max(tick - born, 0), LIFETIME);
  for (const { from, to, ticks } of LEGS) {
    const f = t / ticks;
    if (f <= 1) return { x: from.x + (to.x - from.x) * f, y: from.y + (to.y - from.y) * f };
    t -= ticks;
  }
  return PATH[PATH.length - 1]!;
}
```

The client draws each creep at
[`room.drawTick()`](/docs/client/room-client/drawtick), the time
[`interpolate()`](/docs/client/room-client/interpolate) draws remote
entities at, so creeps stay in step with anything the page
interpolates. That time is a little behind the room, so a new creep
arrives before the page draws its birth, and the page draws nothing
until then:

```ts
// client.ts
import { connect } from "@irtio/client";
import { Creep, LIFETIME, positionAt, schema } from "./shared.js";

const CELL = 24;
const room = await connect("https://rooms.irt.io/my-game/wave-1", { schema });
const canvas = document.querySelector("canvas")!.getContext("2d")!;

function frame() {
  const at = room.drawTick();
  canvas.clearRect(0, 0, canvas.canvas.width, canvas.canvas.height);
  for (const creep of room.entities.all(Creep)) {
    if (at < creep.born || at >= creep.born + LIFETIME) continue;
    const { x, y } = positionAt(creep.born, at);
    canvas.fillRect(x * CELL - 4, y * CELL - 4, 8, 8);
    canvas.fillRect(x * CELL - 8, y * CELL - 10, creep.bar / 2, 2);
  }
  requestAnimationFrame(frame);
}
frame();
```

The page also stops drawing a creep once it reaches the exit, by the
same arithmetic. The room deletes a creep only a second after that, so
every page, drawing behind the room, has drawn it all the way to the
exit before the deletion reaches it. A creep the towers kill is deleted
at once, so a page stops drawing it a moment short of where it died.

`born` is saved with the room's state, and `room.tick` doesn't count
the time a room is hibernated, so after a hibernation or a restart every
creep carries on from where it was.

A co-op tower defense room measured positions written every tick
against segments, a creep's start and end at each cell it crossed,
written once a cell. It ran under `irt dev` at 20 ticks a second with 4
clients. These are p50 times in milliseconds:

| Creeps | Positions every tick: tick / `flush` | Segments: tick / `flush` |
|---|---|---|
| 1000 | 5.47 / 4.68 | 0.69 / 0.31 |
| 3000 | 13.09 / 10.52 | 1.57 / 0.38 |

At 1000 creeps, positions cost each client 75.6 KB a second and
segments 6.0 KB. With segments, 5000 creeps cost each client 10.8 KB a
second. A spawn tick, written once a creep, costs less again. Times vary
with the machine, so compare your own room's numbers with each other
rather than with these.

## Choosing field types

A smaller field type saves bytes before compression, and less once an
update is big enough to compress. Positions in cells or in fixed steps
fit integer types: a `u16` holds 0 to 65,535, so a position in 32nds of
a unit on a map up to 2047 units wide is `Math.round(x * 32)`. An
integer field throws a `RangeError` for a value outside its range and a
`TypeError` for one that isn't a whole number, so round and clamp
before you write.

In a 100-player room where each player's entity changed two fields
every tick, two `f32` fields took about 12.5 bytes a player after
compression, against 14 before. Two `i16` fields took about 10 bytes a
player, in updates of about 1000 bytes, under the 1 KB the room
compresses from, so they went uncompressed. So an integer type saved
about 2.5 bytes a player here. That's worth having when every entity
changes every tick; it's small next to writing an entity once rather
than every tick.

Sync what players see coarsely, too. A health bar drawn in 32 steps
needs a `u8` of 0 to 32, which changes only when a hit moves the bar.

## Keeping scratch out of entities

What a room works out each tick, such as a tower's cooldown, the target
it picked or a bullet in flight, needn't be an entity. Every write to
an entity is saved, so it costs `flush` time whether or not a client
sees it. Making its kind
[hidden](/docs/room/guides/state-sync#hidden-entities) skips only the
state updates, so in a room that sends every client the same update it
saves little: in the tower defense room, creeps written every tick took
a `flush` p50 of 2.49 ms hidden against 4.68 ms visible at 1000 creeps,
and 11.32 ms against 10.52 ms at 3000. Keep scratch in `room.data`,
which isn't synced or saved, and which
[`data()`](/docs/room/room-definition/data) builds again on each start
and wake.

The room keeps each tower's cooldown in `room.data`, and each creep's
exact health too, since a tower's 7 damage moves the 32-step bar only
some of the time. After a wake, a creep's health starts again from its
bar, which gives the creep back less than one step of damage:

```ts
// room.ts
import { defineRoom } from "@irtio/room";
import { Creep, LIFETIME, positionAt, schema, Tower } from "./shared.js";

const RANGE = 3;
const RELOAD = 10;
const DAMAGE = 7;
const HP_PER_STEP = 10;
// Pages draw behind the room, so a creep stays a second past the exit before it's deleted
const LINGER = 20;

export default defineRoom({
  tickRate: 20,
  schema,
  data: () => ({ readyAt: new Map<number, number>(), hp: new Map<number, number>() }),
  onCreate({ room }) {
    room.entities.create(Tower, { x: 6, y: 6 });
    room.entities.create(Tower, { x: 14, y: 10 });
  },
  onTick({ room }) {
    if (room.tick % 20 === 0) room.entities.create(Creep, { born: room.tick, bar: 32 });
    for (const creep of [...room.entities.all(Creep)]) {
      if (room.tick >= creep.born + LIFETIME + LINGER) room.entities.delete(creep);
    }
    const creeps = [...room.entities.all(Creep)];
    const walking = new Set(creeps.filter((c) => room.tick < c.born + LIFETIME));
    for (const tower of room.entities.all(Tower)) {
      if ((room.data.readyAt.get(tower.id) ?? 0) > room.tick) continue;
      const target = [...walking].find((c) => {
        const p = positionAt(c.born, room.tick);
        return Math.hypot(p.x - tower.x, p.y - tower.y) <= RANGE;
      });
      if (!target) continue;
      room.data.readyAt.set(tower.id, room.tick + RELOAD);
      const hp = (room.data.hp.get(target.id) ?? target.bar * HP_PER_STEP) - DAMAGE;
      room.data.hp.set(target.id, hp);
      if (hp > 0) {
        target.bar = Math.ceil(hp / HP_PER_STEP);
      } else {
        room.data.hp.delete(target.id);
        walking.delete(target);
        room.entities.delete(target);
      }
    }
  },
});
```

A creep is created once and deleted once, and written in between only
when a hit moves its bar. A shot in flight, if the game had
one, would stay in `room.data` too, and be lost at a wake.

## Fitting in a room's CPU

A room's size sets the CPU it gets, and at 20 ticks a second that's
the time each tick may take:

| Size | CPU | Each tick at 20 ticks a second |
|---|---|---|
| `standard` | a quarter of a core | 12.5 ms |
| `large` | half a core | 25 ms |
| `extra-large` | a core | 50 ms |

Rooms of a build share their room host's CPU, so a room can use time
its neighbours don't, and slows them when they need it. The
dashboard's Stats tab shows each build's rooms' CPU as a share of what
their size gets; see [Stats and usage alerts](/docs/hosting/stats). A
tick p95 near the tick interval, 50 ms at 20 ticks a second, means the
room can't keep up.

The tower defense room writing positions every tick ran out of a
`standard` room's quarter of a core at about 2000 creeps, and its tick
p95 passed 50 ms at 5000. With segments, 5000 creeps took a tick p50
of 3.2 ms, about a quarter of the 12.5 ms a `standard` room gets.

## Limits

A connection sees at most 16,384 entities, presence entries included,
with or without `interest`. Past it, the newest entities are left out:

- With `interest`, each connection keeps its own player's entities
  first.
- Without `interest`, entities owned by any player who is present are
  kept first, and every connection is left without the same ones.

The room logs an error when it goes over the cap, at most once a
minute. In a game with more entities than that, give each connection
the part of the world near it with
[interest](/docs/room/guides/state-sync#interest). The rest of the
caps are on [Limits](/docs/hosting/limits#state-sync).

## Common mistakes

- **Writing positions every tick for entities that move predictably.**
  Each write costs `flush` time and bytes for every client that sees
  it. Write the order, launch or spawn tick once, and compute the
  position on the client and the room.
- **Drawing computed motion at `room.serverTick()`.** That runs ahead
  of interpolated entities by the render delay, so the two don't line
  up. Use `room.drawTick()`.
- **Changing a computed entity's motion while pages still draw the
  old one.** A field applies the moment its update arrives, while the
  page draws a little in the past, so the change shows early. Write
  what an entity will do before it does it, or keep it once written.
- **Using a hidden kind for per-tick values.** It's saved like any
  other kind, and in a room that sends every client the same update it
  saves little `flush` time. Use `room.data`.
- **Load testing with identical bots.** Compression shrinks identical
  changes to a few bytes, so the room looks cheaper than it is. Give
  bots varied input.

## See also

- [`WireStats.lastUpdate`](/docs/client/wire-stats/lastupdate)
- [`RoomClient.drawTick()`](/docs/client/room-client/drawtick)
- [Tick profiler](/docs/tools/dev-tools#tick-profiler), for where a tick's time goes
- [Room state and the managed store](/docs/room/guides/room-state), for what's saved and what writes cost
- [Limits](/docs/hosting/limits)
