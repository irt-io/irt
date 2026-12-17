---
name: irt
description: Build, test and deploy multiplayer rooms and web clients on IRT (irt.io) with @irtio/room, @irtio/client, @irtio/testing and the irt CLI. Use when a project has irt.config.ts or imports @irtio/*, or when asked to add multiplayer, rooms, state sync, prediction, ownership, calls or IRT deploys to a game.
---

# IRT

IRT hosts a web game's multiplayer. Every room has a URL,
`https://rooms.irt.io/<project>/<room ID>`. The smallest game is a static
page, hosted anywhere, whose module script imports `connect` from
`https://irt.io/client/5.js` and joins a room by its whole URL, under
the project URL `https://rooms.irt.io/<project>/`. The rooms it joins are the project's
live build's room types, so a project has none until its first deploy,
and a connection before then closes with 4015. Room code (`defineRoom`
from `@irtio/room`) runs in Node on IRT's machines, many rooms per
process, syncs typed entities to clients as binary deltas, hibernates
when empty and wakes on connect; lobby and party types gather players
and hand them off to it with no code of yours. A build carries the room
code and the site together, and the CLI below deploys it.

Before writing code, read the integration guide: https://irt.io/llms-small.txt
(one page). The full docs are indexed at https://irt.io/llms.txt, and
every page is Markdown at its URL plus `.md`. Fetch them whole with
`curl`, not with a tool that summarizes, which drops tables and
signatures. The guide is the reference; these are the rules that matter
most.

## Commands

Run from the project directory, the one with `irt.config.ts`.
`npx irt` works when `@irtio/cli` is a devDependency; otherwise use
`npx @irtio/cli`.

| Do | Run |
|---|---|
| Scaffold a new project | `npx @irtio/cli init <dir> --project <slug>`, then `npm install` |
| Scaffold a physics game (Rapier 2D, a predicted character, no bundler: the page's import map loads `@irtio/physics/rapier2d` from irt.io) | `npx @irtio/cli init <dir> --project <slug> --template physics`, then `npm install` |
| Run tests (Vitest) | `npm test` |
| Run the room locally with simulated players and check invariants (visibility leaks, lost owned writes, room errors, limits, reconnects, convergence, cheats, bandwidth); exits 1 on a failure | `npx irt simulate --players 20`, with `--drops 4` for reconnects, `--rtt 120 --loss 0.02` for a slow network, `--cheaters 2` to check write handlers refuse illegal writes and `--max-tick-bytes 2000` for a bandwidth budget; the scenario and custom invariants go in `irt.sim.ts` |
| Run the room host and site locally on http://127.0.0.1:7350 | `npx irt dev` |
| See a local room's connections, state, private state, entities, recent messages and calls, and tick profile | While `npx irt dev` runs, open http://127.0.0.1:7350/v1/dev/, or `curl -s http://127.0.0.1:7350/v1/dev/rooms/<project>/<room>` for JSON |
| Typecheck, check that the room bundles, and get its schema hash | `npx irt build` |
| Turn a 3D level exported as `.glb` into a collision file for `trimesh()` in `@irtio/physics/rapier3d`, with its named empty nodes as `points`; room code imports the `.bin`, the client fetches it, and the level's body takes `shapeKey: () => level.hash` | `npx irt physics bake level.glb`, with `--simplify 0.05` to merge vertices within 5 cm |
| Typecheck only (`npm test` doesn't) | `npm run typecheck` |
| Deploy: build, upload, make live | `npx irt deploy` |
| Upload without going live | `npx irt deploy --no-live` |
| With a GitHub repository linked in the dashboard, each push to its branch is built and made live, and each pull request's schema is checked: list the build jobs, or read one's log | `npx irt builds`, `npx irt builds logs <id>` |
| Read room host logs, such as a stopped room's error | `npx irt logs`, `npx irt logs --follow`, or one room's with `--room <id>` |
| See each deployed build's players, errors and tick cost (average and longest tick) | `npx irt stats`, or `npx irt stats --build <id>` by minute |
| List, create, delete rooms | `npx irt rooms list`, `npx irt rooms create <id>`, `npx irt rooms delete <id>` |
| Send a room's `fetch` handler an HTTP request, as a backend does | `npx irt rooms fetch <id> /path --method POST --data '<json>'` |
| Work on local or deployed rooms | While `npx irt dev` runs in the project, `irt rooms list`, `show`, `profile`, `send` and `fetch` use its rooms, saying so on stderr; add `--remote` for the deployed project's, and `--local` in a script that means local rooms. `create` and `delete` refuse under `irt dev`: a local room is created when a client first connects |
| Set a secret, seen by room code as `env` on each hook's context | `npx irt secrets set <name> <value>` |
| Create the project in the account | `npx irt projects create <slug>` |
| Reinstall or update this skill | `npx irt skill install --force` |

If the IRT MCP server is connected (the user adds it with
`claude mcp add irt -- npx -y @irtio/cli mcp`), use its `project_status`,
`list_rooms`, `get_room_state`, `tail_logs`, and for a linked GitHub repository
`list_build_jobs` and `get_build_job_log`, to see what's deployed and running. Its
tools that change rooms, builds or bans exist only when the user started
it with `npx irt mcp --allow-writes`; don't ask for that unless the task
needs it.

To play the game with the user as a second player, use a playtest:
`@irtio/playtest` opens the game's own page in a Chromium you drive. The
user installs it with `npm install -D @irtio/playtest playwright` and
`npx playwright install chromium`, and adds its MCP server with
`claude mcp add irt-playtest -- npx -y @irtio/playtest mcp`. With
`npx irt dev` running, `play_join` the page the user is on, wait in
`play_listen`, answer with `play_say`, and act with `play_do` and
`play_reflex`. The game's commands and reflexes go in a playtest module
(`definePlaytest`), named by `playtest.module` in `irt.config.ts` and
never inside the site's files. See https://irt.io/docs/tools/playtest.

`irt login` needs a person at a browser, and its code expires 10 minutes
after it's printed. Don't run plain `irt login` in the background: run
`npx irt login --no-wait`, give the user the link it prints and when it
expires, and once they say they approved it, run `npx irt login --finish`.
A user without an account signs up at the link first; if the code
expires meanwhile, start again. CI uses `IRT_TOKEN` set to a project API
key instead. Run `npm test` after
every change to room code, `npx irt simulate` after changes to interest,
ownership or prediction, and `npx irt build` before saying a change is
ready to deploy. Don't deploy unless the user asked.

Every account can deploy. A Hobby account with no credit, as a new one
is, runs on free usage: 1 room awake at a time, 4 connections in a room
and 2 room-hours a day. Any credit, a gift link's included, lifts those
limits: a `standard` room then takes 64 connections, and usage past 2
room-hours a day is paid from credit. `npx irt whoami` prints the
balance; check it before telling the user how many can play.

## Hook shapes

Every hook takes what happened first and a context last, as call
handlers do: `onCreate({ room })`, `onWake(wake, { room })`,
`onAlarm(alarm, { room })`, `onJoin(conn, { room })`,
`onMessage(message, { room, connection, unreliable, viewTick })`,
`onLeave(conn, { room, left })`, `onPlayerLeave(player, { room })`,
`onTick({ room, dt })`, `onHibernate({ room })`, write handlers
`(write, { room, connection, entity })`, bot `start(bot, { room })` and
`tick(bot, { room, dt })`, and interest `keysOf(entity, { room })` and
`around(conn, { room })`. `keysOf`, of interest and audiences, can be one
function per entity kind, `{ hero: (hero) => [...], monster: (m) => [...] }`,
each typed with its kind's entity, since `e.kind === Hero` doesn't narrow;
a kind left out has no keys. Destructure only what you use. Every context
has `env`, the project's secrets, and `signal`, which aborts once the room
has hibernated or stopped. A backend reaches a room with an HTTP request
that `fetch(request, { room })` answers with a `Response`, such as
`Response.json(...)`. `room.hibernate()` hibernates now;
`room.hibernate({ keepConnections: true })` sleeps instead.

## Integration rules

1. **One schema module.** `defineSchema({ state, private, entities })` in
   a file both the room and the client import. The client's schema hash
   must equal its room's build's exactly, or it closes with 4004. Any change
   to a field, type, writable list or the order of `entities` changes it.
2. **Game state lives in room state only:** entities, `room.state`
   (shared) and `room.private(conn)` (per player ID, kept 24 hours after
   they leave by default; set `privateRetention` in `defineRoom`, in ms or
   `"forever"`, for longer). `room.private("player-id")` reaches an absent
   player's, or is `undefined` if they have none;
   `room.private(id, { create: true })` creates it, so do that only for
   trusted IDs. `room.privatePlayers()` lists who has one. State no client
   may see, such as a deck's order, goes in entities of a kind declared
   `entity(..., { hidden: true })`, which are saved but never sent to any
   connection; don't hide data with `interest`. Fields only some players
   may get, such as an enemy's health, are `restricted` in `entity()`:
   the owner gets them, and `audiences` on `defineRoom` gives them to
   connections that share a key with the entity, such as teammates and
   spectators; the rest hold defaults. `conn.data`, `room.data`
   and module variables are not saved. Module variables are shared by
   every room in the process: keep only constants and code there.
3. **`onJoin` must reuse the player's existing entity.** After a crash the
   room restarts from room state and `onJoin` runs again with no `onLeave`
   first. Look it up by a `player` key field or `room.entities.ownedBy`.
4. **`onLeave`, then `onPlayerLeave` for every present player, run before
   every hibernation**, which waits up to 5 s for their promises and the
   data calls they start, so saving player data there is kept. Delete a
   player's avatar in `onPlayerLeave`, or
   give an owned avatar's kind `onOwnerLeave: "delete"`. Otherwise
   `onPlayerLeave` runs at the next tick after `client.close()`, or 10 s
   after a dropped connection with no new one, so a dropped network
   keeps the avatar. Anything on an entity it deletes is gone when the
   room sleeps. Keep scores and inventories in private state or
   `room.state`. A kind's `onOwnerLeave` (`"room"` by default, or
   `"delete"`) applies to what the player still owns after
   `onPlayerLeave`, but not at a hibernation; after a wake it applies to
   owners not back within 10 s. A closed tab is a drop unless the page
   calls `room.close()` on `pagehide`, and a player can leave just
   before losing.
5. **Writes are tracked by assignment.** Set fields; deltas go out at the
   end of the tick. Mutating a `json` value in place sends nothing: assign
   a new value. Declare json fields with an initial value,
   `json<string[]>([])`, typed `T`; `json<T>()` is `null` until set and
   typed `T | null`. Use `bytes` and `entity.patch` for big data, and split
   worlds into chunk entities (an entity must fit in 61,376 bytes).
6. **Validate everything from clients** in the room: messages in
   `onMessage`, call arguments by declaring them with
   `defineCalls({ buy: call({ item: "string" }) })` so the room checks
   them (or a `parse` per call), inputs in the stepper's `parseInput`,
   owner writes in a handler per kind in `writes`. Return early to
   reject; don't throw from `onMessage`. A call whose handler returns a
   value needs `.returns<Reply>()`; in a JavaScript schema such as
   `web/schema.js`, cast it in JSDoc instead:
   `/** @type {import("@irtio/client").CallDeclaration<{ ms: number }, { rank: number }>} */ (call({ ms: "u32" }).returns())`.
7. **Pick the right channel.** State sync for anything continuous;
   `room.send`/`broadcast` and `client.send` for events; `client.calls.name(args)`
   and handlers `name(args, { room, connection })` in `calls` for request and reply; ownership (`entity(..., { writable })`
   plus `writes`) for values a player sets directly, such as a cursor or
   aim; a stepper plus `room.predict` for movement that must feel instant.
   For hitscan shots, check targets where the shooter saw them (rule 13),
   with the client aiming at what `client.interpolate` draws.
   Declare a stepper's input fields as a kind,
   `defineSchema({ ..., input: entity("input", { mx: "i8", aim: "f32" }) })`,
   so inputs go as about 48 bytes a message instead of 200 to 300 of JSON.
8. **Steppers are deterministic.** `step(world, inputs, dt, tick)` reads only its
   arguments: no `Math.random`, `Date.now` or module state. Time rules use
   `tick`, and the shared state is `world.get(0)` on both sides. Pass
   `predict({ idle })` so a standing player sends no inputs. Declare fields only
   the owner's prediction reads, such as a car's velocity, `restricted`. Don't move the
   predicted entity in `onTick`. Don't make stepper-driven fields writable.
   On the client, draw timers the stepper times by `tick` against
   `prediction.tick`, the local player's timeline; `client.tick` stops in
   a room where nothing changes. Never play sounds or effects from
   `step`, since replays run it again: list a kind in the schema's
   `events`, `world.emit(Shot, { x }, { by: player })` in the step, and
   handle it with `prediction.onEvent(Shot, { predict, confirm, reject,
   unpredicted })`; `world.live` is false on replays. Create and delete
   entities an input makes, such as a dropped bomb, in the step with
   `world.create(Bomb, values, { by: player })` and `world.delete(e)`, and
   draw them from `prediction.all(Bomb)` each frame, so the player sees
   them at once; `prediction.onSpawnResolved` gives the room's ID. Create
   from timers in `onTick`, and never store a spawn's ID in a field.
9. **Calls aren't retried.** A call that fails by timeout or disconnect may
   have run. Make state-changing calls safe to repeat. Reject a call for a
   game rule with `throw new CallRejected(message)` from `@irtio/room`; any
   other error is logged as a room error with its stack. A call can hand
   off its own caller with `room.handoff` and reply: the client waits up
   to 3 seconds for its calls' replies before it leaves the old room.
   In the client's `handoff` event, `e.detail.as(matchSchema)` gives the
   new room's client typed for its schema; it throws if the hash differs,
   or the handoff's error if the client couldn't connect.
   `to: { type, room: id }` hands people into the room of that ID,
   creating it if it doesn't exist, for a world of zones; a person given
   as `{ player, data }` brings `data` to the next room's
   `connection.handoff` in `onJoin`. A handoff that creates or wakes a
   room moves each player at most 3 times a minute, while one into an
   active room counts apart, 60 times a minute;
   a `HandoffFailed` with `reason` `limit` lists who was over in
   `players`.
10. **Time in ticks.** Store `endsAt = room.tick + seconds * tickRate` in
    room state and compare in `onTick`. Room code's timers don't survive
    hibernation and don't follow the test clock. Ticks run for 30 s after
    the last player leaves, then stop while hibernated: freeze timers and
    bots when `onLeave` sees `room.connections.size === 0` and resume
    when `onJoin` sees 1, or shift deadlines by `onWake`'s `elapsed`.
    For a deadline that must pass with no one connected, such as a turn
    that times out after a day, store it as `room.now()` milliseconds and
    `room.setAlarm` it: `onAlarm` runs then, waking the room if it's
    hibernated. Give each deadline its own alarm with
    `room.setAlarm(at, { name })`; `onAlarm({ name })` runs once for each.
    A room whose players stay connected but rarely act, such as a turn-based
    game or a chat, can set `sleep: { after: 30_000 }` on its definition:
    it hibernates while the router holds its connections, and the next
    message, call or close wakes it with `onWake`'s `slept` true and no
    `onJoin` or `onLeave` for those who stayed. Only opt in when every
    deadline is in the alarm and `conn.data` is JSON under 4 KB.
11. **Keep `onTick` fast.** Rooms in a process share one event loop; a
    5-second block kills the process.
12. **Changing saved shapes needs a migration.** Renaming or removing a
    field or kind, or changing a type, needs `version` incremented and
    `migrations[version]` converting plain `RoomState`. Adding fields or
    kinds doesn't. Never edit a released migration.
    `npx irt migrate create <name>` compares the schema with the live
    build's and prints the next step, with each change it needs to handle;
    `--against <room ID>` compares with a room's room state under
    `irt dev` instead, and `--against <file>` with a saved state's file.
13. **Check shots where the shooter saw the target.** Record the fields a
    hit check reads with `defineHistory(Kind, ["x", "y"])` listed in
    `defineRoom({ history })`, send the shot in the input, and check it
    in `onTick` against `room.rewind(history, conn.viewTick)` with
    `conn.input`, never in the stepper, which also runs on the client.
    The history is memory only, at most 8 MB a room, and empty after a
    wake. With physics, `castRay` from `@irtio/physics` casts against
    rewound poses.
14. **Data that outlives rooms goes in player data, collections and
    leaderboards,** declared under `settings.data` in `irt.config.ts`:
    `room.playerData(player)` (`get`, `set`, `increment`, `delete`,
    `list`, `refresh`), `room.collection(name)` (`get`, `put`, `list`,
    `delete`) and `room.leaderboard(name)` (`submit`, `top`, `around`).
    Load a player's data in `onJoin` and keep it in memory; a `get` within
    5 s of the room's last read or write of the key comes from the room's
    cache, but `list`, `top` and `around` are a call every time, so never
    run them per tick. After `E_UNAVAILABLE` retry a write with
    `version`. Mark authorship with `owner`, not `meta`, and submit
    scores from room code: a score a client submits can be faked. A
    collection with `clientRead: "own"` lets each client read only the
    entries it owns, such as one entry per seat for "my games"; pass
    `owner` on every room `put`, since leaving it out clears it.

## Client rules

- `` await connect(`${PROJECT}forest-7`, { schema }) `` before using
  `room.state`, `send` or `room.calls`. `connect` takes the whole room
  URL, and `createRoom`, `joinByCode`, `listPublic`, `quickJoin` and
  `dataClient` take the project URL first, as
  `createRoom(PROJECT, { joinCode: true })`; a relative URL such as
  `"forest-7"` is a `TypeError`. `PROJECT` comes from `web/project.js`, which `irt init`
  writes: `irt dev`'s, `http://<host>:7350/<project>/`, while the page is
  served from this machine or the local network, and the deployed
  project URL, which `irt deploy` prints, otherwise. Build a room URL
  from an ID in a link with `new URL(id, PROJECT)`, which escapes it. The
  UI kit's elements that find rooms need `project="<project URL>"`.
  Never hard-code a router, region or `location.origin`.
- The SDK reconnects by itself. Don't reconnect on `close`. Reload only
  on 4004. Show a message on 4012 (the player connected elsewhere) and
  offer a rejoin on 4011.
- After an `open` event with `reconnected` true, entity objects are new;
  look them up again.
- Copy an entity with `entity.toJSON()`; its fields are accessors, so
  `{ ...entity }` has only `id` and `kind`.
- `prediction.entity` is undefined while `find` finds nothing, such as
  before the entity is in view; read it as `p.entity?.x ?? 0`. Draw with
  `prediction.render(["x", "y"], { snapDistance: 64 })` so a respawn or
  teleport jumps instead of sliding across the map.
- For a player list, use `room.presence` (its `join`, `change` and
  `leave` events, and `setStatus`) rather than an entity kind: every room has it,
  every connection sees it, and the room sets names with
  `room.presence.set`. It isn't room state: after a wake or a crash the
  room's presence holds only its bots and refills as people reconnect.
  To keep people and bots at a number, call
  `room.bots.fill(n, behaviour)` once in `onCreate`: it waits out the
  grace after a wake or crash and gives joining people bots' seats.
- Client entities are read-only except writable fields of entities the
  player owns (`room.entities.mine(kind)`).
- Connecting to a room ID that was never created creates it only with
  `players.createRooms` on, deployed and under `irt dev` alike; with it
  off it closes with 4002. Then create rooms with `irt rooms create <id>`
  or the HTTP API.
- `quickJoin` picks hibernated public rooms too, and a hibernated room
  has no players. A game with fixed seats, such as a turn-based duel,
  calls `room.setPublic(false)` in the room once its seats are taken, so
  strangers aren't sent into it, and refuses late joiners in `onJoin`
  (a quick join that already returned the ID may still connect).
- Guests are per tab by default: two tabs are two players. Connect with
  `guest: "browser"` for one guest per browser, where two tabs are one
  player.
- `room.stats` counts messages and bytes in and out by message type
  (`received.state`, `sent.input`, ...) and has `lastUpdate`, the last
  state update's size; use it to measure a deployed game's traffic.
- `dataClient(PROJECT)`, or `room.playerData`,
  `room.collection` and `room.leaderboard` on a connected client, reach
  the same data over HTTP for the client's own player, with no room
  needed. A guest is the same player there and in rooms. For a
  leaderboard on a start screen, `top()` needs no guest while
  `players.guests` is on; with guests off, turn on
  `players.readLeaderboardsWithoutToken` for the same.
- To show players a clip without a backend, make it with
  `room.clip({ seconds, share: true })`, broadcast `{ room: room.id,
  clip }`, and load it with
  `loadClip({ room: new URL(message.room, room.project), clip, token })` from
  `@irtio/client/replay`, which tries a 404 again for
  about 4 seconds while the clip is written. A recording with
  `private: true` can't share clips.
- To try a game under latency and loss locally, pass a `DevConnectInit`
  with `dial: simulateNetwork({ rttMs: 150, jitterMs: 20, loss: 0.05 })`,
  both from `@irtio/client/dev`, to `connect`. Import it dynamically so it stays out of
  the main bundle; it refuses rooms that aren't local.
- For values you're tuning while playing, `devPanel()` from
  `@irtio/client/dev` adds a panel (Ctrl+`) to the page: `dev.bind(obj,
  "speed", { min: 0, max: 20 })`, `dev.slider`, `number`, `text`,
  `select`, `radio`, `checkbox`, `button(label, { text, onClick })` for
  cheats such as giving an item, and `dev.menu(label)` for a submenu
  with the same methods. Pass `dev.dial` to `connect` for live latency,
  loss and dropped connections, and set `dev.client = room` to save and
  restore the room's state under `irt dev`. Edited values outlast a
  reload in its Saved values menu, which also copies them as code to
  paste back as defaults. `dev.monitor(label, () => value)` shows a live
  value, `button(..., { key: "1" })` binds a hotkey, and in a playtest
  `play_dev` lists, sets and presses the panel's controls. Its Recorder
  menu records what a tab sends from a saved state and plays it back in
  irt dev as that player, to test against yourself from a second tab.

## Tests

Use `@irtio/testing`; no network or account needed.

```ts
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import config from "../irt.config.js";
import room from "./room.js";
import { Player } from "./schema.js";

test("a move reaches the other player", async () => {
  // The host doesn't read irt.config.ts; config gives it the settings, and
  // `type: "match"` a room type's maxPlayers, size and retention.
  const t = testRoom(room, { config });
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });
  alice.send({ type: "move", x: 1 });
  await t.host.tick();
  expect(bob.view(Player)).toContainEqual(expect.objectContaining({ player: "alice", x: 1 }));
});
```

Cover each path a room can lose its process by: `t.hibernate()` (runs
`onLeave`, clients close with 4011), `t.host.crash()` then
`client.reconnected()` (no `onLeave`, `onJoin` again), and
`client.drop()` then `client.reconnected()`. Assert after
`await t.host.tick()`. Use `t.stored()` to check what's saved,
`client.expectCorrected` for ownership, `prediction.settled` for
prediction, and `await t.settle(client.client.calls.name(...))` for calls: it
ticks until the call and every other client's calls and owner writes
have settled, and resolves or rejects as the call does.
`RoomStoppedError` from `tick` means room code threw where it stops the
room; read its message. Type test helpers' parameters as `TestRoomOf<typeof room>` and
`TestClientOf<typeof room>`; `TestClient<S, P>` without the calls
parameter makes `client.calls` empty.
Type a room helper's parameter as `RoomOf<typeof schema>`, or with the
kinds, `Room<typeof State, typeof Private>`; `Room<typeof schema>` is a
type error. `RoomOf<typeof schema, D>` types `room.data` as `D`.
`CallsOf<typeof schema>` types client code that takes the calls as
functions, `{ buy(args): Promise<reply> }`, instead of the whole client.

## Debugging close codes

| Code | Likely cause | Fix |
|---|---|---|
| 4001 | Token expired or invalid, or guests off | New token; check `players.guests` |
| 4002 | Room never created, or deleted, and `players.createRooms` off | Create it first |
| 4004 | Client schema differs from the room's build | Rebuild the client from the same schema module; call `reloadForNewBuild()`, which reloads once, never in a loop |
| 4005 | Over 240 messages a second or 64 KB | Send less; use state sync |
| 4006 | `onJoin` threw, or `kick` | `npx irt logs` |
| 4007 | Room code threw and the room stopped | `npx irt logs`; fix, test, deploy |
| 4012 | Same player connected again | Expected with two tabs with `guest: "browser"` |
| 4013 | Player banned from the project | Tell the player |
| 4014 | Room code banned the player with `room.ban`, or their network with `network: true` | Show `reason`; other rooms still take them |
| 4015 | Room is of another type than the client's `type`, as a match a lobby or `createRoom(project, { type })` made, or the build has no such type | `reason` says which; for a room of another type it names the type to pass, as `connect({ ..., type: "match" })` |
| 4016 | The account is on free usage and at one of its limits | `reason` names the limit; adding credit lifts it |
