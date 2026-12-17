---
title: How rooms hibernate and wake
description: When a room hibernates, what is saved, what happens when a player connects to a hibernated room, and what it costs.
section: Room API
order: 7
---

Rooms on IRT don't need to run when nobody is in them. An empty room
**hibernates**: its room state goes to object storage and it leaves its room
host. When a player connects again, the room wakes with its state as it
was. Your code doesn't save or load anything for this to work.

## When a room hibernates

A room hibernates in these cases:

- 30 seconds after its last connection closes, unless one of its alarms
  is due within 2 minutes; then it stays active until that alarm has run.
  A room still on a build that isn't live doesn't wait for its alarms: it
  hibernates 40 seconds after its last connection closes, so it moves to
  the live build, and wakes for the alarm on it.
- When the room asks to, with `room.hibernate()`. Its open
  connections run `onLeave()` and close with 4011, and their clients don't
  reconnect by themselves; the game can offer to rejoin.
- When its room host drains, for example to move rooms to a new build.
  A room whose definition has `sleep` goes to sleep instead, so its
  players stay connected.
- When it goes to sleep, with its players still connected; see
  [Sleeping rooms](#sleeping-rooms).

Hibernating runs the room's `onHibernate()` hook, serializes the room and
writes its room state to object storage. A hibernated room costs no
room-hours. It's kept for its [retention](#retention), 7 days by
default, and deleted with its room state once it has stayed hibernated
that long.

## What is saved

Everything the SDK tracks is room state:

- the room's entities, `room.state` and each player's private state
- the room's tick
- its alarms, from `room.setAlarm()`
- the state of a stepper that declares `save()` and `load()`

Writes don't wait for hibernation. As a room runs, its changes stream out
of the room host to IRT's host daemon after each tick, and the host daemon
writes the whole room state to object storage every 30 seconds when it
has changed, and again on hibernate. Because the changes are already
outside the room host:

- A room host that crashes, or that the watchdog kills for blocking its
  event loop, restarts its rooms with nothing lost.
- A host, or IRT's host daemon on it, that fails loses the changes since
  the last write to object storage: at most 30 seconds, unless object
  storage can't be reached.

Anything you keep outside the SDK, in plain variables, isn't saved.
Rebuild it in `onWake()`. [Room state and the managed store](/docs/room/guides/room-state)
has the details: what's saved, the log and base it's written as, and its
limit by room size.

## How a room wakes

A room wakes when a client connects to it, when the API sends it a
message or reads its state, or when one of its alarms is due. A room
woken for an alarm runs `onAlarm()` straight after `onWake()`, and with no one
connected hibernates again as soon as it's done. See
[Alarms](/docs/room/one-page#alarms).

A room's first start goes the same way. A room created through the API,
with `irt rooms create` or by connecting to a new ID, is `hibernated`
until its first connection or API call, and its client sees `waking`
then too. The difference is only that it has no room state, so
`onCreate()` runs instead of `onWake()`.

`irt rooms list` shows only active rooms; `irt rooms list --all` shows
hibernated ones too.

A wake goes through these steps:

1. The router sees a connection for a room that isn't active. It holds
   the connection and tells the client the room is waking. The client
   SDK emits a `waking` event, so you can show it.
2. The router picks where the room runs: a room host of your account that
   already runs the room's build and has room to spare, or a new one.
3. The room's state is read from object storage and the room starts in a
   room host. `onWake()` runs.
4. The router sends the client its welcome, and every connection held
   while the room woke joins. `connect()` resolves once the client holds
   the full state; a client that was reconnecting fires `open`.

However many players connect at once, a room wakes once.

## How fast a room wakes

What a wake costs depends on where it lands:

- **In a room host that is already running.** Most wakes. Starting a room
  inside a running room host takes microseconds; what remains is reading
  the room state.
- **When your account has nothing running.** IRT first starts the
  isolated environment your account's rooms run in. In IRT's
  measurements, that takes about 35 ms.
- **In the first room host of a build.** The first room to start or
  wake on a build, such as the first after a deploy, starts that build's
  room host, which loads the room runtime and your bundle before the
  room starts. In IRT's measurements that added about 70 to 200 ms, and
  more for a large bundle, for code that does work when its module
  loads, or on a busy host. Later rooms of the build reuse the room
  host.

If a room hasn't woken after 10 seconds, the router closes held
connections with close code 4010 and the client SDK reconnects after a
backoff. The wake isn't cancelled, so a slow wake loses nothing.

## Sleeping rooms

A room whose players stay connected but rarely act, such as a board
game, a chat or a lobby waiting for players, can sleep: it hibernates
while the router holds its players' connections, and the next thing one
of them does wakes it. Nobody leaves, and time asleep costs no
room-hours. This board game sleeps after 30 seconds of quiet:

```ts
import { defineCalls, defineRoom, defineSchema, entity } from "@irtio/room";

const Board = entity("board", { turn: "u32" });
const schema = defineSchema({ state: Board, calls: defineCalls<{ move(): number }>() });

export default defineRoom({
  schema,
  sleep: { after: 30_000 },
  calls: {
    // A call made while the room sleeps wakes it, and is answered once it has.
    move(_args, { room }) {
      room.state.turn += 1;
      return room.state.turn;
    },
  },
});
```

With `sleep.after`, the room sleeps once it has been quiet that long:
no message from any client but a ping, nothing sent or stored, no call
or server API request in flight. `room.hibernate({ keepConnections: true })`
sleeps it at once.
Presence and each connection's `data` are saved with the room state, so
when a message, call or close from a held connection, a new connection,
an alarm or an API call wakes it, `onWake()` runs with `slept: true` and
the connections are back, without `onJoin()`. A held connection that
closed meanwhile gets `onLeave()` then. Clients see `room.asleep` and the
`sleep` and `wake` events, and their calls are answered after the wake.
A held connection counts as connected for
[`privateRetention`](/docs/room/room-definition/privateretention), so a
sleeping room keeps the private state of the players connected when it
slept, however long it sleeps.

Opting in promises that the room keeps every deadline in an
[alarm](/docs/room/one-page#alarms) rather than in timers or by
counting ticks, since nothing ticks while it sleeps. A room sleeps
with an alarm pending, however near, and wakes for it at its time
with its players still connected, so a turn clock kept in an alarm
doesn't keep the room awake. Like any wake, it waits while the project
can't wake a room, such as when it's out of credit or at
`maxActiveRooms`. See
[Sleeping rooms](/docs/room/one-page#sleeping-rooms) for the
details and limits.

A room whose definition has `sleep` also sleeps, rather than closing
its players' connections, when the server it runs on is taken out of
service, and wakes on another one when a player next acts. Players
whose connection drops while their room sleeps, such as when IRT
restarts the router they're connected to, reconnect to the sleeping
room without waking it, as long as their client still holds the room's
state from before the sleep.

### When sleep pays

A sleeping room bills nothing. Each wake is billed for its length, from
the wake until the room sleeps again, which includes the `sleep.after`
it waits before sleeping, and never less than 30 seconds. So a burst of
activity followed by a quiet gap costs about the activity plus
`sleep.after`, or 30 seconds if that's more, where a room that stays
awake pays for the activity and the whole gap. Sleep saves room-hours
when players' quiet gaps are longer than both `sleep.after` and about 30
seconds:

| Game | Typical gap | `sleep.after` | Sleep pays? |
|---|---|---|---|
| Correspondence chess | hours | 30 seconds | Yes, almost all of every gap |
| Turn-based game, 45-second turn clock | 30 to 45 seconds | 10 seconds | A little: each turn bills about 30 seconds instead of 30 to 45 |
| Chat with a message every few seconds | 5 seconds | 30 seconds | No; the room never sleeps |

Gaps shorter than 30 seconds cost the same or a little more asleep,
since each wake bills 30 seconds however soon the room sleeps again.
Set `sleep.after` long enough that a conversation doesn't wake the
room for every message, and short enough that a real pause gets
slept through.

## Timers across hibernation

Store deadlines in ticks, as `endsAt = room.tick + seconds * tickRate`
in room state, and compare in `onTick()`. Ticks keep running for the 30
seconds between the last connection closing and the room hibernating,
then stop until it wakes, and `room.tick` carries on from where it
stopped. Left alone, a turn or round timer therefore runs for those 30
seconds with nobody there, then freezes: a round left 20 seconds before
its end expires unwatched, and one left 40 seconds before resumes with
10 left. Bots and AI turns driven from `onTick()` play on in that window
too. Pick one of two behaviours instead: freeze while empty, or catch up
with wall time.

**Freeze while empty.** The room is empty when `onLeave()` sees
`room.connections.size === 0`, and occupied again when `onJoin()` sees
`room.connections.size === 1`: the connection map already lacks the
leaving connection in `onLeave()` and holds the joining one in `onJoin()`.
Move what's left of the timer into room state there, and back on the
first join. `onLeave()` runs for every open connection before any
hibernation but a sleep, so this covers `room.hibernate()` and drains
too. Gate bots
the same way, or on `room.connections.size > 0` in `onTick()`. This
round timer freezes while the room is empty:

```ts
// round-timer.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

export const Round = entity("round", { endsAt: "u32", pausedLeft: "u32" });
export const schema = defineSchema({ state: Round });

const ROUND_SECONDS = 60;

export default defineRoom({
  tickRate: 20,
  schema,
  onCreate({ room }) {
    room.state.endsAt = room.tick + ROUND_SECONDS * room.tickRate;
  },
  onJoin(_connection, { room }) {
    if (room.connections.size === 1 && room.state.pausedLeft > 0) {
      room.state.endsAt = room.tick + room.state.pausedLeft;
      room.state.pausedLeft = 0;
    }
  },
  onLeave(_connection, { room }) {
    if (room.connections.size === 0 && room.state.endsAt > room.tick) {
      room.state.pausedLeft = room.state.endsAt - room.tick;
      room.state.endsAt = 0;
    }
  },
  onTick({ room }) {
    if (room.state.endsAt !== 0 && room.tick >= room.state.endsAt) {
      room.state.endsAt = 0;
      room.broadcast({ type: "round-over" });
    }
  },
});
```

Its test leaves the room empty long enough to hibernate, then checks
that the round resumes with the time it had left:

```ts
// round-timer.test.ts
import { testRoom } from "@irtio/testing";
import { expect, it } from "vitest";
import room from "./round-timer.js";

it("freezes the round while the room is empty", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  await t.host.tick(50 * 20);
  await alice.close();
  await t.host.advance(31_000);
  expect(t.status).toBe("hibernated");

  const back = await t.connect({ player: "alice" });
  await t.host.tick(5 * 20);
  expect(back.messages).toEqual([]);
  await t.host.tick(6 * 20);
  back.expectMessage({ type: "round-over" });
});
```

**Catch up with wall time.** Let the timer run through the idle window,
and on wake move each deadline back by the time the room spent
hibernated, which `onWake()` gets as `elapsed` milliseconds. A long
absence can reset the game instead:

```ts
// catch-up.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Round = entity("round", { endsAt: "u32", lobby: "bool" });

export default defineRoom({
  schema: defineSchema({ state: Round }),
  onWake({ elapsed }, { room }) {
    if (elapsed > 30 * 60_000) {
      room.state.lobby = true;
      room.state.endsAt = 0;
    } else if (room.state.endsAt !== 0) {
      room.state.endsAt = Math.max(room.tick, room.state.endsAt - Math.round((elapsed / 1000) * room.tickRate));
    }
  },
});
```

Room code's own timers, such as `setTimeout()`, are neither: they don't
survive hibernation and don't follow the test clock.

## Offline progress

An idle or incremental game keeps producing while nobody is there, and
the room hibernates then, so nothing ticks. Don't add up production per
tick. Store each amount with the wall time it's valid at, and compute it
in closed form at any later time:

```ts
// colony.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Colony = entity("colony", { food: "f64", rate: "f64", cap: "f64", at: "f64" });

const foodAt = (c: { food: number; rate: number; cap: number; at: number }, now: number) =>
  Math.min(c.cap, c.food + (c.rate * (now - c.at)) / 1000);

// No tickRate: nothing changes between a player's actions, so the room has no ticks.
export default defineRoom({
  schema: defineSchema({ state: Colony }),
  onCreate({ room }) {
    Object.assign(room.state, { food: 0, rate: 0.5, cap: 1000, at: room.now() });
  },
  onMessage(msg, { room }) {
    if ((msg as { type?: string }).type !== "spend") return;
    // Settle the amount only when it changes, so nothing is written per tick.
    const now = room.now();
    room.state.food = foodAt(room.state, now) - 10;
    room.state.at = now;
  },
});
```

- `room.now()` is wall-clock milliseconds, the same as `Date.now()` once
  deployed, but
  it also follows `@irtio/testing`'s clock, so a test can move it by days.
  Use it rather than `Date.now()` for anything timed in real time, and
  rather than a clock built from `room.tick`, which stops while the room
  is hibernated and changes meaning when a build changes `tickRate`.
- Clients compute the same function from `at` to show live amounts, so
  nothing has to tick for the display either.
- Events on a wall-clock schedule, such as something every 4 hours of
  UTC or a reset at midnight, are counted between the stored time and
  now: `Math.floor(now / period) - Math.floor(at / period)`.
- `onWake()` gets `{ elapsed, savedAt, reason }`: `savedAt` is the wall time room
  state was last written, at the room's last tick with changes or its
  hibernation, and `elapsed` the milliseconds from then to the wake,
  never negative. A game that computes from `at` needs neither, but
  they suit a "while you were away" summary.

## Retention

`rooms.retention` in [`irt.config.ts`](/docs/tools/cli#irtconfigts) sets how
long a room is kept after it hibernates:

| Value | Meaning |
|---|---|
| `"none"` | The room is deleted, not hibernated, when its idle timeout passes with no connections. Its room state is still saved while it's active, so a crashed host loses nothing. |
| `"<n>h"`, `"<n>d"` | The room is deleted after it has been hibernated that long without waking, up to `"365d"`. A wake restarts the clock at its next hibernation. |
| `"forever"` | The room is never deleted except through the API. |

A room with retention `"none"` is deleted only once it empties. One that
hibernates with players still connected, such as on `room.hibernate()`,
on a [`restart`](#new-builds) build update or when its server is taken
out of service, is kept: it's deleted 30 seconds after its last player
leaves once they're back, or an hour after it hibernated if none of them
comes back. A sleeping room is kept while it holds any connection; when
the last one closes, it wakes to run `onLeave()` and is deleted 30
seconds later, since an empty room with retention `"none"` doesn't
sleep.

The default is `"7d"`. A deleted room's ID can be created again; a
client connecting to a deleted room gets close code 4002, or creates it
again as a new room when `players.createRooms` is on, and webhooks get
`room.deleted` with reason `expired`.

A room type can have a retention of its own, set beside its module in
[`irt.config.ts`](/docs/tools/cli#room-types), which wins over the
project's. A room created through the [HTTP API](/docs/http#rooms) or
`irt rooms create --retention` can have one too, which wins over both.

A room without one of its own follows its type's and the project's as
they are now, so a build that gives a type a longer retention, or a
changed `rooms.retention`, reaches the rooms that already exist, and a
shorter one can delete rooms idle longer than it at the next sweep,
within minutes of the deploy. `irt rooms show <id>` prints the
retention a room is kept for.

## Persistent rooms

A room players come back to after more than a week, such as a farm, a
persistent world or a correspondence game, loses everything at the
default retention: a player who returns on day 8 finds a new, empty
room. Give such a room type `retention: "forever"`, or a period longer
than players stay away:

```ts
// irt.config.ts
import { defineConfig } from "@irtio/cli/config";

export default defineConfig({
  project: "meadow",
  rooms: {
    default: "src/lobby.ts",
    farm: { room: "src/farm.ts", retention: "forever" },
  },
});
```

A deleted room shows in three places. The project's logs, in `irt logs`
and the dashboard, get a line under the room naming its type, its
retention and when it was last active:

```text
2026-12-09T11:05:00.000Z plot-17 irt room plot-17 of type farm deleted for its retention of 7d: last active 2026-12-02T09:41:12Z
```

The [`room.deleted` webhook](/docs/http/webhooks) has reason
`"expired"`. A room created with the same ID within 30 days of the
deletion gets `previous` in
[`onCreate()`](/docs/room/room-definition/oncreate), with reason
`"retention"` and the time of the deletion, so the game can tell its
players rather than start over without a word.

## Generations

Each wake gives the room a new generation. A client drops all its
entities and prediction state on a change of generation and on any
reconnect, then receives a full state update. Your client code sees
entities leave and enter again.

## New builds

When a build is made live, the project's `rooms.buildUpdate` setting decides
what running rooms do:

- `restart` (the default): rooms hibernate, saving their room state, and wake on the
  new build straight away. Clients reconnect automatically, with close
  code 4008. Each host moves 20 rooms a second, so a project with many
  rooms finishes over a minute or so rather than all at once. A room with
  no connections wakes on the new build when something next connects.
- `hibernate`: rooms stay on their build until they next
  hibernate, and wake on the new one. Until then a page from the new
  site can't join one if the schema changed; see
  [Schema hash](/docs/hosting/builds#schema-hash). Projects created
  before 17 December 2026 have it unless they changed it.

When a build changes the shape of room state, it provides an up migration,
which runs when a room wakes on it. The room state from before the
migration is kept for 7 days, so a rollback can restore it.

A rollback makes an older build live again. A room whose room state is
at a newer version than the build's wakes from its room state from
before the migration, losing progress since then, and the project gets
a `room.restored` webhook. A room with none kept, because it was created
on the newer build or its kept state is over 7 days old, fails to wake,
with the reason in `irt logs`, until a build at its version is live
again. See [`irt rollback`](/docs/tools/cli#irt-rollback-build-id). See also
[Builds and deploys](/docs/hosting/builds).

## What it costs

A room is billed in room-hours by room size, from the start of a wake
until hibernation completes. Many rooms share a room host, so an idle
room doesn't hold a process of its own.

This is what makes per-room pricing cheap: you pay for rooms while
players are in them, not for servers that wait for players.
