---
title: Room API on one page
description: The whole Room API on one page, everything @irtio/room exports, for reading straight through.
section: Room API
order: 2
---

This page is the whole [Room API](/docs/room) on one page, for reading
straight through. The Room API reference gives each interface, member
and function a page of its own, and the two always agree.

`@irtio/room` is what room code imports. A room module's default export is
the result of `defineRoom()`. Its main entry runs in Node and in browsers,
so a schema or stepper module can import from it and be shared with the
client.

```ts nocheck
import {
  defineRoom, defineSchema, defineCalls, call, defineStepper, defineHistory, entity, json, grid, combine, cellKey, EVERYWHERE, CloseCode, CallRejected, MAX_ENTITY_ID, SHARED_ID, MAX_HISTORY, MAX_REWIND_MS,
  type CallDeclaration, type Room, type RoomDefinition, type Connection, type RoomEntity, type Entities, type History, type PastEntity,
  type Interest, type InterestPart, type GridOptions, type Json, type Migration, type RoomBan, type RoomState, type RoomMute, type Stepper, type World,
  type HookContext, type CreateContext, type PreviousRoom, type MessageContext, type LeaveContext, type PlayerLeaveContext, type PlayerLeaveReason, type TickContext, type WriteContext, type CallContext, type EventContext, type Alarm, type AlarmInfo, MAX_FETCH_BODY,
} from "@irtio/room";
```

## `defineRoom()`

```ts nocheck
function defineRoom<S extends Kind, P extends Kind, D extends object, C extends Calls, E extends Kind, V extends Kind>(def: RoomDefinition<S, P, D, C, E, V>): RoomDefinition<S, P, D, C>;

interface RoomDefinition<S, P, D, C, E, V> {   // E: the schema's entity kinds; V: its event kinds
  schema?: Schema<S, P, C, E, V>;  // from defineSchema; without one, the room has no entities or calls
  tickRate?: number;               // ticks per second, an integer from 1 to 120; without one, the room has no ticks
  stepper?: Stepper<any>;          // see the prediction guide; needs tickRate
  interest?: Interest;             // without it, every connection sees every entity
  audiences?: Audiences;           // who besides an owner gets restricted fields; see Audiences
  voice?: Voice;                   // see the voice chat guide
  history?: readonly History[];    // fields to record each tick for room.rewind; see History; needs tickRate
  data?: () => D;                  // makes room.data when the room starts or wakes; default {}
  version?: number;                // room state version, default 1
  migrations?: Record<number, Migration>;
  privateRetention?: number | "forever";  // ms a player's private state is kept after they leave; default PRIVATE_RETENTION, 24 hours
  sleep?: { after: number };       // sleep once quiet this many ms; see Sleeping rooms

  // R is Room<S, P, D>. Every hook takes what happened first and a context last; see Hook context.
  onCreate?(context: CreateContext<R>): void | Promise<void>;  // { room, previous, ... }
  onWake?(wake: WakeInfo, context: HookContext<R>): void | Promise<void>;  // { elapsed, savedAt, reason, slept }
  onAlarm?(alarm: AlarmInfo, context: HookContext<R>): void | Promise<void>;  // { name, at, scheduledAt, retry }
  onJoin?(connection: Connection, context: HookContext<R>): void | Promise<void>;
  seesPresence?(viewer: Connection, entry: PresenceEntry, context: HookContext<R>): boolean; // see Presence
  onMessage?(message: unknown, context: MessageContext<R>): void | Promise<void>;  // { room, connection, unreliable, viewTick, ... }
  onLeave?(connection: Connection, context: LeaveContext<R>): void | Promise<void>;  // { room, left, ... }
  onPlayerLeave?(player: string, context: PlayerLeaveContext<R>): void | Promise<void>;  // { room, reason, ... }
  onTick?(context: TickContext<R>): void | Promise<void>;  // { room, dt, ... }; needs tickRate
  onHibernate?(context: HookContext<R>): void | Promise<void>;
  fetch?(request: Request, context: HookContext<R>): Response | Promise<Response>;  // see Requests from your backend
  writes?: { [kindName: string]: (write: { [N in WritableOf<K>]?: ValuesOf<K>[N] }, context: WriteContext<R, K>) => Partial<ValuesOf<K>> | undefined };  // one per kind K of P and E with writable fields, at most; context { room, connection, entity, ... }
  calls?: { [name: string]: (args: Args, context: CallContext<R>) => Reply | Promise<Reply> };  // one per call the schema declares; context { room, connection, viewTick, ... }; see Calls
  events?: { [kindName: string]: (event: ValuesOf<K>, context: EventContext<R>) => void | Promise<void> };  // one per event kind K of V, at most; context { room, player, connection, ... }; needs stepper
}
```

### Hook context

Every hook, call handler, write handler, event handler and bot hook, and the functions
of `interest`, `audiences`, `voice` and `seesPresence`, takes what it's about first
and a context object last, which carries the room and the room code's
environment:

```ts nocheck
interface HookContext<R = Room> {
  room: R;
  env: Readonly<Record<string, string | undefined>>;  // the project's secrets by name
  signal: AbortSignal;  // aborts once the room has hibernated or stopped
}
interface CreateContext<R> extends HookContext<R> { previous: PreviousRoom | null }  // see onCreate() in Hooks
interface PreviousRoom { deletedAt: number; reason: "retention" | (string & {}) }  // deletedAt in ms since the Unix epoch; compare reason with "retention"
interface MessageContext<R> extends HookContext<R> { connection: Connection; unreliable: boolean; viewTick: number }
interface LeaveContext<R> extends HookContext<R> { left: boolean }
interface PlayerLeaveContext<R> extends HookContext<R> { reason: PlayerLeaveReason }
type PlayerLeaveReason = "left" | "timeout" | "hibernate";  // client.close() or a bot removed; the grace ran out; the room is about to hibernate
interface TickContext<R> extends HookContext<R> { dt: number }
interface WriteContext<R, K> extends HookContext<R> { connection: Connection; entity: RoomEntity<K>; elapsed: number | undefined }  // ms since this connection's last applied write to it
interface CallContext<R> extends HookContext<R> { connection: Connection; viewTick: number }
interface EventContext<R> extends HookContext<R> { player: string; connection: Connection | undefined }  // player's connection; undefined for a bot
```

Destructure what a hook uses, `onJoin(connection, { room })`, and leave
out the rest, so a hook keeps working when its context has more
fields than it reads. `env` holds the project's secrets, as `irt secrets set`
stores them; under `irt dev` it's the shell's environment, without the
names IRT reserves. `signal` aborts once the room has hibernated or
stopped, after `onHibernate()` has run, so pass it to an outbound
`fetch()` the room shouldn't wait for after that. Each start or wake has
a new one. See [Runtime](#runtime).

`defineRoom()` throws a `RangeError` for a `tickRate` outside 1 to 120, a
`privateRetention` that isn't a positive number of milliseconds or
`"forever"`, or a `sleep.after` that isn't a positive number of
milliseconds, and an `Error` for a `writes` key that isn't the private
kind or an entity kind with writable fields, an `events` key that isn't
an event kind in the schema's `events` or `events` without a `stepper`,
and for `onTick()`, a
`stepper`, a `history` or a bot behaviour with a `tick` hook in a room
without a `tickRate`; the types reject those too.

### With or without ticks

Give a room a `tickRate` when it simulates: something changes every
moment whether or not players act, as in physics, movement that
clients predict or interpolate, or a timer counted in ticks. It runs
`onTick()` that many times a second and sends what changed once per tick.

Leave `tickRate` out when the room only changes because a player did
something, as in a board, card or turn-based game, a chat or a shared
editor. A room without ticks sends what its code changed as soon as
that code yields, so a move reaches the other players, and a call's
reply its caller, one round trip after the player made it, at no cost
while nothing happens. Under a steady stream of writes, such as many
players painting one canvas, it sends at most one update every 16
milliseconds, with what changed since and the replies to the calls
that changed it. Its `room.tick` stays 0 and `room.tickRate` is 0. It
returns the definition
without `E` and `V`, which only type `writes` and `events`.

### Hooks

| Hook | Runs | If it throws |
|---|---|---|
| `onCreate()` | once, when the room starts with no room state. `previous` is `{ deletedAt, reason: "retention" }` when the room was created within 30 days of IRT deleting a room with its ID for its [retention](/docs/room/guides/hibernation#retention), else `null` | the room stops; a `CallRejected` refuses the room, which isn't created, and its connections close with 4002 |
| `onWake()` | when the room starts from room state: after hibernating, or after its room host restarted. `savedAt` is the wall-clock time room state was last written (its last tick with changes, or its hibernation) and `elapsed` the milliseconds since, never negative; see [Offline progress](/docs/room/guides/hibernation#offline-progress). `reason` is what woke it: `"connect"`, `"api"` (a server API call), `"alarm"` or `"message"` (a held connection of a sleeping room sent something or closed); `slept` is `true` for a room that went to sleep, whose connections are back in `room.connections` with their `data`; see [Sleeping rooms](#sleeping-rooms) | the room stops |
| `onAlarm()` | when one of the room's alarms is due, active or hibernated, once for each; see [Alarms](#alarms) | it runs again after 2, 4, 8, 16, 32 and 64 seconds, then the alarm is dropped; logged; the room keeps running |
| `onJoin()` | when a connection opens, including each reconnect. After a room host crash it runs again for every player who reconnects, with no `onLeave()` before it, while their entities from before still exist | that connection closes with 4006, with a `CallRejected`'s message as the reason; the room keeps running |
| `onMessage()` | for each message from a connection | the error is logged with the room, player and tick, the message is dropped, the room keeps running |
| `onLeave()` | when a connection closes, a dropped network included, and for each open connection before the room hibernates, except when it goes to sleep. Never after a crash. `left` is true only when the player's client closed with `client.close()`; see [Quit or dropped](#quit-or-dropped) | logged; the room keeps running |
| `onPlayerLeave()` | once when a player's presence ends: at once after the player's client closed with `client.close()`, else `PRESENCE_GRACE`, 10 seconds, after its last connection dropped with no new one. Each kind's `onOwnerLeave` applies to what the player still owns once the hook returns or first awaits; see [Ownership](/docs/room/guides/ownership#when-the-owner-leaves). Until the hook first awaits, the player's entry is still in `room.presence`, `connected` false, so its name is there to read; the entry no longer holds a seat, so `room.bots.add()` can fill it. Before the room hibernates it runs for every player still in presence, after `onLeave()` for each connection, with every presence entry `connected` false. `reason` is `"left"`, `"timeout"` or `"hibernate"`; a forfeit or penalty here must skip `"hibernate"`, or a hibernation ends every match. Never after a crash. The place to delete a player's avatar | logged; the room keeps running |
| `onTick()` | each tick, after the stepper, with `dt = 1 / tickRate` seconds; only in a room with a `tickRate` | the room stops |
| `onHibernate()` | before the room saves its room state and leaves its room host | the room stops |
| `fetch()` | for a request to the server API's `/projects/{p}/rooms/{id}/fetch/*`, waking the room first; the `Response` it returns, or its promise resolves to, is the API's response. See [Requests from your backend](#requests-from-your-backend) | the request gets a `500 room_error` response with the message, logged; a `CallRejected` gets a `422 room_error` response, not logged |
| `calls[name]` | for each client `room.calls.name(args)`, as it arrives, after the room checks its args against the call's fields or `parse`; its return value or what its promise resolves to, JSON or bytes, is the reply. See [Calls](#calls) | the client's call rejects with the error's message; logged unless it's a `CallRejected`; the room keeps running |
| `events[kind]` | for each event of that kind the stepper's step emits, after the whole step and before `onTick()`, in the order emitted, once each, so it sees every player's state after the step and the stepper sees its writes next tick; `player` is the event's `by`, and `connection` that player's connection, the one whose input was stepped this tick or else their open one, `undefined` for a bot or a player with no open connection; its time counts toward the stepper's phase of the tick profile. See [Steppers](#steppers) | the room stops |
| `writes[kind]` | for each owner write to an entity of that kind, at the start of the tick before the stepper, or earlier, right before a call, message or `onLeave()` of the writer's connection that comes after the write; in a room without ticks, as the write arrives; it returns the fields to apply, or undefined to reject. A kind without one applies writes as sent. Synchronous. See [Ownership](/docs/room/guides/ownership) | logged; the write is rejected and the owner corrected |

A room that stops reports the error; other rooms in the room host keep
running. Deployed, its connections close with 4008 and their reconnects
wake it from its room state, after a wait of 1 second after its first
stop and 2 after its second; a room that stops 3 times in a row, the
second and third within a minute of waking, closes them with 4007 and doesn't wake on that
build for 5 minutes, or until another build goes live. Under `irt dev`
and `@irtio/testing` it closes them with 4007 at once. Errors in the stepper,
in interest functions and in migrations also stop the room.

`onCreate()`, `onWake()` and `onHibernate()` may be async: the room starts, or
hibernates, once they resolve. `fetch()` and call handlers may be
async too: their reply waits for the promise. The other hooks may return
a promise, but the room doesn't wait for it; a rejection is handled as a
throw.

### Alarms

A room can ask to run code at a time, whether it's active or hibernated
then, and without a player connected:

```ts nocheck
export default defineRoom({
  calls: {
    endTurn(_args, { room }) {
      room.state.turnEndsAt = room.now() + 24 * 3600_000;
      room.setAlarm(room.state.turnEndsAt, { name: "turn" });
    },
  },
  onAlarm({ name, at, retry }, { room }) {
    if (name === "turn" && room.state.turnEndsAt <= room.now()) skipTurn(room);
  },
});
```

- **Named alarms.** `setAlarm(at, { name })` sets the alarm called
  `name`, replacing it if it's set, and `clearAlarm(name)` drops it.
  Without a name, `setAlarm(at)` and `clearAlarm()` set and drop the
  unnamed alarm, whose name is `""`. `room.alarm` is the unnamed alarm's
  time, and `room.alarms` lists every alarm set as `{ name, at }`,
  earliest first. A deadline per player or per thing, such as
  `` `move:${player}` ``, gets an alarm of its own.
- **Alarms are room state.** They survive hibernation and room host
  crashes, and are in `RoomState.alarm` and `RoomState.alarms`; a
  migration can't drop them. A call that sets one replies once it's
  held, as for any change to room state.
- **When they fire.** `onAlarm()` runs once for each alarm, at its time
  by `room.now()`, never early, and not later than the room host can run
  it. Alarms due together run one at a time, earliest first, then by
  name, each waiting for the last `onAlarm()`'s promise. A hibernated
  room wakes for its earliest alarm, with `onWake()`'s `reason` set to
  `"alarm"`, and then runs `onAlarm()` at once. When it can't wake in time, as when
  the project is out of credit or a wake would pass `maxActiveRooms`,
  it runs at the next wake with `at` in the past; the alarm's own wake
  is tried again at growing intervals, from a minute to an hour. `at` is the time the alarm was set to, and `scheduledAt` is
  the same.
- **At least once.** An alarm is cleared once its `onAlarm()` returns or
  its promise resolves, unless it set the same alarm again. Setting it
  again to the same time once that time has come doesn't count. A room
  host that crashes inside it runs it again, so make it safe to repeat.
- **Retries.** An `onAlarm()` that throws runs again for that alarm
  after 2, 4, 8, 16, 32 and 64 seconds (`ALARM_RETRIES`), with `retry`
  counting from 0, then the alarm is dropped and the error logged. Other
  alarms run on time meanwhile. One that set the same alarm again before
  throwing keeps it and isn't retried, unless it's already due, which
  runs on the same schedule.
- **Limits.** `setAlarm()` throws a `RangeError` for a time more than 365
  days ahead (`MAX_ALARM_AHEAD`) or one that isn't a finite number, for
  a name longer than 100 characters (`MAX_ALARM_NAME`), and for a new
  alarm when 1000 are set (`MAX_ALARMS`), the unnamed one included. A
  name that isn't a string, or options that aren't an object, throw a
  `TypeError`. A time in the past
  fires at once.
- **What it costs.** A room that wakes for an alarm with no one
  connected hibernates again as soon as the alarms due are done, and is
  billed at least 30 seconds for the wake. A room with no connections
  stays active while an alarm is less than 2 minutes away, unless it runs
  a build that isn't live: then it hibernates to move to the live one. A pending
  alarm counts as activity for the room's retention.
- **Many alarms at once.** Alarm wakes are limited to 50 a second per
  project, so thousands of rooms with an alarm at the same time, such as
  a daily reset, run late. Add a few minutes of jitter to such times.

`irt dev`, `@irtio/testing` and the self-hosted room host fire alarms in
process; in `@irtio/testing` they follow the test clock, so
`room.host.advance()` reaches them.

### Sleeping rooms

A room can hibernate while its players stay connected: it sleeps, the
router holds their connections, and the next thing a player does wakes
it. No one leaves, and time asleep costs no room-hours. It suits
turn-based and board games, chat, presence pages and lobbies, where
players stay connected but little happens.

```ts nocheck
export default defineRoom({
  sleep: { after: 60_000 },
  onWake({ reason, slept }, { room }) {
    // reason "message": a held connection sent something; slept: true
  },
});

room.hibernate({ keepConnections: true });   // sleep now, once no call is in flight
```

- **Opt in.** With `sleep.after`, the room sleeps once it has gone that
  long with no frame from any client but a ping, nothing sent,
  broadcast or stored, no call or server API request in flight, and no
  player's presence in its grace. Without it, a room sleeps only through
  `room.hibernate({ keepConnections: true })`. Opting in promises that the room keeps every deadline
  in [alarms](#alarms), not in `setTimeout()` or by counting ticks, and
  keeps in room state, or rebuilds in `onWake()`, anything else it needs.
- **What's kept.** Presence, and each connection with its `data` as JSON
  of at most `MAX_SLEPT_DATA` (4 KB); a connection's `data` over that,
  or that doesn't serialize, wakes as `{}` and the room logs it.
  `onLeave()` and `onPlayerLeave()` don't run; `onHibernate()` does, after
  the owner writes the room holds are applied through `writes`.
- **What wakes it.** A message, call, owner write or presence status
  from a held connection, which the router holds and delivers after the
  wake, in order; a held connection closing, so the others see the
  player leave; a new connection; an alarm; a server API call.
  Unreliable messages and inputs are dropped while it sleeps, and the
  router answers pings. When the last held connection closes, the room
  stays asleep, and its next wake runs `onLeave()` for everyone it saved;
  a room with retention `"none"` wakes instead, so it can be deleted.
- **At the wake.** Each connection comes back with a new ID and its
  `data`, without `onJoin()`. `onWake()` runs with `slept: true`, then
  what they sent, then ticks resume and every client gets a full state
  update. A saved connection that didn't come back can still come back
  for 10 seconds; after that `onLeave()` runs for it and its player
  leaves presence.
- **Alarms.** A pending alarm doesn't stop a sleep, however near: the
  room wakes for it at its time with its connections held, billed as
  any wake, and waits as any alarm wake does when the project can't
  wake a room then, such as at `maxActiveRooms`. A wake bills its length, `sleep.after` included, and at
  least 30 seconds, so sleep saves room-hours on quiet gaps longer than
  both `sleep.after` and about 30 seconds; see
  [When sleep pays](/docs/room/guides/hibernation#when-sleep-pays).
- **When it doesn't sleep.** The host can refuse, as for an empty room
  whose retention is `"none"`. A room with `sleep.after` asks again
  after its next idle period; one that asked with
  `room.hibernate({ keepConnections: true })` stays awake until it asks
  again.
- **Limits.** A project's sleeping rooms hold at most
  `limits.maxSleepingConnections` connections at once, 10,000 by
  default; past it, a room that sleeps closes its connections with
  4011, as `room.hibernate()` does. A held connection may send 64
  messages or 256 KB before its room wakes; past it, it closes with
  4006.
- **What it costs.** Every wake is billed at least 30 seconds, so a room
  that sleeps after every message pays 30 seconds a
  message; `sleep.after` avoids that. Held connections are metered and
  cost nothing; see [Credit](/docs/hosting/limits#credit).

Clients of `@irtio/client` see `room.asleep` and the `sleep` and `wake`
events; calls made while the room sleeps are answered after it wakes.
`irt dev`, `@irtio/testing` and the self-hosted room host hold sleeping
rooms' connections in process, as the router does.

Order within a tick: owner writes are applied through `writes`, then
the stepper runs with this tick's inputs, then the `events` handlers for
what it emitted, then `onTick()`, then the state
update goes to every connection, then input acks. Messages and calls are
handled as they arrive, between ticks, and their changes go out with the
next tick's state update. A connection's owner writes that came before
its message or call are applied first, through `writes`, so the handler
sees what the player wrote; other connections' writes wait for the
tick. A reliable message or a call always comes after the writes the
client made before it; an unreliable message can overtake them.

In a room without ticks, everything room code changes goes out in one
state update once the code yields, or at the end of 16 ms after the
room's last update when that was less than 16 ms before: a handler and what it does before
its first `await`, each part after an `await`, and every message that
arrived together. A call that changed room state replies right after
that update has saved it. Each connection's owner writes are applied
through `writes` as they arrive, and the update that follows sends the
result.

Work that doesn't belong to a simulation runs by the clock in every
room, not by the tick: a player's presence grace ending, with
`onPlayerLeave()` and each kind's `onOwnerLeave` rules, `onAlarm()`, voice
mutes expiring, adding bots up to a fill level, and sleep. In a room
with ticks, what it changes goes out with the next tick.

A joining connection doesn't wait for a tick: it gets the full state as
soon as `onJoin()` has run, or once the promise an async `onJoin()` returns
settles. That update also sends every other connection the changes made
since the last update, so each connection still gets one ordered
stream. Join time is the round trip plus `onJoin()`, whatever the tick
rate.

Because `onLeave()` and `onPlayerLeave()` run before every hibernation and
`onJoin()` runs again after a crash, where a game keeps a player's data
decides what survives; see
[Where player data lives](/docs/room/guides/state-sync#where-player-data-lives).
A room that creates a player's entity in `onJoin()` should reuse the one
already there, and delete it in `onPlayerLeave()` rather than `onLeave()`,
so a dropped network and a reconnect within 10 seconds keep it. An
entity the player owns can instead use `onOwnerLeave: "delete"`, which
deletes it when its owner's presence ends:

```ts
// avatars.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Avatar = entity("avatar", { owner: "string", x: "f32" }, { key: "owner" });

export default defineRoom({
  schema: defineSchema({ entities: [Avatar] }),
  onJoin(conn, { room }) {
    if (!room.entities.get(Avatar, conn.player)) room.entities.create(Avatar, { owner: conn.player });
  },
  onPlayerLeave(player, { room }) {
    const avatar = room.entities.get(Avatar, player);
    if (avatar) room.entities.delete(avatar);
  },
});
```

After a room host crash the room restarts from room state with presence
empty, so `onPlayerLeave()` never runs for a player who doesn't come back.
A room that cares deletes, in `onTick()` or an alarm, avatars whose owner
has had no connection for a while.

### Quit or dropped

`left` on `onLeave()`'s context tells a player who quit from one whose network
dropped. A player who quit has no presence grace: their presence ends
at once, so `onPlayerLeave()` and `onOwnerLeave` remove a
quitter's avatar at once, and a dropped player still gets the 10
seconds to come back.

`left` is true when the client called `client.close()`, which a client
following a handoff without `stay` does too. It's false for a dropped
network, a kick or ban, any close by the router (such as 4012 when the
same player connects again), every `onLeave()` before a hibernation or
after a wake, and a connection that closed while its room slept.

Closing the tab or reloading isn't `client.close()`, so it's false. To
count closing the tab as quitting, close on `pagehide`:

```ts nocheck
// main.ts
addEventListener("pagehide", () => room.close());
```

A reload fires `pagehide` too, so a reloading player looks like one who
quit, and comes back as a new connection a moment later. Over
WebSocket the browser sends the close before the page goes; over
WebTransport it may not get out, and the room sees a drop.

A client decides when it leaves, so `left` is the player's word: a
player about to lose a fight can leave right before. Where leaving
mid-fight matters, ignore `left` or penalize it, for example by keeping
the avatar for the grace anyway, or by scoring a quit as a loss.

A `defineRoom()` module is one [room type](/docs/guides/concepts#rooms): the
project's only one, named `default`, when `irt.config.ts` has `room`, or
the type it's named under in `rooms`. Each type has its own schema,
`version` and `migrations`, so a lobby type and a match type migrate
their room state independently. A room never changes type, so room code
doesn't check it.

## Room

To type a helper that takes the room, use `RoomOf<typeof schema>`.
`Room<typeof schema>` is a type error, since `Room<S, P, D>` takes the
room's kinds, not its schema: `S` is the
shared state kind, `P` the private state kind and `D` the type of
`room.data`. A helper that hooks call types its parameter with the
kinds the schema was made from:

```ts
// helpers.ts
import { defineRoom, defineSchema, entity, type Room } from "@irtio/room";

export const Match = entity("match", { phase: "string" });
export const Seat = entity("seat", { seat: "u8" });
export const schema = defineSchema({ state: Match, private: Seat });

export function start(room: Room<typeof Match, typeof Seat>, player: string) {
  room.state.phase = "playing";
  room.private(player, { create: true }).seat = 1;
}

export default defineRoom({
  schema,
  onJoin: (conn, { room }) => start(room, conn.player),
});
```

Leave out `P` only when the
schema has no private kind; `D` can be left out whatever the room's
`data`. `RoomOf<typeof schema>` is the same type from the schema
itself, and `RoomOf<typeof schema, D>` types `room.data` too:

```ts
// score.ts
import type { RoomOf } from "@irtio/room";
import { schema } from "./helpers.js";

export function finish(room: RoomOf<typeof schema>) {
  room.state.phase = "over";
}
```

`CallsOf<typeof schema>`, from `@irtio/client` or `@irtio/room`, is
the client's side of the schema's calls, the type of a client's
`room.calls`: an object with a function for each call, taking its args,
or nothing for a call declared without args, then optional
`{ timeout, signal }`, and resolving to its reply. Use it to type
client code that makes calls without holding the whole client, and to
pass it fakes in tests:

```ts
// shop.ts
import { call, type CallsOf, defineCalls, defineSchema } from "@irtio/client";

export const schema = defineSchema({ calls: defineCalls({ buy: call({ item: "string" }).returns<{ coins: number }>(), quit: call() }) });

export async function buySword(calls: CallsOf<typeof schema>): Promise<number> {
  const { coins } = await calls.buy({ item: "sword" });
  if (coins === 0) await calls.quit();
  return coins;
}

// With a connected client: buySword(room.calls)
console.log(await buySword({ buy: async () => ({ coins: 0 }), quit: async () => {} }));
```

```ts nocheck
interface Room<S, P, D> {
  readonly project: string;
  readonly id: string;
  readonly joinCode: string | null; // the code createRoom gave the room, or null
  readonly meta: unknown;           // the meta the room was created with, or null; fixed for its life
  readonly creator: string | null;  // the player whose client created the room, or null
  readonly from: Handoff | null;    // the handoff that created the room, or null
  readonly tick: number;           // see Ticks; kept across hibernation
  readonly tickRate: number;
  now(): number;                   // wall-clock ms; follows @irtio/testing's clock, unlike Date.now()
  readonly entities: Entities;
  readonly presence: Presence;     // who's in the room; see Presence
  readonly bots: Bots;             // add(behaviour, opts?), remove(bot), fill(players, behaviour), get(player), size; see /docs/room/guides/bots
  readonly maxPlayers: number;     // the seats, which people and bots fill together
  readonly state: RoomEntity<S>;   // shared state every connection sees
  private(connection: Connection, opts?: { create: true }): RoomEntity<P>; // create changes nothing: a connection's player has it
  private(player: string): RoomEntity<P> | undefined;            // by player ID, connected or not
  private(player: string, opts: { create: true }): RoomEntity<P>; // creates it with defaults if missing
  privatePlayers(): string[];      // the player IDs that have private state
  readonly connections: ReadonlyMap<number, Connection>;
  readonly data: D;                // yours, for this room; not synced, not saved in room state
  send(connection: Connection, message: unknown, opts?: { unreliable?: boolean }): void;
  broadcast(message: unknown, opts?: { unreliable?: boolean; except?: Connection; seeing?: RoomEntity }): void;  // seeing: only to those that see it
  sees(connection: Connection, entity: RoomEntity): boolean;  // in the last state update sent to it; see Interest
  kick(connection: Connection, reason?: string): void;  // 4006
  ban(player: string, opts?: { reason?: string; expiresAt?: number; for?: number; network?: boolean }): void; // 4014, kept in room state
  unban(player: string): boolean;
  bans(): RoomBan[];               // { player, reason, expiresAt: number | null }, unexpired
  muteVoice(player: string, opts?: { expiresAt?: number }): void;  // kept in room state, at most 10,000; see Voice chat
  unmuteVoice(player: string): boolean;
  voiceMutes(): RoomMute[];        // { player, expiresAt: number | null }, unexpired
  hibernate(opts?: { keepConnections?: boolean }): void;  // keepConnections: sleep; see Sleeping rooms
  setPublic(isPublic: boolean): void;  // on or off quick join and the public list
  setAlarm(at: number, opts?: { name?: string }): void;  // wall-clock ms; replaces the alarm of that name; see Alarms
  clearAlarm(name?: string): void;
  readonly alarm: number | undefined;  // the unnamed alarm's time, or undefined
  readonly alarms: readonly Alarm[];   // { name, at } for every alarm set, earliest first; "" is the unnamed one
  handoff(opts: HandoffOptions): Promise<{ room: string; type: string }>;  // move people to another room; see Lobbies and parties
  rewind<K, F>(history: History<K, F>, tick: number): ReadonlyMap<number, PastEntity<K, F>>;  // see History
  record(opts?: { id?: string; private?: boolean; messages?: boolean }): string;  // starts a replay; see Replays and clips
  stopRecording(): void;
  readonly recording: string | undefined;  // the replay being recorded
  clip(opts: { seconds: number; id?: string; share?: boolean }): string;  // keeps the last 1 to 60 seconds; returns the ID
  playerData(player: string): PlayerData;   // a player's data across rooms; see Player data, collections and leaderboards
  collection(name: string): Collection;     // a collection declared in irt.config.ts
  leaderboard(name: string): Leaderboard;   // a collection with leaderboard settings
}

interface Connection {
  readonly id: number;             // unique among the room's open connections; new on each reconnect
  readonly player: string;         // the token's sub, or "guest:<random>"
  readonly meta: unknown;          // the token's meta claim, or null
  data: Record<string, any>;       // yours; not room state, but kept through a sleep as JSON
  readonly viewTick: number;       // when the player saw what they aimed at in this tick's input, in ticks; see below
  readonly reckonTick: number;     // when their client drew reckoned entities for this tick's input, in ticks
  readonly input: unknown;         // the input applied this tick, in the stepper and onTick; see below
  readonly rtt: number | undefined; // the client's lowest recent round trip in ms, as it reports it
  readonly protocol: number;       // the client protocol the connection speaks
  readonly handoff?: { from: string; data: unknown } | null;  // the room a handoff brought it from, and the data it gave; see below
  readonly network?: string;       // opaque, one per IPv4 address or IPv6 /64 a day; for cooldowns, see ban() below
}

interface HandoffOptions {
  players: Iterable<string | { player: string; data?: unknown }>;  // people connected to this room, by ID or presence entry, each with optional data
  to: { type: string; quickJoin?: boolean; meta?: Record<string, unknown>; room?: string };
  stay?: boolean;                  // keep them connected here too; default false
}

interface Handoff {
  lobby: string;                   // the room they came from
  players: { id: string; name: string; status: unknown }[];  // with the presence they had there
  bots: { id: string; name: string; status: unknown }[];     // a lobby's bots, already in room.bots
  behaviour?: string;              // the behaviour those bots run
}
```

- **`meta` and `creator`.** `meta` is what `createRoom()`, the server
  API or a quick join gave the room. `creator` is the player whose
  client created it: through `createRoom()` or `quickJoin()` with a
  player token, or by connecting to a room that didn't exist, guests
  included. A guest's `createRoom()` or `quickJoin()` sends no token, so
  that room has none, nor does one created through the server API or by
  a handoff. Both are the same after every wake.
- **`handoff()`** asks the router to move people connected to this
  room into another room: a new private room of `to.type` with
  `to.meta`, with `quickJoin` a public room of it whose `meta`
  matches, with space for all of them, or with `to.room` the room of
  that ID, joined as it is, running, asleep or hibernated, or created
  as a private room of `to.type` as connecting to the ID would, whether
  or not clients may create rooms. A person given as `{ player, data }`
  takes `data`, JSON of at most 4,096 bytes (`MAX_HANDOFF_DATA`), to the
  next room, which reads it in `connection.handoff`. The router holds a seat there for
  each and tells their clients, which connect by themselves and leave
  this room unless `stay` is set. It resolves to the new room's ID and
  type once they've been told. It rejects, sending nothing, with a
  `TypeError` for a `to.type` that isn't a string, a `to.meta` that isn't
  an object, a `to.room` that isn't a room ID or comes with `quickJoin`
  or `meta`, `data` that doesn't serialize as JSON, or a bot, an `Error`
  for a player who isn't connected, and a `RangeError` when `players`
  names nobody or a person's `data` is over 4,096 bytes; and with `HandoffFailed`, whose `reason` is `players` (none of them was
  still connected), `limit` (one of these: the project is at
  `limits.maxRooms`; the handoff would create or wake a room, and a
  person in it was already handed off that way 3 times in the last
  minute; or such handoffs moved people from one client address 30
  times in the last minute; or the handoff goes into a room that's
  already active and a person in it was handed into active rooms 60
  times in the last minute. The people over any of these are in
  `players`, so a retry can leave them out), `spending`, `unavailable` (the
  room couldn't be made, another region holds the room `to.room` names,
  or the router didn't answer within 15 seconds) or `invalid` (as for a
  `to.room` of another type, or people over 64 KB of JSON with their
  names, statuses and data), and nobody moves. See
  [Lobbies and parties](/docs/room/guides/lobbies#from-your-own-room-code).
- **`from`** is set in a room a handoff created, from a lobby or another
  room's `handoff`, before `onCreate()` and after every wake; it's `null`
  otherwise, and in a room a handoff's quick join or `to.room` reached. A lobby's bots are in `room.bots` with their IDs, names and
  statuses before `onCreate()`, running `from.behaviour`.
- **`connection.handoff`** is `{ from, data }` on the connection a
  handoff's seat let in, from `onJoin()`: the lobby or room the player
  came from and the `data` it gave them, or `null`. It's `null` on any
  other connection, including a reconnect and one reopened after a
  sleep, so keep what the room needs in its own state. Only the router
  passes it on; a client can't forge it. Hosted rooms run the newest
  runtime, so `to.room`, `data` and `connection.handoff` work there for
  any build; `irt dev` and `@irtio/testing` need `@irtio/room` 5.5.
- **`rtt`** is what the client reports in its pings, undefined until
  its first. A client can lie
  about it, as about its view tick, so cap what a game gives for it,
  such as the latency a rhythm hit is judged with.

- **View tick.** Each input carries the time, in ticks to 1/256 of a
  tick, of the room state the player was looking at when they sent it:
  when their client last drew remote entities with `room.interpolate()`,
  behind the input's tick by the round trip and the client's
  interpolation delay. `viewTick` is that time for the input applied
  this tick, or the last one applied, and never more than
  `MAX_REWIND_MS` (1000 ms) behind the room. It has a fraction, so don't
  use it as a map key or compare it with `===`. Rewind to it with
  [`room.rewind()`](#history) to check a hit against what the shooter
  saw. Messages and calls carry their own, as `viewTick` on the context
  of `onMessage()` and of a call handler.
- **Reckon tick.** `reckonTick` is when the client drew the entities it
  draws with `prediction.reckon()`, from two ticks before the input's
  tick up to the tick before. Rewind a reckoned kind to it, in `onTick()`.
- **Input.** `input` is the input applied this tick, as the stepper's
  `parseInput()` returned it, or `undefined` when the player sent none for
  this tick or the room has no stepper. It's set before the stepper runs
  and cleared after `onTick()`, so `onTick()` can act on a shot in the input
  with the `viewTick` it was aimed at. It's `undefined` between ticks.
- **Messages.** A `Uint8Array` is sent as a binary message; anything else
  as JSON. A message is at most 64 KB; `send()` and `broadcast()` throw a
  `RangeError` over that. `unreliable: true` sends a WebTransport
  datagram, or over WebSocket in order with stale ones dropped. A
  message goes out when it's sent, before the state update with the
  changes made in the same tick or handler, so a reliable one reaches
  clients ahead of those changes; an unreliable one over WebTransport
  can arrive before or after any state update. Clients
  may send at most 240 messages per second; over that the router closes
  them with 4005.
- **Private state** is kept by player ID, so a player who reconnects or
  rejoins gets theirs back. It's created with defaults at the player's
  first join, and dropped once the player has been away for the room's
  `privateRetention` of wall-clock time, hibernated time included,
  checked on wake and every 30 seconds. A player connected when the
  room slept counts as connected while it sleeps. `privateRetention` defaults to
  `PRIVATE_RETENTION`, 24 hours, so a room many players pass through
  doesn't keep everyone's forever; `"forever"` keeps it as long as the
  room.
- **`private(player)`** with a player ID works whether or not the
  player is connected: give an item to a teammate who's away, credit
  loot to a player who dropped, or grant one from `fetch()`. It
  returns `undefined` for a player with no private state, and creates
  nothing, so a mistyped or hostile ID from a message doesn't allocate
  room state. `private(player, { create: true })` creates it with
  defaults, as the player's first join would, so a backend can grant an
  item before the player ever joins; its retention then counts from that
  moment until the player connects. Only create for IDs you trust: with
  `privateRetention: "forever"`, state created for an ID that never
  joins is never dropped. A changed field reaches the player when
  they're connected, and is in room state either way. A player ID that's
  empty or over 256 characters throws a `TypeError`. With a connection,
  `private(conn)` returns that connection's state, which its player
  always has from their first join, so `{ create: true }` is allowed
  there and changes nothing. It throws an `Error` when the player has
  none, which can't happen while the connection is open.
  `privatePlayers()` lists the player IDs that have private state, the
  connected ones and bots included.
- **`kick(connection, reason?)`** closes the connection with 4006. The
  client doesn't reconnect by itself, but the player can join again.
  `reason`, at most `MAX_CLOSE_REASON` (123) UTF-8 bytes or it throws,
  reaches the client as `IrtError.reason`. `onLeave()` runs for the
  connection. A connection kicked before its first state update, as from
  `onJoin()` before any `await`, never shows in any client's presence.
- **`ban(player, { reason, expiresAt })`** bans a player from this room
  only: their open connections close with 4014 and `reason`, and later
  ones are closed the same way before `onJoin()` runs or presence shows
  them. `expiresAt` is wall-clock milliseconds, as `Date.now()` gives;
  without it the ban lasts until `unban()`. Bans are kept in room state, so
  they survive hibernation, and they're in `RoomState.bans`; a migration
  can't drop them. A room holds `MAX_ROOM_BANS` (10,000). `for` is a
  duration in milliseconds in place of `expiresAt`. With `network: true`
  the router also turns away connections to this room from the networks
  the player is connected from, whatever player ID they use, with 4014
  and the reason `a player on this network is banned from this room for
  a time`, until the ban lifts, which must be within `MAX_NETWORK_BAN`
  (3 days) or it throws a `RangeError`. A school, a VPN or a mobile
  carrier puts many players on one network, so keep network bans short.
  `unban()` lifts a network ban even after the player's own ban ended.
  Banning again with `network` while the player is away moves the
  network ban's end. `connection.network` is an opaque string, the same
  for every connection from one IPv4 address or IPv6 /64 to the project
  on one UTC day, never the address, for cooldowns a new guest ID
  doesn't reset; it differs across midnight UTC and between a device's
  IPv4 and IPv6. To keep a player out of
  every room of the project, ban them from your backend, the dashboard or
  the CLI; see [Moderation](/docs/hosting/moderation).
- **`hibernate()`** hibernates the room now. Open connections run
  `onLeave()` and are closed with 4011; their clients don't reconnect by
  themselves. Server API requests the room is still answering finish
  first, so a `fetch()` that calls it still sends its response, and what
  it writes is in the room state. Requests that arrive meanwhile get an
  error. With `keepConnections: true` the room goes to sleep instead:
  it hibernates while the router holds its connections; see
  [Sleeping rooms](#sleeping-rooms).
- **`setPublic()`** puts the room on quick join and the public room list,
  or takes it off them, whether it's active or hibernated, until room
  code sets it again; `public` in `createRoom()` sets it at first, and a
  room created private can set it too. A turn-based game takes itself
  off once its seats are taken, or a hibernated game in progress is
  where quick join sends the next stranger. It stops new picks only: a
  quick join that returned the room's ID shortly before can still connect
  for 10 seconds, so a full or started room refuses late joiners in
  `onJoin()`, with `kick()`. Joins by ID or join code are unaffected, and
  `GET` of the room shows the new `public`. Throws for anything but a
  boolean.

  ```ts nocheck
  onJoin(conn, { room }) {
    if (room.connections.size > 2) return room.kick(conn, "the game is full");
    if (room.connections.size === 2) room.setPublic(false);
  },
  ```
- **Alarms.** `setAlarm(at)` asks for `onAlarm()` at `at`; see
  [Alarms](#alarms).
- **Replays.** `record()` starts recording what a connection that sees
  everything would see, without private state unless `private: true`,
  and returns the replay's ID; it stops at hibernation and must be
  started again in `onWake()`. `clip()` keeps the end of the recording as a
  clip; replays and clips are kept a day. Both throw past their limits. See
  [Replays and clips](/docs/room/guides/replays).
- One connection per player: when a player connects again, the older
  connection closes with 4012 and `onLeave()` runs for it before `onJoin()`
  for the new one. The older client doesn't reconnect.

## Player data, collections and leaderboards

```ts nocheck
interface PlayerData {
  get<T>(key: string): Promise<{ value: T; version: number } | undefined>;
  set(key: string, value: unknown, opts?: WriteOptions): Promise<{ version: number }>;
  increment(key: string, by?: number, opts?: { once?: string }): Promise<number>;   // creates the key at 0
  delete(key: string, opts?: WriteOptions): Promise<boolean>;
  list(): Promise<{ key: string; value: unknown; version: number }[]>;
  refresh(): Promise<void>;                                  // drops what the room's cache holds
}

interface Collection {
  get<T>(id: string): Promise<Entry<T> | undefined>;
  put(entry: { id?: string; value: unknown; meta?: Meta; score?: number | null; owner?: string | null; version?: number; once?: string }): Promise<{ id: string; version: number }>;
  list(opts?: { where?: Meta; owner?: string; order?: EntryOrder; limit?: number; after?: string | null }): Promise<{ entries: EntrySummary[]; next: string | null }>;
  delete(id: string, opts?: WriteOptions): Promise<boolean>;
  refresh(): void;
  of(player: string): Collection;   // a player's entries, in a player-scoped collection
  readonly name: string;
  readonly player?: string;         // the player of(), if any, named
}

interface Leaderboard {
  submit(player: string, score: number, opts?: { meta?: Meta; once?: string }): Promise<{ period: string; score: number }[]>;
  top(opts?: { period?: string; limit?: number; after?: string | null }): Promise<{ entries: RankedEntry[]; next: string | null }>;
  around(player: string, opts?: { period?: string; count?: number }): Promise<{ rank: number; entries: RankedEntry[] } | undefined>;
  delete(player: string, opts?: { once?: string }): Promise<boolean>;
  refresh(): void;                 // does nothing: leaderboard reads aren't cached
  readonly name: string;
}

type Meta = Record<string, string | number | boolean>;   // flat, at most 1 KB
// `version` must match, 0 meaning none. A write with a `once` key the project used in the last
// day resolves as the first did without writing again; see Player data.
interface WriteOptions { version?: number; once?: string }
type EntryOrder = "score" | "-score" | "created" | "-created" | "updated" | "-updated";
interface EntrySummary { id: string; meta: Meta; score: number | null; owner: string | null; version: number; created: number; updated: number }
interface Entry<T> extends EntrySummary { value: T }
interface RankedEntry { rank: number; player: string; score: number; meta: Meta; updated: number }
```

Player data is per player per project, so it outlives every room;
collections and leaderboards are per project, declared under
`settings.data` in `irt.config.ts`. A collection's `scope` makes it
per player or per room instead; see
[Scopes](/docs/room/guides/player-data#scopes). The guide is
[Player data, collections and leaderboards](/docs/room/guides/player-data).

- **Values** are JSON or a `Uint8Array`, at most 64 KB. A player has at
  most 256 keys and 1 MB. Keys and entry IDs are 1 to 64 of
  `A-Z a-z 0-9 _ . : -`.
- **Versions** start at 1 and go up on every write. `version` on `set()`,
  `put()` and `delete()` makes the write fail with `E_VERSION` unless the key
  or entry has it; `0` means it must not exist. `increment()` takes none.
- **Lists** give at most 100 entries a page, 20 by default, without
  values; pass `next` as `after`. `where` matches `meta` keys by
  equality. Ties go by `id`; entries without a score come last in both
  `score` orders. `put()` replaces the whole entry and keeps `created`.
- **Leaderboards.** `submit()` applies the board's `keep` to every period
  it declares. `period` is `"all"` (the default), `"day"`, `"week"` or
  `"month"` for the current one in UTC, or a full name such as
  `"day:2026-11-06"`, `"week:2026-W45"` or `"month:2026-11"` for one of
  the three before it. Ranks go by score, then the earliest `updated`.
  `count` on `around()` is 0 to 10, default 2.
- **The cache.** A `get()` within 5 seconds of the room's last read or
  write of the same key or entry comes from memory, so the room sees its
  own writes at once and other writers' within 5 seconds. `refresh()`
  drops what the room holds of that player or collection. `list()`, `top()`
  and `around()` are never cached.
- **Errors.** Calls reject with `DataError` from `@irtio/room`, whose
  `code` is `E_INVALID`, `E_FORBIDDEN`, `E_UNKNOWN`, `E_VERSION`,
  `E_TYPE`, `E_QUOTA`, `E_LIMIT`, `E_SPENDING` or `E_UNAVAILABLE`; see
  [Errors](/docs/client/errors#data-calls). After `E_UNAVAILABLE` a
  write may or may not have happened: retry it with `version`. A room
  host whose parent is too old for data calls gets `E_UNAVAILABLE` for
  every one.
- A room makes at most 200 data calls a second and 64 at once.
- **Files.** A collection declares up to 4 file fields under `files`;
  room code puts files of up to 32 MB with `put()`'s `files`, reads one
  with its `bytes()` and hands players a URL with its `url()`. A field
  with `public: true`, in a global or player collection, gives each file
  a `publicUrl` on the project's site, which anyone can read without the
  room, images inline and anything else as a download; see
  [Public files](/docs/room/guides/player-data#public-files).

## Room data and module scope

A room host loads the room module once and runs many rooms of it, of
one build, in one process. So a variable at the top level of the
module, or of any module it imports:

- is shared by every room in that room host, which start, hibernate and
  stop independently of each other;
- outlives a room that hibernates, holding whatever it left there, and
  doesn't follow the room when it wakes in another room host;
- is lost when the room host restarts, crashes or drains.

Keep constants, schemas, steppers, `grid` objects and other code that
reads no room's data at module level. Keep a room's own derived data,
such as a lookup table built from its entities, in `room.data`: one
plain object per room, not synced and not saved in room state. It starts
as what `data()` returns, or `{}`, each time the room starts or wakes, so
build it in `onCreate()` and again in `onWake()`. `data()` also types it:

```ts
// spawns.ts
import { defineRoom, defineSchema, entity, type RoomEntity } from "@irtio/room";

const Spawn = entity("spawn", { team: "string", x: "f32", y: "f32" });
type S = RoomEntity<typeof Spawn>;

function byTeam(spawns: Iterable<S>): Map<string, S[]> {
  const out = new Map<string, S[]>();
  for (const s of spawns) out.set(s.team, [...(out.get(s.team) ?? []), s]);
  return out;
}

export default defineRoom({
  schema: defineSchema({ entities: [Spawn] }),
  data: () => ({ byTeam: new Map<string, S[]>() }),
  onCreate({ room }) {
    room.entities.create(Spawn, { team: "red", x: 0, y: 0 });
    room.entities.create(Spawn, { team: "blue", x: 100, y: 0 });
    room.data.byTeam = byTeam(room.entities.all(Spawn));
  },
  onWake(_wake, { room }) {
    room.data.byTeam = byTeam(room.entities.all(Spawn));
  },
  onJoin(conn, { room }) {
    const team = (conn.meta as { team?: string } | null)?.team ?? "red";
    conn.data.spawn = room.data.byTeam.get(team)?.[0];
  },
});
```

`room.data` holds entity objects safely: entities are new objects after
a wake, and so is `room.data`. Steppers don't get `room`; for data a
stepper needs, see [Entity IDs and lookups](/docs/room/guides/state-sync#entity-ids-and-lookups).
A stepper's own caches key by the `world` that `step`, `save` and `load`
get, one object per room; see [Steppers](/docs/room/guides/room-state#steppers).

## Calling your backend

Room code may call out over HTTPS with `fetch()`, to the game's own
backend or any public API. Authenticate with a [secret](/docs/tools/cli#irt-secrets),
which room code reads from `env` on a hook's context; `process.env` has
it too.

Deployed rooms have no network of their own, and `fetch()` goes
through an egress proxy without room code doing anything. The proxy
allows:

- `https://` URLs on port 443, by host name. An IP address in the URL,
  another port, and a host name that resolves to a private, loopback or
  link-local address are refused, and `fetch()` rejects.
- `fetch()` only. `http://` URLs, `node:http` and `node:https`, libraries
  built on them such as axios, WebSocket clients and raw sockets have no
  network.
- 64 connections open at once and 10 MB a second in both directions
  together, per VM, which runs many of a project's rooms. A connection
  idle for 5 minutes is closed.

Outbound traffic isn't billed. It is counted for
[acceptable use](/docs/hosting/acceptable-use), which bans running a proxy.
There's no timeout of IRT's own on a call, so pass one, as `backend.ts` does.

`irt dev`, `@irtio/testing` and the staging stack run rooms as processes
on the machine, where `fetch()` has the machine's network: `http://`,
other ports and `localhost` work there, and not when deployed.

IRT never retries a hook or a call, except `onAlarm()` when it throws, and
only `onCreate()`, `onWake()` and `onHibernate()` are awaited. So:

- Make every write safe to repeat, with an ID the backend recognizes: a
  `fetch()` can time out after the backend applied it.
- Send one room's calls one at a time when their order matters, such as
  a player's last save before the release that follows it.
- Wait for calls in flight in `onHibernate()`, so a room doesn't sleep
  with them unsent. `onLeave()` runs for every connection before it.

```ts
// backend.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Score = entity("score", { total: "u32" });

async function save(key: string | undefined, player: string, total: number, id: string): Promise<void> {
  const res = await fetch("https://api.example.com/scores", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ id, player, total }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`saving the score failed with ${res.status}`);
}

export default defineRoom({
  schema: defineSchema({ state: Score }),
  data: () => ({ calls: Promise.resolve() }),
  onLeave(conn, { room, env }) {
    const total = room.state.total;
    const id = `${room.id}:${conn.player}:${room.tick}`;
    room.data.calls = room.data.calls.then(() => save(env.BACKEND_KEY, conn.player, total, id)).catch((e) => console.error(e));
  },
  async onHibernate({ room }) {
    await room.data.calls;
  },
});
```

## Requests from your backend

A backend, or `irt rooms fetch`, sends a room HTTP requests through the
server API's `/projects/{p}/rooms/{id}/fetch/*`, which wakes the room if
it's hibernated. The room answers them with `fetch()`, as a Worker or
Deno handler takes HTTP: it gets a `Request` and returns a `Response`.

```ts
// grants.ts
import { CallRejected, defineRoom, defineSchema, entity } from "@irtio/room";

const Inventory = entity("inventory", { gems: "u16" });

export default defineRoom({
  schema: defineSchema({ private: Inventory }),
  async fetch(request, { room }) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/grant") {
      const { player, gems } = (await request.json()) as { player: string; gems: number };
      if (!Number.isInteger(gems) || gems < 1) throw new CallRejected("gems must be a whole number from 1");
      const inventory = room.private(player, { create: true });
      inventory.gems += gems;
      return Response.json({ gems: inventory.gems });
    }
    return new Response("not found", { status: 404 });
  },
});
```

- **The request.** Its URL is `https://room.invalid` followed by the
  path below `/fetch` and the query, so `POST .../rooms/r1/fetch/grant?x=1`
  is `https://room.invalid/grant?x=1`. It has the method, the body, and
  the headers the server API passes on; see
  [Room requests](/docs/http#room-requests). The server API's
  `Authorization` header and cookies never reach it, so a request that
  reaches `fetch()` came from someone with an API key for the project.
- **Never from a browser.** A page can't reach `fetch()`, deployed or
  under `irt dev`, which refuses a browser's request with `401`. Files
  for browsers go in a public file field instead.
- **The response.** Its status, body and some headers go back to the
  caller. A body is at most `MAX_FETCH_BODY` (1 MiB) each way.
- **Errors.** A `fetch()` that throws is logged, and the request gets a
  `500` with the error's message; one that throws `CallRejected` gets a
  `422`, and isn't logged. A room without `fetch()` answers `404`.
- **When it runs.** Between ticks, as the request arrives. What it
  changes is room state as usual. A room that calls `room.hibernate()`
  from `fetch()` still sends its response, and what `fetch()` wrote is in
  the room state it saves.

## Runtime

Room code runs on Node 24. It can rely on the web-interoperable globals
of the [WinterTC minimum common API](https://min-common-api.proposal.wintertc.org/),
as Workers and Deno have them: `fetch`, `Request`, `Response`,
`Headers`, `FormData`, `Blob`, `URL`, `URLSearchParams`,
`AbortController` and `AbortSignal`, `TextEncoder` and `TextDecoder`,
`crypto.subtle`, `crypto.getRandomValues()` and `crypto.randomUUID()`,
the streams, `structuredClone()`, `atob()` and `btoa()`, `setTimeout()`
and its kin, `queueMicrotask()`, `EventTarget` and `Event`,
`performance.now()` and `console`. Of Node's own modules it can rely on
`node:assert`, `node:buffer`, `node:crypto`, `node:events`, `node:path`,
`node:querystring`, `node:string_decoder`, `node:timers`, `node:url`,
`node:util` and `node:zlib`, and Node's globals such as `Buffer` and
`process`, which a project from `irt init` types with `@types/node`. The others, such as `node:fs`, `node:net`,
`node:http` and `node:child_process`, are there but a room host may not
offer what they reach: a room has no disk of its own, and its network is
`fetch()`; see [Calling your backend](#calling-your-backend). `irt build`
and `irt deploy` warn, without failing, when a file of the project
imports one of them.

- **Secrets** are `env` on every hook's context, by name, as
  `irt secrets set` stores them; `process.env` has them too. See
  [`irt secrets`](/docs/tools/cli#irt-secrets).
- **Cancelling.** `signal` on every hook's context aborts once the room
  has hibernated or stopped, after `onHibernate()` has run. Pass it to an
  outbound `fetch()` the room shouldn't wait on after that, such as one
  started from `onJoin()`:
  `fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })`.
  Each start or wake has a new one.
- **Time.** `Date.now()` is the room host's clock; `room.now()` follows the
  test clock in `@irtio/testing` too, so use it for anything timed.

## Entities

```ts nocheck
class Entities implements World {
  create<K extends Kind>(kind: K, values?: Partial<ValuesOf<K>>, opts?: { id?: number; owner?: string; by?: string }): RoomEntity<K>;   // by: in a step only, and required there
  delete(entity: Entity): void;
  setOwner(entity: Entity, owner: string | undefined): void;   // a player ID, or undefined for the room
  ownerOf(entity: Entity): string | undefined;
  ownedBy<K extends Kind>(player: string, kind: K): IterableIterator<RoomEntity<K>>;
  get(id: number): RoomEntity | undefined;
  get<K extends Kind>(kind: K, key: string): RoomEntity<K> | undefined;   // for a kind with a key
  all<K extends Kind>(kind: K): IterableIterator<RoomEntity<K>>;
  readonly count: number;
}

type RoomEntity<K> = WorldEntity<K>;   // what a stepper's world holds, on the room and in a prediction
type WorldEntity<K> = ValuesOf<K> & {
  readonly id: number;
  readonly kind: K;
  patch(field: BytesField<K>, offset: number, bytes: Uint8Array): void;
};
```

- Entity IDs are assigned from 2; 0 and 1 are the shared and private
  state, and `SHARED_ID` is 0, for a stepper's `world.get(SHARED_ID)`.
  An automatic ID is above every ID the room has used, so it's never
  reused.
- `{ id }` sets the ID instead: an integer from 2 to `MAX_ENTITY_ID`
  (`0xFFEF_FFFF`) that no live entity has, such as one computed from a
  chunk's coordinates. The IDs above it are kept for clients' predicted
  spawns.
- In a stepper's step, `create()` needs `{ by }`, the player whose input
  made the entity, which must be in the step's `inputs`, and refuses
  `id`, hidden kinds and a 65th creation by one input; the client
  predicts the entity. See
  [Predicted spawns](/docs/client/guides/prediction#predicted-spawns).
  Otherwise `create()` throws, a `RangeError` for an ID out of range and an
  `Error` naming the live entity that has it. See
  [Entity IDs and lookups](/docs/room/guides/state-sync#entity-ids-and-lookups).
- For a kind declared with a `key`, `get(kind, key)` finds the live
  entity whose key field holds `key`. `create()` throws an `Error` when the
  key is missing or `""`, or when a live entity of the kind has it,
  naming that entity. Setting the key field later throws a `TypeError`:
  it's fixed for the entity's life. Deleting the entity frees the key.
  Room state that holds two live entities of a kind with one key, or one
  with an empty key, stops the room on wake, so a migration that adds a
  key fills it in. `get(kind, key)` throws for a kind without a key.
- `get(id)` and `get(kind, key)` are map lookups. `all(kind)` visits every entity of the kind
  on each call, and returns an iterator, not an array: it has no `length`, so spread it,
  `[...room.entities.all(kind)]`, to count, sort or index the entities. `get(0)` and `all()` of the state kind give `room.state`,
  as a stepper's world does on both sides. `count` is the number of entities, hidden ones
  included; `room.state`, private state and presence aren't entities
  here, unlike on the client.
- Fields missing from `create()` get defaults: `false`, `0`, `""`, empty
  bytes, `null` and the identity rotation `{ x: 0, y: 0, z: 0, w: 1 }`
  for a `quat`.
- `{ owner }` and `setOwner()` give an entity to a player, who may then
  write its kind's writable fields from the client. They throw for a
  hidden kind, and for an owner that isn't a non-empty player
  ID of at most `MAX_PLAYER_ID` (256) characters. See
  [Ownership](/docs/room/guides/ownership).
- A write of the wrong type throws a `TypeError`; an integer out of range
  or a value over its size limit throws a `RangeError`, naming the field.
- See [State sync and interest](/docs/room/guides/state-sync) for field types,
  size limits and how writes are tracked.

## Presence

```ts nocheck
interface Presence {
  get(player: string): PresenceEntry | undefined;
  readonly size: number;
  [Symbol.iterator](): IterableIterator<PresenceEntry>;
  set(player: string, values: { name?: string; status?: unknown }): void;
}

interface PresenceEntry {
  readonly player: string;
  readonly name: string;        // MAX_PRESENCE_NAME (64) characters at most
  readonly status: unknown;     // JSON, MAX_PRESENCE_STATUS (1024) bytes at most; null until set
  readonly connected: boolean;
}
```

- The runtime adds a player's entry before `onJoin()` and removes it
  `PRESENCE_GRACE` (10 seconds) after its last connection drops; from
  right after that close until then, `connected` is false. A player
  who reconnects in time keeps its entry and status. A player who
  closes with `client.close()` has no grace: the entry goes at once.
- `name` starts as the `name` string of the token's `meta`, when it has
  one of at most 64 characters, else `""`. The player writes `status`
  from the client; no write handler runs for it.
- `set()` throws for a player with no entry or a value over its limit. A
  status it sets differently from the player's write reaches the player
  as a correction.
- Every connection sees every entry, whatever `interest` says, unless
  the room defines `seesPresence(viewer, entry, { room })`: then a viewer
  sees another player's entry only while it returns true, such as to
  hide players the viewer blocked. It runs at each state update for every pair, so
  keep it cheap, and a player always sees its own entry. An entry
  counts toward the 16,384 entities a connection sees, but past that
  it's entities that are left out, never entries.
- A player banned with `room.ban()`, or kicked before its first state
  update, never gets an entry anyone sees. A room
  holds at most `MAX_PRESENCE` (1024) entries; past that, the entry of
  the player gone longest makes room.
- Presence isn't room state: it's empty after a wake until clients
  reconnect. `room.entities` doesn't hold it, and it doesn't change the
  IDs entities get. See [Presence](/docs/room/guides/presence).

## Schemas

```ts nocheck
function entity<F extends Record<string, FieldType>, W extends keyof F, N extends string>(name: N, fields: F, opts?: { writable?: readonly W[]; restricted?: readonly (keyof F)[]; hidden?: boolean; key?: keyof F; onOwnerLeave?: "room" | "delete" | "leader" }): Kind<F, W, N>;   // key names a "string" field; N is the name as a type, which keys writes
function json<T>(initial: T): Json<T>;   // a json field typed T; new records start with a copy of initial, which is in the schema hash
function json<T = unknown>(): Json<T | null>;  // a json field typed T | null, null until set; "json" at runtime, same schema hash
function string(max: number): BoundedString;  // a string field of at most max (1 to 16384) characters, as value.length counts them; in the schema hash
interface Quat { readonly x: number; readonly y: number; readonly z: number; readonly w: number }  // a quat field's value
function defineSchema<S extends Kind, P extends Kind, C extends Calls, E extends Kind, V extends Kind>(decl: { state?: S; private?: P; entities?: readonly E[]; calls?: C; input?: Kind; events?: readonly V[]; held?: readonly string[] }): Schema<S, P, C, E, V>;   // held names input fields other clients predict a player holding

class Schema<S, P, C, E, V> {
  readonly hash: number;           // sent by clients in hello; a mismatch is close code 4004
  readonly state: S;
  readonly private: P;
  readonly entities: readonly E[];
  readonly calls: C;               // not part of the hash
  readonly input: Kind | undefined;  // part of the hash when set
  readonly events: readonly V[];   // event kinds a stepper emits; part of the hash when listed
  readonly held: readonly number[];  // indices of the input fields held lists; part of the hash
}
```

- `entity()` takes a kind name matching `[A-Za-z_][A-Za-z0-9_]{0,63}`,
  not starting with `irt_`, and up to 255 fields named the same way.
  The field names `id`, `kind` and `patch` are reserved, since entity
  objects have properties of those names: using one is a type error at
  the `entity()` call, and `entity()` throws for it when the module loads.
- `{ hidden: true }` declares a hidden kind. Its entities are room
  state like any other: saved, restored on wake, kept across a room host
  crash, and read and written through `room.entities` in hooks and
  calls. A stepper must not depend on them: the room's `world` is
  `room.entities` and holds them, but a client's prediction world never
  does, so a step that reads them predicts differently from the room.
  The room never sends them to a connection: they get no
  interest keys, whatever `interest` returns, voice doesn't see them,
  and their creation, changes and deletion send nothing. Only the
  inspector in `irt dev` shows them, marked hidden. See
  [Hidden entities](/docs/room/guides/state-sync#hidden-entities).
- `entity()` throws for a hidden kind with `writable` or `restricted`
  fields, since no player could see an entity it owned, and `{ owner }`
  and `setOwner()` throw for its entities.
  `defineSchema()` throws for a hidden `state` or `private` kind.
- `restricted` fields are sent only to the connections with access to
  the entity: its owner's, and those that share an audience key with it;
  see [Audiences](#audiences). `defineSchema()` throws for them on the
  `state`, `private` or `input` kind.
- A hidden kind is in the schema and its hash like any kind, and its
  declaration is in the client's bundle with the schema module; its
  entities' values never are.
- A field type is one of the strings in the field types table of
  [State sync and interest](/docs/room/guides/state-sync), or `json<T>()` or
  `string(max)`. `string(max)` throws for a `max` that isn't a whole
  number from 1 to 16,384. A write or `create` of a longer string throws
  a `RangeError`, as one over 16 KB of UTF-8 does.
- `key` names one of the kind's `string` fields as its entity key, which
  names each entity, such as a player ID or an ID from a level file, so
  the room and its clients can find it with `get(kind, key)`. It's an
  ordinary synced field, and declaring it doesn't change the schema hash.
  `entity()` throws when the field doesn't exist, isn't a `string`, or is
  `writable` or `restricted`, and `defineSchema()` throws for a key on the
  `state`, `private` or `input` kind. Hidden kinds may have one. See
  [Entity IDs and lookups](/docs/room/guides/state-sync#entity-ids-and-lookups).
- `onOwnerLeave` says what happens to an entity when its owner's
  presence ends: `"room"`, the default, gives it back to the room, and
  `"delete"` deletes it. It applies after `onPlayerLeave()`, and not at a
  hibernation; after a wake it applies to owners who haven't rejoined
  within `PRESENCE_GRACE`. It isn't in the schema hash. `entity()` throws
  for it on a hidden kind, and `defineRoom()` throws for `"leader"`,
  since a room with room code has no leader. See
  [Ownership](/docs/room/guides/ownership#when-the-owner-leaves).

`input` declares the fields of the stepper's inputs as a kind, so
prediction inputs go as binary in that layout instead of as JSON; see
[Compact inputs](/docs/client/guides/prediction#compact-inputs). It's never an
entity, and it can't have writable fields. A schema without one has the
same hash as before schemas could declare it.

## Calls

```ts nocheck
function call(fields?: { [name: string]: FieldType | Json<T> | BoundedString }): CallDeclaration; // any field type but "bytes", json<T>() or string(max)
CallDeclaration.returns<R>(): CallDeclaration; // the reply type, void without it
function defineCalls(calls: { [name: string]: CallDeclaration }): Calls;
function defineCalls<T extends { [name: string]: (args?: any) => unknown }>(parse?: { [name in keyof T]?: (raw: unknown) => Args }): Calls<T>;
```

A call is a request from one client that the room answers, apart from
state sync. The schema declares the calls with `defineCalls()`, either as
an object of `call(...)` declarations, from which it infers each call's
args and reply, or as a type of signatures with at most one argument.
The room's `calls` has a handler for each, checked against the
declaration: it takes the args first, with the declared type, as the
function the client called does, then `{ room, connection, viewTick }`, and
returns or resolves to the declared reply. The client's `room.calls` is
checked against the same declaration; see [Calls](/docs/room/guides/calls).

```ts nocheck
type CallHandlers<T, R> = { [name in keyof T]: (args: Args, context: CallContext<R>) => Reply | Promise<Reply> };
interface CallContext<R> extends HookContext<R> {   // room, env and signal, as hooks get them
  connection: Connection;  // the connection that called
  viewTick: number;        // when the client saw what it called about, in ticks; room.tick when it sent none
}
function implement<Sc extends Schema, K extends keyof Calls>(schema: Sc, handlers: Pick<CallHandlers<Calls, RoomOf<Sc>>, K>): typeof handlers;
```

A handler takes its args first and its context last, as every hook
takes what happened first and its context last. TypeScript reports a declared call with no handler in
`defineRoom()`'s `calls`. For handlers kept in their own files,
`implement(schema, handlers)` types them against the schema and returns
them as given, to spread into `calls` with the rest:

```ts
// src/shop.ts
import { call, CallRejected, defineCalls, defineRoom, defineSchema, entity, implement } from "@irtio/room";

const Purse = entity("purse", { coins: "u32" });
export const schema = defineSchema({
  private: Purse,
  calls: defineCalls({ buy: call({ price: "u32" }).returns<{ coins: number }>(), balance: call().returns<number>() }),
});

export const shop = implement(schema, {
  buy({ price }, { room, connection }) {
    const purse = room.private(connection);
    if (purse.coins < price) throw new CallRejected("not enough coins");
    purse.coins -= price;
    return { coins: purse.coins };
  },
});

export default defineRoom({
  schema,
  calls: {
    ...shop,
    balance: (_args, { room, connection }) => room.private(connection).coins,
  },
});
```

- Args and replies are JSON, or bytes as a `Uint8Array`, at most 64 KB.
  A reply of `undefined` arrives as `null`.
- A call declared with `call(fields)` takes an object with those fields,
  which the room checks before the handler: each must be there, and
  passes the check a write of its field type gets; an `f32`, `f64` or
  `angle` must also be finite. Keys that aren't declared are dropped. A call
  declared with `call()` gets `undefined` whatever the client sends. The
  client runs the same check before sending and sends what it returns.
  `call()` throws for a `bytes` field, and `defineCalls()` for an object
  mixing declarations and `parse` functions.
- With signatures, args come from the client and the types don't check
  them at runtime. Without a `parse` function the handler gets the
  decoded JSON as is, so it must not trust it. With one, the room runs
  it on the decoded JSON or bytes first and passes what it returns to
  the handler.
- Args that fail their fields or `parse` reject the call with
  `the args of <name> are invalid: ` and the reason, and the room
  doesn't log it.
- A handler rejects a call by throwing; the client's call rejects
  with the error's message, as an `OperationError`. `throw new CallRejected(message)` is an
  expected rejection, such as a game rule, and isn't logged; any other
  error is logged at error level with its stack.
- A handler runs as the call arrives, between ticks, like `onMessage()`,
  after the caller's owner writes from before the call are applied.
  When it changed room state, those writes included, its reply goes out after the state update
  that carries the change has saved it, at the next tick or, in a room
  without ticks, as soon as the handler returns (within 16 ms when the
  room flushed less than 16 ms before), so a reply means the
  change is saved outside the room host; otherwise, and for errors, at once.
- A call in flight when the connection drops or the room restarts
  fails on the client and isn't retried. The handler may or may not
  have run.

## Interest

```ts nocheck
interface Interest {
  keysOf: KeysOf;                  // one function, or one per entity kind by kind name
  subscriptionsOf(connection: Connection, context: HookContext): Iterable<string | number>;
  sees?(connection: Connection, entity: RoomEntity, context: HookContext): boolean;   // narrows what shares a key, before limit
  limit?: { max: number; priority(connection: Connection, entity: RoomEntity, context: HookContext): number };
}
type KeysOf =
  | ((entity: RoomEntity, context: HookContext) => Iterable<string | number>)
  | { [kind: string]: (entity: RoomEntity<Kind>, context: HookContext) => Iterable<string | number> };   // typed by kind

type GridOptions = {
  cellSize: number;
  dims: "xy" | "xz" | "xyz";
  position?: (e: RoomEntity, context: HookContext) => Position | undefined;
  around(c: Connection, context: HookContext): RoomEntity | Position | undefined;   // an entity is placed by `position` too
  prefix?: string;                 // starts every key the grid gives, EVERYWHERE included
  kinds?: Kind[];                  // the kinds it places; others get no key from it
} & ({ range: number } | { radius: number });   // one of the two
type InterestPart = Pick<Interest, "subscriptionsOf" | "sees"> & { keysOf(entity: RoomEntity, context: HookContext): Iterable<string | number> };
function grid(opts: GridOptions): InterestPart;
function combine(...parts: InterestPart[]): Required<InterestPart>;
function cellKey(...cell: number[]): string;  // "3,-1" or "3,-1,0"
const EVERYWHERE = "*";
```

- `range` is a distance in world units. A connection sees exactly the
  entities within it of `around(connection)`: a circle on `"xy"` and
  `"xz"`, a sphere on `"xyz"`. The grid picks the cells that overlap it
  and its `sees` drops the rest.
- `radius` is a whole number of cells. A connection sees every entity in
  the square, or cube, of cells within `radius` cells of its own cell on
  each axis, so the distance it sees varies with where it stands in its
  cell. `sees` is undefined.
- `grid()` throws a `TypeError` given both or neither.
- `keysOf` as an object, `{ hero: (hero) => [...], monster: (monster) => [...] }`,
  gives each function entities of its kind, fields typed. An entity of a
  kind it leaves out has no keys, so only its owner's connections see
  it. `defineRoom()` throws for a name that isn't an entity kind of the
  schema, or is a hidden kind.
- `combine()` joins parts into one interest: a connection sees an entity
  when, in some part, they share a key and that part's `sees`, if any,
  passes it. Each grid keeps its own cells and range. Spread it to add a
  `limit`: `{ ...combine(a, b), limit }`. See
  [Combining grids and keys](/docs/room/guides/state-sync#combining-grids-and-keys).

Caps: 4096 subscribed keys and 16,384 visible entities per connection.
See [State sync and interest](/docs/room/guides/state-sync#grids).

`room.sees(connection, entity)` says whether the last state update sent
to `connection` showed it `entity`, and `room.broadcast(message,
{ seeing: entity })` sends only to the connections it did, with or
without `except`, for a sound or an effect at the entity. Both read the
views that update kept and run no interest function. An entity created
since is seen by no one; one deleted since is still seen until the next
update removes it; a hidden one never is. Without `interest`, every
connection sees every entity that isn't hidden from its first state
update on; before it, including in `onJoin()`, a connection sees
nothing. Both throw a `TypeError` for shared, private or presence state.

## Audiences

```ts nocheck
interface Audiences {
  keysOf: KeysOf;                  // an entity of a kind with restricted fields; one function, or one per kind, as Interest's
  subscriptionsOf(connection: Connection, context: HookContext): Iterable<string | number>;
}
```

- A connection has access to an entity when its player owns it or they
  share an audience key. It's sent the entity's `restricted` fields while
  it has access; every other connection that sees the entity holds their
  defaults. All of an entity's restricted fields share its keys.
- The room calls `keysOf()` when an entity of a kind with restricted
  fields is created, restored, changed or given to another owner, and
  `subscriptionsOf()` for every connection each tick and before its first
  state update. A room whose schema has no restricted fields never calls
  either. Without `audiences`, only an owner's connections have access.
- A connection that gains access gets the restricted fields in the same
  state update. One that loses access is sent their defaults; a previous
  owner is sent the change of owner first. A resuming connection gets
  every entity of a kind with restricted fields again.
- `keysOf` as an object has a function for each kind by its name, as
  interest's does. An entity of a kind it leaves out has no audience
  keys. `defineRoom()` throws for a name that isn't an entity kind of
  the schema, or is a kind without restricted fields.
- A client can't tell a default from a field it has no access to, so
  decide what to show from a field every connection gets.
- A connection holds at most 4096 audience keys. An error in an
  audiences function stops the room.

See [Restricted fields](/docs/room/guides/state-sync#restricted-fields).

## Room state and migrations

Room state is the room's entities, `room.state`, every player's private
state, the tick, and what the stepper's `save(world)` returned for the room. The SDK saves it
by itself: with each state update that has changes it streams the
changes out of the room host, and 30 seconds after the last full copy
that has changes since, it writes another. Room state is
at most 8 MB in a standard room, 16 MB in a large one and 32 MB in an
extra large one. A write that would grow it past that throws a
`RangeError` and changes nothing, so room code can catch it and refuse
the edit; `room.stateSize` and `room.stateLimit` give the size and the
limit.

A build that changes room state's shape increments `version` and adds an
up migration for each version step. A migration receives plain data and
returns it at the next version:

```ts nocheck
type Migration = (state: RoomState) => RoomState;

interface RoomState {
  version: number;
  tick: number;
  savedAt: number;                 // wall-clock ms when it was written
  nextId: number;
  state: Record<string, unknown>;
  private: Record<string, Record<string, unknown>>;  // by player ID
  privateSeen: Record<string, number>;               // when each player was last connected
  entities: { id: number; kind: string; values: Record<string, unknown>; owner?: string }[];
  stepper: unknown;
  bans?: RoomBan[];
  mutes?: RoomMute[];
  bots?: { player: string; behaviour: string; name: string; status: unknown; data: Record<string, any> }[];
  fill?: { players: number; behaviour: string };
  alarm?: number;                  // the unnamed alarm
  alarms?: Record<string, number>; // named alarms, by name
}
```

```ts
// migrations.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

// Version 1 had { hp: "u8" }; version 2 renames it to health and adds a team.
const Player = entity("player", { owner: "string", health: "u16", team: "string" });

export default defineRoom({
  schema: defineSchema({ entities: [Player] }),
  version: 2,
  migrations: {
    2: (data) => ({
      ...data,
      entities: data.entities.map((e) =>
        e.kind !== "player"
          ? e
          : { ...e, values: { owner: e.values.owner, health: e.values.hp, team: "red" } },
      ),
    }),
  },
});
```

On wake, room state written at an older version runs through each
migration in turn. A missing migration, a kind or field the build doesn't
declare, or a value of the wrong type stops the room with a reason that
says which. Fields the build declares and the data lacks get defaults.

There are no down migrations. `irt build` records `version` in the
build, and when a rollback makes an older build live, a room whose
room state is at a newer version wakes from the room state kept from
before its migration instead; see
[New builds](/docs/room/guides/hibernation#new-builds).

## Ticks

Only a room with a `tickRate` has ticks; see
[With or without ticks](#with-or-without-ticks). The room host runs
every such room's ticks with a fixed timestep. Rooms in one
room host tick at staggered phases. After a stall a room runs at most 4
ticks to catch up and drops the rest. Ticks stop while a room is
hibernated; on wake `onWake()` gets the elapsed time instead of catch-up
ticks. Ticks still run for the 30 seconds before an empty room
hibernates; see [Timers across hibernation](/docs/room/guides/hibernation#timers-across-hibernation).

`room.tick` counts the ticks the room has run:

- It's 0 in `onCreate()`. A tick first increments it, then runs the
  stepper and `onTick()`, so inside the stepper and `onTick()` it's the
  number of the tick running, 1 for a new room's first.
- Between ticks, in `onJoin()`, `onMessage()`, `onLeave()` and `fetch()`, it's
  the number of the last tick run. Writes made there go out with tick
  `room.tick + 1`.
- It's kept in room state, so it carries on across hibernation and
  crashes, and it doesn't count time spent hibernated.
- The client's `room.tick` is the tick of the last state update it
  applied. Each state update also has an update number, `room.update`
  on the client, which counts every update the room sent, between ticks
  too, and is the only number a room without ticks has.

So a round that starts in `onTick()` and lasts 60 seconds at 20 ticks per
second can store `endsAt = room.tick + 1200` and end in the `onTick()`
where `room.tick >= endsAt`, exactly 1200 ticks later. Tests can run it
to the tick with [`host.tick(n)`](/docs/tools/testing#testhost).

The room host times each tick's parts, each flush and each hook, and
housekeeping by the clock as `timers`, and under `irt dev`
the inspector shows p50, p95 and max per second; see
[Tick profiler](/docs/tools/dev-tools#tick-profiler).

## Steppers

```ts nocheck
function defineStepper<I>(stepper: Stepper<I>): Stepper<I>;

interface Stepper<I> {
  step(world: World, inputs: ReadonlyMap<string, I>, dt: number, tick: number): void;
  parseInput?(raw: unknown): I;                  // room only; throw to drop the input
  save?(world: World): Uint8Array | unknown;     // on hibernate and checkpoints
  load?(saved: Uint8Array | unknown, world: World): void;   // on wake, before the first step
  release?(world: World): void;                  // the world is gone
  status?(world: World): string | undefined;     // a line for <irt-drift>
  touching?(world: World): readonly number[];    // prediction only: what the roots touched in the live step
  attached?(world: World): readonly number[];    // prediction only: what follows the roots exactly
  pulled?(world: World): readonly number[];      // prediction only: what moved by the roots alone
  disturbed?(world: World, members: ReadonlySet<number>): readonly number[];   // prediction only: members that touched what the client doesn't predict; irt simulate also passes the roots
}

interface World {
  all<K extends Kind>(kind: K): Iterable<WorldEntity<K>>;
  get(id: number): WorldEntity | undefined;
  create<K extends Kind>(kind: K, values: Partial<ValuesOf<K>> | undefined, opts: { by: string; owner?: string }): WorldEntity<K>;
  delete(entity: Entity): void;
  emit<K extends Kind>(event: K, values: Partial<ValuesOf<K>>, opts: { by: string }): void;
  readonly predicted?: WorldEntity;    // prediction only: the primary root
  readonly roots?: readonly number[];  // prediction only: IDs of the entities the local player's input drives, the primary first
  readonly stateTick?: number;         // prediction only: the room tick of the state the client holds
  readonly held?: ReadonlySet<string>; // prediction only, with defineSchema's held: the other players whose held inputs the step gets
  readonly live?: boolean;             // prediction only: true on the step that sends the input, false in a replay
}
```

A room's `stepper` runs each tick before `onTick()`. Each event a room's
step emits with `world.emit()` goes to its player's connections, and
runs the definition's `events` handler for its kind, if it has one,
after the step; the room runs each step once, so a handler runs once
per event. A client's
[prediction](/docs/client/prediction) runs it on the local player's
inputs, and other players' held inputs when the schema declares
`held`. One stepper serves every room in a room host, so it keys
caches by `world`. On a client, after each live step, once a tick,
the entities `touching()` returns join the prediction's
[bubble](/docs/client/prediction/bubble), which a client draws on the
local player's timeline, with those `attached()` returns; the members
`disturbed()` returns leave it. Without `touching()`, every entity the
step wrote joins. See [`defineStepper()`](/docs/room/definestepper).

## History

```ts nocheck
function defineHistory<K extends Kind, F extends RecordableField<K>>(kind: K, fields: readonly F[]): History<K, F>;

type PastEntity<K, F> = { readonly id: number } & Readonly<Pick<ValuesOf<K>, F>>;

const MAX_HISTORY = 8 * 1024 * 1024;   // bytes, all of a room's histories together
```

A history is the fields of one entity kind that a room records after
each tick's state update, for [lag compensation](/docs/room/guides/lag-compensation).
List it in the definition's `history`. `room.rewind(history, tick)`
returns the entities of the kind as tick `tick`'s state update sent
them, keyed by ID, each a frozen `{ id, ...fields }`:

- An entity that didn't exist at `tick` is absent.
- A tick older than the oldest kept is clamped to it. A tick not yet
  recorded, such as `room.tick` in `onTick()`, or a later
  one, gives the entities as they are now.
- A fractional tick interpolates between the two ticks either side, as
  `room.interpolate()` does on the client: number fields linearly,
  `angle` fields the short way round, and `bool` fields take the
  earlier tick's value. A fraction past the newest recorded tick
  interpolates toward the entities as they are now.
- The room keeps `ceil(tickRate × MAX_REWIND_MS / 1000) + 2` ticks: 22 at
  20 ticks a second, 122 at 120.
- Each recorded entity costs 8 bytes per field per kept tick, plus 128
  bytes. Past `MAX_HISTORY`, new entities aren't recorded until deleted
  ones leave the kept ticks, and the room logs an error once.
- The history isn't room state: it's never saved and starts empty when
  the room starts or wakes.

`defineHistory()` throws a `TypeError` for a field the kind doesn't have, a
`string`, `bytes`, `json` or `quat` field, a field listed twice, or no fields.
`defineRoom()` throws when `history` lists a kind that isn't one of the
schema's entity kinds. `room.rewind()` throws for a history the
definition doesn't list, and a `TypeError` for a tick that isn't a
finite number.

Steppers don't get `rewind()`: a stepper runs on the client too, which
keeps no history. Check hits in `onTick()`.

## Running rooms yourself

The room host is the `irt-room-host` command in `@irtio/room`. Given a
build directory from `irt build`, or a bundled room module as the type
`default`, it serves clients directly over WebSocket with room state on
disk, every room type of the build included, which is what `irt dev`
runs:

```sh
npx irt-room-host .irt/build/stage
```

[Self-hosting](/docs/tools/self-hosting) covers its configuration: port,
address, data directory, signing keys, guest key, settings and site.
Two more variables run it under a host daemon instead:

| Variable | Default | Meaning |
|---|---|---|
| `IRT_ROOM_HOST_SOCKET` | none | When set, connect to this Unix socket as a room host instead |
| `IRT_BUILD` | empty | The build ID the room host reports on its socket |

Under a host daemon it runs the build's room types with room code,
loading each type's module when its first room starts; lobbies and
parties don't run in it.

A watchdog kills the process if its event loop is blocked for more than
5 seconds.

## Common mistakes

- **Doing slow work in `onTick()`.** Rooms in a room host share one event
  loop; a long tick delays every room in it.
- **Keeping game state in module variables, `room.data` or `conn.data`.**
  None of them is room state; it's lost on hibernate and on a room host
  restart. Use entities, `room.state` and private state.
- **Keeping one room's data in a module variable.** Every room in the
  room host shares it. Use `room.data`; see
  [Room data and module scope](#room-data-and-module-scope).
- **Throwing from `onMessage()` to reject a message.** It works, but it's
  logged as an error. Return early instead.
- **Expecting `onLeave()` after a crash.** A room host that crashes runs no
  hooks; the room wakes from its room state and `onWake()` runs, then
  `onJoin()` for each player who reconnects. Find a player's entity from
  before, such as by its key, rather than creating a second one.
- **Storing what should last on an entity deleted in `onLeave()`.**
  `onLeave()` runs before every hibernation, so it's gone then too. See
  [Where player data lives](/docs/room/guides/state-sync#where-player-data-lives).
- **Changing a kind without a migration.** A field the build doesn't
  declare in old room state stops the room on wake.
- **Holding entity objects across hibernation.** Entities are new objects
  after a wake; find them again in `onWake()` or by ID.
