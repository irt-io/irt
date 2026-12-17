---
title: Dev tools
description: The irt dev inspector; the per-room tick profiler; simulated latency, jitter and loss; the dev panel for network, saved room state and a game's own tuning controls; and prediction drift.
section: Tools
order: 2
---

Five tools help while a game runs under `irt dev`: an inspector that
shows what each room holds, a tick profiler that says where a room's time
goes, simulated network conditions in the client, a dev panel in the
game's page for network conditions, saved room state and the game's own
tuning controls, and a panel that says whether the client's prediction
agrees with the room. All five are for development. None of them changes
what a deployed room or client does.

## Inspector

`irt dev` prints the inspector's address when it starts:

```sh
irt dev: http://127.0.0.1:7350 serves the site and room host; watching for changes
irt dev: inspect rooms at http://127.0.0.1:7350/v1/dev/
```

The page lists the project's rooms, running and hibernated, and the
projects with player data or collection entries, and refreshes every
second. For a running room you pick it shows:

- its generation, status, tick and tick rate
- each kind's entities and their encoded size, against the room state
  the room's size holds, such as 8 MB for a standard room
- the tick profile of the last second, and how long `onCreate()`,
  `onWake()` and `onHibernate()` took when each last ran
- a Record button, which [records the profile](#recording-a-profile)
  until you press it again, and the recording so far, or the last one
- the room's [alarms](/docs/room/room/alarms), earliest first, each with
  its name, its time and how far away it is
- connections, with player ID and token meta
- `room.state`
- the private state of every player the room keeps it for, connected or not
- entities, with kind, owner and values, including the entities of
  [hidden kinds](/docs/room/guides/state-sync#hidden-entities), marked
  hidden, though no client is sent those
- the last 200 messages and calls from clients, newest first: kind, name,
  connection and player, tick, size in bytes, and the result or error

For a hibernated room it shows its room state as last saved, read-only:
when it was saved and at which tick, its size against the room size's
limit, its alarms, `room.state`, private state and entities, as for a
running room, with the lifecycle hooks' last runs and the Record button.
Nothing changes it until the room wakes. Its Wake button wakes the room,
as a connection or an [HTTP API](#http-api) call would, and the page
then shows it running.

Every room's page has a Delete room button, as does the error a room
shows when its room state doesn't decode. It deletes the room and its
room state, so the next connection to its ID creates it fresh, as after
a schema change that old rooms don't fit and that you'd rather not
write a migration for. A running room stops without saving, and its
clients, those of a sleeping room too, close with 4008 and reconnect at
once: to a new room when `players.createRooms` is on, and with 4002
when it's off or `"createRoom"`. The new room is a plain one, as a
connection creates: it doesn't keep the deleted room's meta, public
setting, join code or `maxPlayers`. The room's room-scoped collection
entries are deleted with it; player data, global and player
collections, replays, clips and saved states are kept. To delete
every room as `irt dev` starts, run
[`irt dev --reset`](/docs/tools/cli#irt-dev---port-7350---no-watch---reset).

Lobbies and parties run on the same code as deployed ones, which keeps
nothing for the inspector, so it lists them without opening them.

A message's name is its `type` when it's a JSON object with a string
`type`. A call's result is the size of its reply, or the error the client
got. A `bytes` field shows as its length, such as `"<8192 bytes>"`.

For a project you pick, it shows the player data and the entries of
every collection and leaderboard that `irt dev` keeps, most recently
updated first, up to 500 of each, with their values.

The same data is JSON, for scripts and agents:

| Endpoint | Returns |
|---|---|
| `GET /v1/dev/rooms` | `{ rooms: [{ project, id, generation, status, tick, connections }], stats }`, the running rooms, `stats` being the room host's last `stats` frame |
| `GET /v1/dev/stored` | `{ rooms: [{ project, id, status }] }`, the rooms kept that aren't running, `status` being `hibernated`, or `stopped` for one that stopped from an error |
| `GET /v1/dev/rooms/{project}/{id}` | `{ project, id, generation, status, tick, tickRate, connections, state, private, entities, kinds, maxRoomState, trace, profile, hooks, recording, alarms }`, `hooks` being the [lifecycle hooks' last runs](#lifecycle-hooks), `recording` the [recording](#recording-a-profile) so far or `null`, and `alarms` `[{ name, at }]`, earliest first, with `at` in milliseconds since the epoch and `""` the unnamed alarm's name; each entity being `{ id, kind, owner, hidden, values }` and each of `kinds` `{ kind, count, bytes }`; a `bytes` field's value is `"<n bytes>"`, or base64 with `?bytes=1`; 404 when the room isn't running |
| `GET /v1/dev/rooms/{project}/{id}/stored` | `{ project, id, type, generation, status, bytes, maxRoomState, hooks, recording, version, declared, tick, savedAt, alarms, state, private, entities }`, the room's room state as last saved, running or not, with `savedAt` in milliseconds since the epoch and `hooks`, `recording`, `alarms`, entities and `bytes` fields as above; `version` is its room state version and `declared` the kinds it was saved with, `[{ name, fields: [{ name, type }] }]`, shared and private state first. `bytes`, `version`, `declared`, `tick`, `savedAt` and `state` are `null` before its first save. 404 when the room doesn't exist |
| `POST /v1/dev/rooms/{project}/{id}/profile/recording` | Starts [recording the room's profile](#recording-a-profile), without waking it, and answers `{ startedAt }`; 409 when it's already recording, 404 when the room doesn't exist |
| `GET /v1/dev/rooms/{project}/{id}/profile/recording` | The recording so far, `{ startedAt, duration, profile, hooks }`; 409 when the room isn't recording |
| `DELETE /v1/dev/rooms/{project}/{id}/profile/recording` | Stops the recording and answers it, as `GET` does |
| `GET /v1/dev/host` | `{ dataDir, project }`: where the room host keeps its data, and the project it serves, or `null` for any. `irt rooms` checks it to know that what answers on the port is this project's `irt dev` |
| `GET /v1/dev/data` | `{ projects }`, the projects with player data or collection entries |
| `GET /v1/dev/data/{project}` | `{ players: [{ player, key, value, version, updated }], entries: [{ collection, part, id, value, meta, score, owner, version, updated }] }`, newest first, up to 500 of each; `part` is a leaderboard's period, or the player or room of a scoped collection |
| `GET /v1/dev/rooms/{project}/{id}/saves` | `{ saves: [{ id, at, tick, bytes, auto }] }`, the room's [saved states](#room), oldest first, `auto` being `true` for the ones `irt dev` saved on its own |
| `POST /v1/dev/rooms/{project}/{id}/saves` | Saves the room's state now and answers 201 with the saved state; 404 when the room doesn't exist |
| `POST /v1/dev/rooms/{project}/{id}/saves/{save}/restore` | Puts the room back to a saved state; 404 when either doesn't exist |
| `POST /v1/dev/rooms/{project}/{id}/sleep` | Hibernates the active room while holding its connections, waking it at its next alarm; 409 when it isn't active, or while `irt dev` stops or holds room state the disk refused |
| `POST /v1/dev/rooms/{project}/{id}/hibernate` | Hibernates the active room, closing its connections with 4011; 409 when it isn't active |
| `POST /v1/dev/rooms/{project}/{id}/wake` | Wakes the hibernated or stopped room; 409 when it's neither |
| `POST /v1/dev/rooms/{project}/{id}/delete` | Deletes the room and its room state, running or not, closing its connections with 4008, and answers `{ deleted: true }`; 404 when the room doesn't exist |
| `GET /v1/dev/rooms/{project}/{id}/bots` | `{ behaviours, bots: [{ player, behaviour, name }] }` of the active room |
| `POST /v1/dev/rooms/{project}/{id}/bots?behaviour=...` | Adds a bot, answering `{ player }`; 422 with the reason when the room refuses it |
| `POST /v1/dev/rooms/{project}/{id}/bots/{player}/remove` | Removes a bot |
| `POST /v1/dev/host/restart` | Restarts the room host as if it crashed |
| `GET /v1/dev/rooms/{project}/{id}/recordings` | `{ recordings: [{ id, at, player, startTick, save, duration, frames }] }`, the room's [input recordings](#recorder), oldest first, `frames` being how many messages each holds |
| `POST /v1/dev/rooms/{project}/{id}/recordings` | Keeps an input recording, `{ player, startTick, save, duration, frames: [{ t, data }] }` with each message's bytes in base64, and answers 201 with its details; 400 for one that isn't, 413 past 16 MB |
| `POST /v1/dev/rooms/{project}/{id}/recordings/{recording}/play` | Plays an input recording as its player; with `?from=start`, puts the room back to its saved state first. 409 when its saved state is gone or the room refuses the connection |
| `GET /v1/dev/rooms/{project}/{id}/playback` | `{ recording, elapsed, duration }` while one plays, else `{ ended }`, why the last one ended early or `null` |
| `POST /v1/dev/rooms/{project}/{id}/playback/stop` | Stops the playback, as its player closing the connection |

```sh
curl -s http://127.0.0.1:7350/v1/dev/rooms/my-game/main | jq '.entities'
```

The inspector shows every player's private state and every hidden
entity, so it's only there under `irt dev` (or `irt-room-host` with
`IRT_INSPECTOR=1`). It answers only requests addressed to `localhost`,
`127.0.0.1` or `[::1]` from your own machine, and sends CORS headers
only to pages served from those hosts. It refuses a request that its
`Origin` header, or else its `Sec-Fetch-Site` header, says comes from a
page served anywhere else, so another web page can't read it or change
rooms through your browser. A request with neither, such as from
`curl`, is answered.

### HTTP API

`irt dev` also serves the [HTTP API](/docs/http#rooms)'s room routes for
your project, under its own address with no API key: what a script or
backend does with `https://api.irt.io/v1/projects/my-game/rooms`, it
does with `http://127.0.0.1:7350/v1/projects/my-game/rooms`. They
give the same JSON and errors as deployed, apart from the differences
listed after the table:

| Route | Returns |
|---|---|
| `GET /v1/projects/{p}/rooms` | Active rooms; `?public` for public ones only |
| `GET /v1/projects/{p}/rooms?status=all` | Every room the project keeps, hibernated ones as `{id, status: "hibernated", players: 0}`, 500 a page with `cursor` |
| `GET /v1/projects/{p}/rooms/{id}` | The room, with its status, `stateBytes` and alarms, without waking it |
| `GET`, `HEAD`, `POST`, `PUT`, `PATCH` or `DELETE` on `/v1/projects/{p}/rooms/{id}/fetch` and `/fetch/{path}` | The room's [`fetch()`](/docs/room/one-page#requests-from-your-backend) response, waking the room for it |
| `POST /v1/projects/{p}/rooms/{id}/messages` | Sends a lobby or party a message, waking it |
| `GET /v1/projects/{p}/rooms/{id}/state` | `room.state`, or with `?meta=1` `{state, tick, tickRate, savedAt}`, waking the room |
| `GET /v1/projects/{p}/rooms/{id}/profile` | An active room's tick profile; `409 room_not_active` otherwise, without waking it |
| `GET /v1/projects/{p}/rooms/{id}/replays` | The room's replays, newest first: `{replays}` |
| `GET /v1/projects/{p}/rooms/{id}/replays/{replay}` | One replay |
| `GET /v1/projects/{p}/rooms/{id}/replays/{replay}/file` | The replay's file |

```sh
curl -s 'http://127.0.0.1:7350/v1/projects/my-game/rooms?status=all' | jq '.rooms'
```

[`irt rooms`](/docs/tools/cli#irt-rooms) calls these routes while
`irt dev` runs in the project, so `irt rooms list --all`, `show`,
`profile`, `send` and `fetch` work on local rooms with no login.
`irt rooms profile --record` and `--stop` use the inspector's
[recording route](#recording-a-profile), since a profile recording is
`irt dev`'s own.
`--remote` sends them to the deployed project instead.

`{p}` is the `project` of your `irt.config.ts`; another slug answers
`404 not_found`, as a project you don't have does deployed. An
`Authorization` header is ignored. The HTTP API's other routes, such as
creating or deleting a room, aren't served here and answer `404
not_found`.

These routes are for scripts and backends, not pages, as deployed,
where they need an API key that a page must never hold. A request from
a browser gets `401 unauthorized`, as a request without a key does
deployed, before the room wakes or its code runs. A browser is known by
the headers it sends: an `Origin`, `Sec-Fetch-Site` or `Sec-Fetch-Dest`
header, or a `User-Agent` starting `Mozilla/`, so a script that sends
a browser's `User-Agent` is refused too. A preflight gets `405`. Like
the inspector, these routes answer only requests addressed to
`localhost`, `127.0.0.1` or `[::1]` from your own machine, so with
`IRT_HOSTNAME=0.0.0.0` another machine on your network can connect to
rooms but not call these routes.

Some things differ from deployed:

- A room's `url` is its local room URL, such as
  `http://127.0.0.1:7350/my-game/forest-7`, and its `build` is `local`.
- `stateBytes` is current, since `irt dev` writes room state as it
  changes.
- A room has `alarm`, the earliest alarm's time or `null`, and `alarms`,
  every alarm as `{ name, at }`, earliest first, with `""` the unnamed
  alarm's name. They come from the running room, or from a hibernated
  room's room state as last saved, and are `null` when that doesn't
  decode. A deployed room has neither.
- A room's `/profile` has the last run of `onHibernate()` as well as
  `onCreate()` and `onWake()` in `hooks`, and keeps them across the
  room's wakes until the room host restarts; a deployed room's has only
  the hooks of its current start. See
  [Lifecycle hooks](#lifecycle-hooks).
- A replay's `expiresAt` says when a deployed replay would be deleted,
  but `irt dev` keeps replays in `.irt/data` until you delete them. A
  replay file that doesn't decode, such as one cut short when `irt dev`
  stopped, isn't listed.
- Timestamps carry milliseconds, such as `2026-12-09T10:00:00.000Z`.
- A refused `/messages` body gets a problem JSON body with the deployed
  status (`415`, `400`, `422` or `413`), where deployed sends plain text.
- A room's fetch passes on at most 32 headers each way, counted after
  dropping the ones it doesn't pass on.

## Tick profiler

The room host times each room's code with `performance.now()`:

| Phase | What it times |
|---|---|
| `tick` | A whole tick; a room without ticks has none |
| `writes` | Applying owner writes, write handlers included, in ticks that had any, and before a call, message or `onLeave()` of the writer's connection |
| `stepper` | The stepper's `step()` |
| `onTick` | `onTick()` |
| `flush` | Saving what changed and sending a state update, interest functions and compression included: once per tick, or in a room without ticks once for each burst of changes |
| `store` | The part of `flush` that encodes what changed, hidden kinds included, and hands the changes to be saved |
| `assemble` | The part of `flush` that works out what each connection is sent, `interest` included |
| `interest` | The part of `assemble` that works out what each connection sees: interest keys, `sees` and `priority` |
| `pack` | The part of `flush` that packs each update's ops into parts and compresses large ones |
| `send` | The part of `flush` that hands each update's parts, and acks of inputs and writes, to the room host's socket |
| `onPlayerLeave` | Each run, when a presence ends or before hibernation |
| `onJoin`, `onLeave`, `onMessage`, `call` | Each run of the hook or call handler, between ticks |
| `onAlarm` | Each run |
| `timers` | Work run by the clock rather than the tick: presence grace, alarms, mute expiry, bot fill, bases and sleep, the hooks it runs included |

Each second it reports, per phase, the count, total, self, p50, p95 and
max in milliseconds. Percentiles come from the second's last 256 samples; count,
total and max cover all of them. `self` is the phase's own time, its
total less the phases that ran inside it, such as `interest` inside
`assemble` or `bots` inside `tick`, so the `self` of every phase adds up to
the room's time once. Async hooks and calls count only up to
their first `await`. Phases that didn't run are left out.

A `flush` that spends most of its time in `store` is paying for the
entities written since the last one, whether or not any client is sent
them: a hidden kind is saved like any other. See
[What writes cost](/docs/room/guides/room-state#what-writes-cost).

Under `irt dev` the numbers are in the inspector. A `tick` p95 near the
tick interval (50 ms at 20 ticks a second) means the room can't keep up,
and every room in the process shares that event loop. The profile is
measured inside the room host, so it's a guide for your code, not what IRT
bills: room-hours are counted by IRT, outside the room host.

Deployed room hosts measure the same phases. Each build's average and
longest tick and tick load per minute are in the dashboard's Stats tab,
`irt stats` and the HTTP API, and its time per phase is in the Stats tab
and the HTTP API; see [Stats and usage alerts](/docs/hosting/stats). An active deployed room's
own profile of its last second is `irt rooms profile <id>` and `GET
/projects/{p}/rooms/{id}/profile`; it doesn't wake a hibernated room.

### Recording a profile

A second of profile can miss what you're looking for, such as a round's
end or a burst of joins. A recording gathers the same phases over as
long as you let it run, then gives each one's count, total, self, p50,
p95 and max over the whole of it. Start one with the inspector's Record
button, or from the command line:

```sh
irt rooms profile forest-7 --record
```

```text
recording since 2026-12-10T12:00:00.000Z; press Ctrl-C to stop and print the profile
^C
recorded 94.2 s from 2026-12-10T12:00:00.000Z, in milliseconds:
tick              1884 × p50 0.42  p95 1.31  max 6.2  total 1021.5
onTick            1884 × p50 0.18  p95 0.66  max 4.9  total 466.3
flush             1884 × p50 0.21  p95 0.58  max 1.4  total 449.8
onWake               1 × p50 3.1  p95 3.1  max 3.1  total 3.1
last runs: onCreate 0.4 ms, onWake 3.1 ms
```

A recording belongs to the room and to `irt dev`, not to the page or
command that started it, so a room records one at a time, and starting
one doesn't wake a hibernated room. It goes on through the room's
hibernations: `onHibernate()` and the next `onWake()` are in it, and
the time it was hibernated counts toward its length but adds no
samples. A change to room code, which restarts `irt dev`'s room host,
ends it and loses it, as stopping `irt dev` does. Percentiles come from a
histogram whose buckets are 4.4% apart, so a recording of any length
takes the same memory, and a p50 or p95 is at most 4.4% over the true
one and never over the max. The top bucket holds every run from about
128.6 s up, so a percentile that falls there is the max. Count, total,
self and max are exact.

The inspector's Record button and `irt rooms profile --record` use
`/v1/dev/rooms/{project}/{id}/profile/recording`, listed under
[Inspector](#inspector). `irt rooms profile --stop` stops a recording
that something else started.

Recording is for local rooms only: `irt rooms profile --record` with
`--remote` fails rather than record a deployed room.

### Lifecycle hooks

`onCreate()`, `onWake()` and `onHibernate()` run once each time a room
starts or hibernates, so a second's profile would show them only for
that second. The profile keeps each one's last run instead, in
milliseconds, as `hooks`: the inspector shows them,
`irt rooms profile` prints them on a `last runs:` line, and a recording
also counts them as phases. An async hook is timed until its promise
settles, its `await`s included, since a room isn't up until its
`onWake()` is done. A hook that throws is timed until it throws. A hook
the room doesn't define has no last run.

Under `irt dev` the last runs are kept until its room host restarts,
so `onHibernate()`'s shows once the room has hibernated. A deployed room's
profile has the hooks that ran since it last started: `onCreate()` or
`onWake()`.

## Simulated network conditions

`simulateNetwork()` from `@irtio/client/dev` wraps the client's transport so
a local game feels like it's on a real network:

```ts
// web/main.ts
import { connect } from "@irtio/client";
import type { DevConnectInit } from "@irtio/client/dev";

// Open the game with ?slow to try it at 150 ms with jitter and loss.
const init: DevConnectInit = {};
if (new URLSearchParams(location.search).has("slow")) {
  init.dial = (await import("@irtio/client/dev")).simulateNetwork({ rttMs: 150, jitterMs: 20, loss: 0.05 });
}

const room = await connect("https://rooms.irt.io/my-game/main", init);
```

`DevConnectInit` is `connect()`'s `ConnectInit` with a `dial`, the hook
that opens the client's transport. It's typed in `@irtio/client/dev`
rather than on `ConnectInit`, as it's for development, and `connect()`
and `new RoomClient()` take it as a `ConnectInit`.

| Condition | Meaning |
|---|---|
| `rttMs` | Round-trip time to add, split each way by `upShare` |
| `jitterMs` | Each one-way delay is up to this much above or below its share of `rttMs`, never below 0 |
| `loss` | Fraction of unreliable messages dropped each way, 0 to 1 |
| `upShare` | Share of `rttMs` on the way to the room, 0 to 1; 0.5 by default. Home and mobile links are often slower up than down |

The conditions are read for each message, so changing a field of the
object you passed, such as raising `rttMs` mid-game, takes effect at
once. A test does this to check how a game copes with a latency spike.

Reliable messages, calls, state updates and owner writes are never
dropped; they're delayed and arrive in order, as on a real stream.
Unreliable messages (`send()` with `{ unreliable: true }`), inputs and
pings can be dropped and can overtake each other, as datagrams do.

It refuses a room URL whose host isn't `localhost`, a name under it
such as `my-game.localhost`, `127.0.0.1` or `::1`, so `connect()` rejects
with an `IrtError` saying so, rather than one about reaching the room;
pass `{ allowRemote: true }` as the second argument to use it against
`rooms.irt.io` on purpose. Importing it dynamically, as the example does, keeps it out of the
game's main bundle; it isn't part of `@irtio/client`'s core entry.

The second argument also takes `dial`, the transport to wrap, and `clock`
and `random`, which tests use to make delays and loss deterministic.

## Dev panel

`<irt-dev-panel>`, from `@irtio/client/dev`, or
`https://irt.io/client/5/dev.js` on a page without a build step, puts a small bar in the
game page's bottom-right corner with the irt.io logo, a cog and its
shortcut, Ctrl+`. While the panel's network settings are slowing the
connection, the bar also shows an icon for each one in play, with its
value: being offline, latency, jitter and packet loss, and while it
records or plays an [input recording](#recorder), how long. The shortcut or
a click opens a panel down the right side of the page, styled after
shadcn/ui's zinc theme, light or dark as the system is. It has six
menus of its own, Network, Room, Calls, Stats, Recorder and Saved
values, and
below them whatever controls the game adds for the values it's tuning.
A reload opens the panel again at the menu it showed, if it was open,
without taking the keyboard from the game.

```ts
// web/dev.ts
import { connect } from "@irtio/client";
import type { DevConnectInit } from "@irtio/client/dev";

const tuning = { speed: 6, gravity: 9.8, fly: false };

// Open the game with ?dev for the panel.
const dev = new URLSearchParams(location.search).has("dev") ? (await import("@irtio/client/dev")).devPanel() : undefined;
const init: DevConnectInit = {};
if (dev) init.dial = dev.dial;
const room = await connect("https://rooms.irt.io/my-game/main", init);
if (dev) {
  dev.client = room;
  dev.bind(tuning, "speed", { min: 0, max: 20, step: 0.5 });
  dev.bind(tuning, "gravity", { min: 0, max: 30 });
  dev.bind(tuning, "fly", { label: "Can fly" });
}
```

`devPanel()` adds the panel to the page, or returns the one already
there. Pass its `dial` to `connect()` for its network menu, and set its
`client` to the room client for the connection's status, its room's
menu, its calls and its stats.

### Keyboard

Everything in the panel works from the keyboard. Opening it focuses its
first row, and closing it gives focus back to where it was.

| Key | Does |
|---|---|
| Ctrl+` | Opens and closes the panel |
| Up, Down | Moves to the row above or below; Home and End go to the first and last |
| Left, Right | Moves a slider, changes a select's option or a radio group's choice |
| Enter, Space | Presses a button, opens a submenu, toggles a checkbox |
| Right | On a submenu's row, opens it |
| Left | On a button in a submenu, goes back |
| Escape | Clears the search, goes back from a submenu, or closes the panel |
| / | Searches the menu showing: rows that don't match hide, and a submenu stays while any row in it matches |
| Delete | Resets the focused control to its default |

Keys and clicks in the panel don't reach the game's own listeners on
the window or document, so typing in a text field doesn't move a player.
Opening it leaves pointer lock.

### Network

The Network menu shows the connection's ready state, transport and round
trip, and slows the connection down while the game runs, as
[`simulateNetwork()`](#simulated-network-conditions) does: a preset or
latency, jitter and packet loss of your own, which take effect at once,
without reconnecting. The presets are these conditions, to pass to
`simulateNetwork()` or a test client's `network` to test the same:

| Preset | `rttMs` | `jitterMs` | `loss` |
|---|---|---|---|
| LAN | 10 | 2 | 0 |
| Good broadband | 50 | 10 | 0.005 |
| Mobile | 150 | 40 | 0.02 |
| Poor wifi | 300 | 120 | 0.08 |

Offline drops the connection and fails every reconnect until it's
cleared, and Drop connection closes the connection as a failing network
would, so the client reconnects. Like `simulateNetwork()`, its `dial` refuses rooms
that aren't local. `room.rtt` is the smallest of the client's recent
pings, so it takes several seconds to rise after latency goes up.

### Room

The Room menu drives the client's room under `irt dev`:

| Row | Does |
|---|---|
| Inspect | Shows the room's status, tick, `room.state`, the client's own private state, its entities and connections, refreshed every second |
| Bots | Adds a bot of each behaviour the room's definition declares in `bots`, and removes bots, as `room.bots.add()` and `remove()` would |
| Sleep | Hibernates the room while holding its connections, as a room that sleeps does; the next message wakes it |
| Hibernate | Hibernates the room, closing its connections with 4011, as when it hibernates by its own request |
| Wake | Wakes a hibernated room with no connection, as a server API call would |
| Crash | Restarts the room host as if it crashed: its rooms restart from their room state, and clients reconnect with 4008 |
| Save room state | Saves the room's state, to restore later |

Restoring a saved state puts the room back to it: a running room starts
again from it, and its clients reconnect at once and get its state.
Saved states are kept in `.irt/data`, so they outlast `irt dev`
restarting the room host when room code changes. Each room keeps its
newest 20; saving another drops the oldest.

`irt dev` also saves each awake room's state on its own every 10
seconds while it changes, so you can go back to just before something
went wrong without having saved first. It keeps one of these automatic
saves every 10 seconds for the last minute, every minute back to 10
minutes and every 10 minutes back to an hour, but at most 20 a room,
so the oldest of the hour can go first. A day after a room's newest
automatic save, as when it hasn't run since, it drops them all. The
list marks them "(auto)", and they don't count toward the 20 saved by
hand.

### Calls

The Calls menu sends any of the client's calls: type its name, which
suggests the schema's declared calls, and its args as JSON, and Send
shows the reply, or the error the client got.

### Stats

The Stats menu shows the page's frame rate, the client's round trip and
jitter, bytes and messages a second each way, and the p95 and longest
`tick` and `flush` of the room's last second from its
[tick profile](#tick-profiler), then [`<irt-drift>`](#prediction-drift)
for the client's predictions.

### Your own controls

Each control has a label and a value, and takes `onChange`, which runs
whenever the value changes: by the person, a restore or setting `value`.
Each returns its control, whose `value` reads and sets it and whose
`default` is the value it started with.

```ts
// web/tuning.ts
import { devPanel } from "@irtio/client/dev";

const dev = devPanel();
const speed = dev.slider("Speed", { min: 0, max: 20, step: 0.5, value: 6 });
dev.number("Lives", { value: 3, min: 1 });
dev.text("Player name", { value: "Ada" });
dev.text("Notes", { multiline: true });
dev.select("Difficulty", { options: ["easy", "normal", "hard"], value: "normal" });
dev.radio("Team", { options: [{ value: 1, label: "Red" }, { value: 2, label: "Blue" }] });
dev.checkbox("God mode", { onChange: (on) => console.log("god mode", on) });
dev.button("Respawn", { key: "r", onClick: () => console.log("respawn") });
dev.monitor("Distance", () => step(1));

const camera = dev.menu("Camera");
camera.slider("Zoom", { min: 0.5, max: 4, value: 1 });

const items = dev.menu("Items");
for (const item of ["Sword", "Shield", "Potion"]) {
  items.button(item, { text: "Add to inventory", onClick: () => console.log("give", item) });
}

export function step(dt: number) {
  return speed.value * dt;
}
```

| Method | Control |
|---|---|
| `slider(label, { min, max, step?, value? })` | A slider; `step` defaults to a hundredth of the range and `value` to `min` |
| `number(label, { min?, max?, step?, value? })` | A number field, which keeps its value while what's typed is out of range |
| `text(label, { multiline?, value? })` | A text field, or with `multiline` a text area |
| `select(label, { options, value? })`, `radio(label, { options, value? })` | A select or radio group; each option is a string, a number, or `{ value, label }` |
| `checkbox(label, { value? })` | A checkbox |
| `button(label, { text?, key?, onClick })` | A button showing `text` beside the label, or the label alone without `text`; `key`, such as `"1"`, presses it while the panel is open or closed, but not while a field has focus or with Ctrl, Alt or Meta held |
| `monitor(label, read)` | A row showing what `read()` returns, read again each frame while it shows: a number to three decimals, a string or boolean as it is, anything else as JSON, and what it throws as an error |
| `menu(label)` | A submenu, shown by a row that opens it; it has these same methods |
| `bind(obj, key, options?)` | A control that keeps `obj[key]` up to date: a checkbox for a boolean, a slider for a number with `min` and `max`, else a number field, a select for a string or number with `options` (a radio group with `radio: true`), else a text field |

A control whose value differs from its default shows a dot, and a
button to reset it. A submenu shows nothing but its own rows and a back
button at the top,
and the panel's title says where you are. `menu()` with a label it
already has returns that submenu. A control added again with a label its
menu already has replaces the first, so setup code that runs twice, as
with hot reload, doesn't double the panel. A control's or button's
`remove()` takes it out, and a menu's `clear()` empties it, to build a
list again.

For code and agents that drive the panel, `dev.controls()` lists the
game's controls, buttons and monitors as `{ key, kind, value, default,
min, max, step, options, text }`, `dev.set(key, value)` sets a control,
`await dev.press(key)` presses a button, and `await dev.room(action,
arg)` does what the Room menu does: `save`, `saves`, `restore` with a
saved state's ID, `sleep`, `hibernate`, `wake`, `crash`, `inspect`,
`bots`, `add-bot` with a behaviour and `remove-bot` with a player, and
what the Recorder menu does: `record`, `stop-recording`, `recordings`,
`play` and `play-from-start` with a recording's ID, `playback` and
`stop-playback`. `dev.recording` says whether it's recording. A
playtest's coding agent reaches them with
[`play_dev`](/docs/tools/playtest#tools).

### Recorder

The Recorder menu records what you do and plays it back as you, so one
person can test an interaction with two players: record yourself in one
tab, open the game in a second tab as another player, and play the
recording while you play the second player live.

Record saves the room's state, as Save room state does, then records
every message this tab sends the room, with its time: inputs, calls,
messages and owner writes, the things a player does, but not pings or
the connection's own messages. It records through the panel's `dial`,
so the game must connect with it. Stop recording keeps the recording in
`.irt/data`, the newest 20 for each room, at most 10 minutes long.

A recording plays inside `irt dev`, not in the page: `irt dev` connects
as the recorded player and sends the recorded messages at their times,
with each input's tick moved on by the ticks since recording began, so a
room with ticks steps them as current inputs. It plays at full speed
with the recording tab in the background, where the browser slows its
timers, or closed. Play plays it from the room's state now, and From
start first puts the room back to the state saved as recording began,
so the recorded player starts where they did, as Restore does. The
other players stay connected through it, and reconnect at once after
From start.

The recording's player can only have one connection, so the tab that
recorded steps aside while the recording plays: the panel drops its
connection and refuses to reconnect, and it reconnects once the
playback ends. A recording played from another tab replaces the
recorded player's connection instead, which closes for good with 4012,
as when a player connects again elsewhere. Stop playback ends it early,
and the recorded player then leaves, as a player who closes the tab
does.

What's played is what the room got the first time, so the room does
what it did then only as far as it did it from those messages alone: a
room that rolls dice, reads the time or sees other players acts on what
it sees now. Owner writes set the values they set then, so an entity the
recorded player owns follows its recorded path whatever state the room
is in.

### Saved values

The panel keeps the values you change in `localStorage`, by each
control's menus and label, such as `Camera/Zoom`. A reload starts every
control at its default; the Saved values menu lists the edited values
of the previous 5 sessions that changed any, newest first, to restore
or download as JSON. A restored value goes to its control at once, or
to a control added later once it's added, and a value its control no
longer takes, such as one past a slider's new `max`, is skipped. The
menu also:

- copies this session's values as code, a JavaScript object nested by
  menu, such as `{ speed: 7.5, Camera: { Zoom: 2 } }`, to paste back as
  the defaults once a value feels right, or `dev.valuesAsCode()` gives it
- downloads this session's values, and imports a downloaded file or
  the copied code's JSON
- saves this session's values as a named preset, kept in
  `localStorage`, to apply or delete later
- resets every control to its default

The menus' own settings, such as the network's, aren't kept.

`dev.edits` is this session's edited values, `dev.previousSessions()`
the earlier sessions' as `{ started, values }`, and
`dev.restoreSession(session)` restores one, for code that wants to
restore the last session's values itself.

## Custom transports

A `Dial` from `@irtio/client/dev` is `(url: string) => Promise<Transport>`,
called with the room URL on every connect and reconnect.
`dialWebSocket(url)` takes the same URL and dials it over WebSocket, so
a dial can wrap it. A `Transport` may say what carries it as `kind`,
`"webtransport"` or `"websocket"`, which the client shows as
`transportKind`; keep the inner transport's when wrapping one. For
example, to count bytes sent:

```ts
// dial.ts
import { connect } from "@irtio/client";
import { type DevConnectInit, dialWebSocket } from "@irtio/client/dev";

let sent = 0;
const init: DevConnectInit = {
  dial: async (url) => {
    const t = await dialWebSocket(url);
    const send = t.send;
    t.send = (data, unreliable) => {
      sent += data.length;
      send(data, unreliable);
    };
    return t;
  },
};
await connect("http://127.0.0.1:7350/my-game/main", init);
```

```ts nocheck
interface Transport {
  kind?: "webtransport" | "websocket";
  send(data: Uint8Array, unreliable: boolean): void;
  close(code: number, reason: string): void;
  onmessage: (data: Uint8Array) => void;
  onclose: (code: number, reason: string) => void;
}
```

The client sets the transport's `onmessage` and `onclose` after the dial
resolves, so wrap incoming data by returning a transport of your own
whose handlers the client sets, as the inner one calls them.
`dialWebSocket()` rejects with an `Error` naming the URL it dialled when
the socket closes before opening.

## Prediction drift

`<irt-drift>`, from `@irtio/client/dev`, shows the
[drift](/docs/client/guides/prediction#drift) of each prediction a room client
runs: its verdict, `matched`, `jitter` or `diverging`, what that
usually means, the share of replays that mispredicted, the average,
peak and last misprediction with its fields, and the count of
mispredictions. Each row is labelled with the predicted entity's kind
and ID. A prediction whose [bubble](/docs/client/prediction/bubble)
has had members adds a line on it: its members now and their peak, and
[`bubbleDrift`](/docs/client/prediction/bubbledrift)'s verdict, share
of replays that moved a member and peak move, in the danger colour
while it's `diverging`. When the prediction's stepper has a status
line, the row ends with it: a [physics stepper](/docs/room/physics-sdk) shows the contacts
its replays use, such as `contacts: accurate`, or
`contacts: fast (auto switched: over time budget)` once `"auto"` has
fallen back.

```ts
// web/debug.ts
import { connect } from "@irtio/client";

const room = await connect("https://rooms.irt.io/my-game/main");

// Open the game with ?drift to watch its prediction.
if (new URLSearchParams(location.search).has("drift")) {
  await import("@irtio/client/dev");
  const panel = document.createElement("irt-drift");
  panel.client = room;
  panel.style.cssText = "position: fixed; top: 8px; right: 8px; z-index: 10";
  document.body.append(panel);
}
```

It takes the [UI kit](/docs/client/ui-kit)'s theme properties and
`labels`, and refreshes four times a second while it's in the page. It
reads `room.predictions`, which lists every prediction `predict()` made,
so it shows predictions made after it was added too.
