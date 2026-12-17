---
title: Building with a coding agent
description: "The whole IRT integration on one page, sized for a coding agent's context: the room and client contract, state sync, ownership, prediction, bots, calls, testing, deploying, plan limits and the mistakes to avoid."
section: Guides
order: 7
---

This page is the IRT integration in one place, for coding agents and for
people who want the short version. It's also served alone as
[/llms-small.txt](/llms-small.txt). Every section links to the full page.
For an agent working in a project, `npx irt skill install` writes these
rules as a Claude Code skill to `.claude/skills/irt/SKILL.md`, and
[`irt mcp`](/docs/tools/mcp) is an MCP server that lets the agent
search the docs and read the project's builds, rooms and logs.

Every docs page is Markdown at its URL plus `.md`, such as
`https://irt.io/docs/room/guides/bots.md`, and
[/llms.txt](/llms.txt) lists them all. Fetch them whole, with `curl`
or another tool that returns the file as it is: a fetch tool that
summarizes a page drops its tables and signatures, and can return
examples the page doesn't have.

## What IRT is

IRT hosts a web game's multiplayer. A **room** is one running game
instance with a **room URL**, `https://rooms.irt.io/<slug>/<room ID>`,
that clients connect to. Rooms hibernate to object storage when empty
and wake when someone connects.

A game is a static page, hosted anywhere with no install or build, and
the room code its rooms run. Sign up and create the project at
`app.irt.io` and deploy its room code with the CLI; then the page
connects:

```html
<!doctype html>
<meta charset="utf-8">
<title>My game</title>
<script type="module">
  import { connect } from "https://irt.io/client/5.js";

  const room = await connect("https://rooms.irt.io/my-game/main");
  room.addEventListener("message", (e) => console.log(e.data));
  room.send({ hello: "everyone" });
</script>
```

The room types are the live build's, so a project has none until its
first deploy, and a connection before then closes with 4015. Serve the
page from any web server; a module script doesn't load from `file:`.

Room code is TypeScript that holds the game's rules, state that
outlasts a visit and typed calls. IRT runs it in Node and syncs its
typed state to clients as binary deltas. A lobby or party type runs no
room code: it's declared in `irt.config.ts` with its settings, gathers
players and hands them off to a room with room code. Room code is deployed with
the CLI as a **build**, which can include the game's **site**, served
at `https://<slug>.irt-serve.com`; the page can stay hosted anywhere.

| Package | Where | What |
|---|---|---|
| `@irtio/room` | room code | `defineRoom()`, `implement()`, `defineSchema()`, `entity`, `json`, `CallRejected`, `defineStepper()`, `grid`, `combine`, `CloseCode`, `DataError` |
| `@irtio/client` | browser and Node clients, shared schema modules, also at `https://irt.io/client/5.js` | `connect()`, `RoomClient`, `IrtError`, `createRoom()`, `joinByCode()`, `listPublic()`, `quickJoin()`, `dataClient()`, `DataError`, and the schema exports: `defineSchema()`, `entity`, `json`, `string()`, `call()`, `defineCalls()`, `defineStepper()` |
| `@irtio/input` | browser games, optional | `createInputs()` with key, mouse, gamepad and aim bindings, `inputs.pointer`, and `mountBindings()` from `@irtio/input/ui`; see [Input](/docs/client/guides/input) |
| `@irtio/testing` | tests | `testRoom()`, `createTestHost()`, `RoomStoppedError` |
| `@irtio/cli` | shell, `npx irt` | `init`, `dev`, `build`, `deploy`, `logs`, `rooms`, `secrets`, `projects`, `skill`, `mcp` |

A shared module a page loads with no bundler imports these from
`@irtio/client`, as `web/schema.js` does; `shared.ts` below assumes a bundler.

The CLI, `@irtio/cli`, needs Node 24 or later: `npx irt <command>` runs
it in a project that has it as a devDependency, and `npx @irtio/cli`
anywhere.

```sh
npx @irtio/cli init my-game --project my-game   # scaffold
cd my-game && npm install
npx irt login --no-wait                       # once: the user approves the link it prints
npx irt login --finish                        # then saves the token
npx irt projects create my-game               # once
npx irt dev                                   # room host and site on http://127.0.0.1:7350
npm test                                      # vitest
npx irt deploy                                # build, upload, make live
```

A scaffolded project: `irt.config.ts` (`project`, `rooms: { default:
"src/room.ts" }`, `site: { dir: "web" }`, and only settings that aren't
defaults), `src/room.ts` (default export `defineRoom(...)`, no
`tickRate`, a typed `move` call), `src/room.test.ts`, `web/schema.js`
(the schema in plain JavaScript, shared by the room and the page),
`web/project.js` (`PROJECT`, the project URL: `irt dev`'s when served
from this machine or network, else the deployed one) and
`web/index.html`, a page with no build step, whose `<head>` import map
maps `@irtio/client` to `https://irt.io/client/5.js`; keep it.

## A shared counter

In a fresh scaffold, replace `web/schema.js`, `src/room.ts` and the body
of `web/index.html` and `src/room.test.ts` with these:

```js
// web/schema.js
import { call, defineCalls, defineSchema, entity } from "@irtio/client";

export const schema = defineSchema({
  state: entity("counter", { count: "u32" }),
  calls: defineCalls({ increment: call() }),
});
```

```ts
// src/room.ts
import { defineRoom } from "@irtio/room";
import { schema } from "../web/schema.js";

export default defineRoom({
  schema,
  calls: {
    increment(_args, { room }) {
      room.state.count += 1;
    },
  },
});
```

```html
<!-- web/index.html -->
<button>Count</button>
<script type="module">
  import { connect } from "@irtio/client";
  import { PROJECT } from "./project.js";
  import { schema } from "./schema.js";

  const room = await connect(`${PROJECT}main`, { schema });
  const button = document.querySelector("button");
  const render = () => (button.textContent = room.state.count);
  render();
  room.entities.onChange(schema.state, render);
  button.onclick = () => room.calls.increment();
</script>
```

```ts
// src/room.test.ts
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import room from "./room.js";

test("increment counts", async () => {
  const t = testRoom(room);
  const a = await t.connect({ player: "a" });
  await t.settle(a.client.calls.increment());
  expect(a.client.state.count).toBe(1);
});
```

`increment()` takes no arguments (`{}` fails typechecking). Two tabs
under `npm run dev` count together. The
[two-client smoke test](/docs/guides/testing#two-client-smoke-test)
checks it over WebSocket.

## Schema

All synced state is **entities** of declared kinds. The room and its
clients import one schema module; its hash must match exactly or the
client is closed with 4004.

```ts
// shared.ts
import { call, defineCalls, defineSchema, defineStepper, entity, json } from "@irtio/client";

// The key: the room and its clients find a runner by its player's ID
export const Runner = entity("runner", { player: "string", x: "f32", y: "f32", score: "u16" }, { key: "player" });
export const Flag = entity("flag", { x: "f32", y: "f32" });
export const Aim = entity("aim", { angle: "f32" }, { writable: ["angle"] });
export const Match = entity("match", { round: "u16", endsAt: "u32", scores: json<Record<string, number>>({}) });
export const Mine = entity("mine", { coins: "u32", volume: "u8" }, { writable: ["volume"] });

export const schema = defineSchema({
  state: Match,
  private: Mine,
  entities: [Runner, Flag, Aim],
  // Typed calls: the room's handlers and the client's room.calls are checked against these,
  // and the room checks the args against the fields.
  calls: defineCalls({ buy: call({ price: "u32" }).returns<{ coins: number }>() }),
});

export interface Input {
  dx: number;
  dy: number;
}

export const stepper = defineStepper<Input>({
  parseInput(raw) {
    const i = raw as Partial<Input>;
    if (typeof i.dx !== "number" || typeof i.dy !== "number" || Math.abs(i.dx) > 1 || Math.abs(i.dy) > 1) {
      throw new TypeError("input is { dx, dy } with each from -1 to 1");
    }
    return { dx: i.dx, dy: i.dy };
  },
  step(world, inputs, dt) {
    for (const r of world.all(Runner)) {
      const input = inputs.get(r.player);
      if (!input) continue;
      r.x = Math.min(100, Math.max(0, r.x + input.dx * 20 * dt));
      r.y = Math.min(100, Math.max(0, r.y + input.dy * 20 * dt));
    }
  },
});
```

- Field types: `bool`, `u8`/`u16`/`u32`, `i8`/`i16`/`i32`, `f32`, `f64`,
  `angle` (an `f32` in radians that `interpolate()` turns the short way),
  `quat` (a rotation, `{ x, y, z, w }`, for three.js's
  `quaternion.copy`), `string` (16 KB), `bytes` (`Uint8Array`, 48 KB),
  `json` (16 KB serialized). `json<T>(initial)` types a json field `T` and every new
  record starts with a copy of `initial`; `json<T>()` starts `null` and
  is typed `T | null`.
  `string(max)`, a function both packages export, declares a string of at
  most `max` characters, as `value.length` counts: `name: string(16)`,
  not `name: "string(16)"`.
  An entity
  must fit in 61,376 bytes; split big data, such as worlds, into chunk
  entities with `bytes` and `entity.patch(field, offset, bytes)`.
- `state` is the shared state every connection sees (`room.state`).
  `private` is per player, seen only by that player (`room.private(conn)`),
  kept by player ID for 24 hours after they leave by default
  (`privateRetention` in `defineRoom()`, milliseconds or `"forever"`). `entities` lists the
  entity kinds; their order is part of the hash.
- Field names `id`, `kind` and `patch`, and kind names starting with
  `irt_`, are reserved. An entity's `id` is a number; keep a game's own
  string IDs in a field declared as the kind's `key`. Changing any field, type,
  writable list or the order of `entities` changes the hash.
- `{ writable: [...] }` lists fields the entity's **owner** may write
  from the client. The shared state can't have writable fields.
- `{ hidden: true }` declares a hidden kind: room state that's saved
  like any other, but never sent to a client, such as a deck's order or
  where the mines are. A stepper must not read hidden kinds, since a
  client's prediction never has them.

## Room

```ts
// room.ts
import { CallRejected, defineRoom, type RoomEntity } from "@irtio/room";
import { Aim, Flag, Runner, schema, stepper } from "./shared.js";

const TICK_RATE = 20;
const turn = (a: number) => ((a % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);

export default defineRoom({
  schema,
  tickRate: TICK_RATE,
  stepper,
  onCreate({ room }) {
    room.entities.create(Flag, { x: 50, y: 50 });
    room.state.endsAt = 60 * TICK_RATE;
  },
  onJoin(conn, { room }) {
    // After a crash the player's entities still exist and onJoin runs again: reuse them.
    conn.data.runner = room.entities.get(Runner, conn.player) ?? room.entities.create(Runner, { player: conn.player, x: 10, y: 10 });
    if ([...room.entities.ownedBy(conn.player, Aim)].length === 0) room.entities.create(Aim, {}, { owner: conn.player });
    room.send(conn, { type: "hello", round: room.state.round });
  },
  onMessage(message, { room, connection: conn }) {
    const m = message as { type?: unknown };
    if (m.type === "taunt") room.broadcast({ type: "taunt", from: conn.player }, { except: conn });
  },
  writes: {
    aim: (write, { room, connection: conn, entity: aim }) => ({ angle: turn(write.angle ?? aim.angle) }),
  },
  onTick({ room }) {
    const flag = [...room.entities.all(Flag)][0]!;
    for (const r of room.entities.all(Runner)) {
      if (Math.hypot(r.x - flag.x, r.y - flag.y) > 3) continue;
      r.score += 1;
      room.state.scores = { ...room.state.scores, [r.player]: (room.state.scores[r.player] ?? 0) + 1 };
      flag.x = (flag.x + 37) % 100;
    }
    if (room.tick >= room.state.endsAt) {
      room.state.round += 1;
      room.state.endsAt = room.tick + 60 * TICK_RATE;
    }
  },
  onPlayerLeave(player, { room }) {
    const runner = room.entities.get(Runner, player);
    if (runner) room.entities.delete(runner);
  },
  calls: {
    buy({ price }, { room, connection }) {
      const mine = room.private(connection);
      if (mine.coins < price) throw new CallRejected("not enough coins");
      mine.coins -= price;
      return { coins: mine.coins };
    },
  },
});
```

`tickRate`, from 1 to 120, gives a room ticks. Declare it when the room
simulates: `onTick()`, a stepper, a history and bots with a `tick` hook
need it, and so does movement clients interpolate. Leave it out for
turn-based, board, card, chat and editor rooms. A room without ticks
sends what its code changed as soon as that code yields, replies to a
call right after its handler, and applies owner writes as they arrive.

| Hook | Runs | If it throws |
|---|---|---|
| `onCreate({ room })` | once, for a new room | room stops (4007); a `CallRejected` refuses the room, which isn't created (4002 with its message) |
| `onWake({ elapsed }, { room })` | when the room starts from room state: after hibernating, or after a crash | room stops |
| `onAlarm({ name, at, retry }, { room })` | once for each alarm from `room.setAlarm(at, { name })` when it's due, earliest first; `name` is `""` for `setAlarm(at)` | retried, then dropped |
| `onJoin(conn, { room })` | each connection, each reconnect included; again after a crash, with no `onLeave()` before | that connection closes with 4006 |
| `onMessage(message, { room, connection, unreliable, viewTick })` | each message, as it arrives | logged, message dropped |
| `writes: { [kind]: (write, { room, connection, entity }) }` | each owner write to an entity of that kind, at the start of a tick, or just before a later message, call or `onLeave()` of the writer's connection; in a room without ticks, as it arrives; synchronous; return the fields to apply or `undefined` to reject | write rejected |
| `events: { [kind]: (event, { room, player, connection }) }` | each event of that kind the stepper's step emits, after the whole step and before `onTick()`, in the order emitted, once each; `connection` is `player`'s connection, `undefined` for a bot | room stops |
| `onTick({ room, dt })` | each tick, after the stepper; needs `tickRate` | room stops |
| `onLeave(conn, { room, left })` | when a connection closes, a dropped network included, and for every connection before any hibernation; never after a crash. `left` is true only after `client.close()` | logged |
| `onPlayerLeave(player, { room })` | once when a player's presence ends | logged |
| `onHibernate({ room })` | before the room saves and leaves its room host | room stops |
| `fetch(request, { room })` | an HTTP request to the server API's `/projects/{p}/rooms/{id}/fetch/*`, waking the room; returns a `Response` | 500 response, logged; a `CallRejected` gives a 422, not logged |
| `calls[name](args, { room, connection, viewTick })` | a client's `room.calls[name](args)`; the return or resolved value is the reply | the client's call rejects with the message; logged as an error unless it's a `CallRejected` |

Every hook, call handler, write handler and bot hook, and `interest`,
`voice` and `seesPresence` functions, take what they're about first and a
context last: `{ room, env, signal }` plus the hook's own fields.
Destructure what you use. `env` is the project's secrets (`process.env`
has them too); `signal` aborts once the room has hibernated or stopped,
for outbound `fetch()`. Interest: `keysOf(entity, { room })`,
`subscriptionsOf(conn, { room })`, `sees(conn, entity, { room })`,
`priority(conn, entity, { room })`; `grid({ around: (conn, { room }) => ...,
position: (entity, { room }) => ... })`. [Bots](#bots): `start(bot, { room })`,
`tick(bot, { room, dt })`. Room code runs on Node 24 with web APIs
(`fetch`, `Request`, `Response`, `URL`, `crypto.subtle`, ...); rely on
`node:` modules only from assert, buffer, crypto, events, path,
querystring, string_decoder, timers, url, util and zlib.

Tick order, in a room with ticks: `room.tick` increments, owner writes
apply, the stepper runs with this tick's inputs, `onTick()`, then the
state update goes out, then input acks. Writes made between ticks go
out with the next tick, or
sooner when a connection joins: a join's full state goes out as soon as
`onJoin()` has run (or its promise settled), not at the next tick, and the
same update sends every other connection the changes since the last
tick.
`onCreate()`, `onWake()` and `onHibernate()` may be async and are awaited;
other hooks aren't.

- `room`: `id`, `project`, `joinCode` (or null), `tick`, `tickRate`, `now()` (wall-clock
  ms, follows the test clock), `setAlarm(at, { name })`, `entities`, `state`,
  `private(conn)`, `private(player)` (undefined if none;
  `{ create: true }` creates it), `privatePlayers()`, `connections`, `data`,
  `send(conn, msg, { unreliable })`,
  `broadcast(msg, { unreliable, except, seeing })`, `sees(conn, entity)`, `kick(conn)` (4006),
  `hibernate()` (clients close with 4011; `{ keepConnections: true }`
  sleeps instead), `rewind(history, tick)`,
  `handoff({ players, to: { type, quickJoin?, meta?, room? }, stay? })`
  (moves people to a new private room, a quick joined public one, or the
  room `to.room` names, created if it doesn't exist; a person given as
  `{ player, data }` takes up to 4 KB of JSON along).
- A helper that takes the room types it `RoomOf<typeof schema>`, or
  `RoomOf<typeof schema, D>` for `room.data` of type `D`, from
  `@irtio/room`. `Room<S, P, D>` takes the state kinds, not the schema,
  so `Room<typeof schema>` is a type error.
- `conn`: `id`, `player` (the token's `sub`, or `guest:...`), `meta` (the
  token's `meta` claim, or null), `data` (yours, not saved), `viewTick`
  (when, in ticks with a fraction, the player saw what it aimed at in
  this tick's input), `reckonTick` (when its client drew reckoned
  entities for that input), `input` (that input, in `onTick()`),
  `handoff` (`{ from, data }` on the connection a handoff brought, in
  `onJoin()`; null on a reconnect, so keep what you need).
- `room.entities`: `create(kind, values?, { id?, owner? })`, `delete(e)`,
  `get(id)`, `get(kind, key)`, `all(kind)`, `count`,
  `setOwner(e, player | undefined)`, `ownerOf(e)`,
  `ownedBy(player, kind)`. IDs start at 2; `{ id }` sets one you
  compute, such as from chunk coordinates. A kind declared with
  `{ key: field }` names its entities by that string field, unique and
  fixed once created, and `get(kind, key)` finds one. `get` is a map
  lookup; `all` visits every entity of the kind.
- Messages are JSON, or binary for a `Uint8Array`, at most 64 KB. Clients
  may send 240 a second. `unreliable` uses datagrams where available.
- Writes: setting a field records it and the delta goes out at the end of
  the tick, or in a room without ticks as soon as the code yields. Setting a `json` field to a deep-equal value records nothing,
  and mutating one in place records nothing: assign a new value.
- `room.data` (from `data: () => ({...})`) is per-room derived data, not
  saved; rebuild it in `onCreate()` and `onWake()`.

## Where data lives

| Data in | Leave and rejoin | Network drop | Crash | Hibernate and wake |
|---|---|---|---|---|
| An entity `onLeave()` deletes | lost | lost | kept, `onJoin()` runs again | lost |
| An entity the room keeps | kept | kept | kept | kept |
| `room.state` | kept | kept | kept | kept |
| `room.private(conn)` | kept 24 hours by default | kept | kept | kept 24 hours by default |
| `conn.data`, `room.data`, module variables | lost | lost | lost | lost |
| `room.playerData(player)`, collections, leaderboards | kept | kept | kept | kept, across every room of the project |

Room state (entities with owners, `room.state`, private state, the tick,
the stepper's `save`) streams out of the room host with every state update, so
a crash loses at most what the room hadn't sent yet; it's written to object storage every
30 seconds and on hibernate. See [Room state](/docs/room/guides/room-state).

## Client

```ts
// client.ts
import { connect, IrtError, reloadForNewBuild } from "@irtio/client";
import { Aim, type Input, Runner, schema, stepper } from "./shared.js";

// Deployed; irt init's web/project.js also picks irt dev's locally.
const PROJECT = "https://rooms.irt.io/my-game/";

const keys = new Set<string>();
// A tap released between two samples is never held at one, so presses wait for the next sample.
const pressed = new Set<string>();
addEventListener("keydown", (e) => {
  keys.add(e.key);
  pressed.add(e.key);
});
addEventListener("keyup", (e) => keys.delete(e.key));
const held = (key: string) => keys.has(key) || pressed.has(key);

async function start() {
  const room = await connect(`${PROJECT}arena`, { schema });

  room.addEventListener("message", (e) => console.log("message", e.data));
  room.addEventListener("reconnecting", (e) => console.log("reconnecting", e.code));
  room.addEventListener("open", () => console.log("back"));
  room.addEventListener("close", (e) => {
    if (e.error?.name === "VersionError") reloadForNewBuild();
    else console.log(e.error?.message);
  });

  const me = room.predict(stepper, {
    find: (r) => r.entities.get(Runner, r.player),
    sample: (): Input => {
      const input: Input = {
        dx: (held("ArrowRight") ? 1 : 0) - (held("ArrowLeft") ? 1 : 0),
        dy: (held("ArrowDown") ? 1 : 0) - (held("ArrowUp") ? 1 : 0),
      };
      pressed.clear();
      return input;
    },
  });
  const others = room.interpolate(Runner, ["x", "y"]);

  addEventListener("pointermove", (e) => {
    for (const aim of room.entities.mine(Aim)) aim.angle = Math.atan2(e.clientY, e.clientX);
  });
  room.private.volume = 7;

  const { coins } = await room.calls.buy({ price: 0 });
  console.log("coins", coins, "round", room.state.round);

  function frame() {
    const local = me.render(["x", "y"]);
    for (const r of room.entities.all(Runner)) {
      const at = r.player === room.player ? local : others.get(r);
      console.log(r.player, at.x, at.y);
    }
    requestAnimationFrame(frame);
  }
  frame();
}

start().catch((e) => {
  if (e instanceof IrtError && e.name === "VersionError") reloadForNewBuild();
  else throw e;
});
```

- `connect(roomUrl, { token?, schema, type?, guest?, timeout?, signal?, calls? })`
  resolves once the client holds the full state; `room.state` and
  `room.private` are set from then. It rejects with `IrtError`. It then
  reconnects by itself; on every reconnect or room restart all entities
  leave and enter again: don't hold entity objects across a reconnect's
  `open`.
- Room URLs are `https://rooms.irt.io/<slug>/<room ID>`: the **project
  URL**, `PROJECT`, then the room ID. `connect()` takes the whole URL,
  `` `${PROJECT}arena` ``, or `new URL(id, PROJECT)` for an ID from a
  link, which escapes it. Never hard-code a router, region or
  `location.origin`.
- `token`: a string, or a function returning one or its `Promise`,
  called on every connect and reconnect. If it throws, the first
  connect rejects with a `NetworkError`; a reconnect backs off and retries.
- Without `token` the client is a **guest**: `guest:<random>`, kept in
  `sessionStorage` for 30 days and renewed on each connect: one player
  per tab, across its reloads. `guest: "browser"` uses `localStorage`:
  one player per browser, a second tab in the same room closing the
  first's connection with 4012.
- `room.entities`: `get(id)`, `get(kind, key)` while the entity is in
  view, `all(kind)` (an iterator), `mine(kind)`, `ownerOf`, `count`,
  `onEnter()`, `onChange(kind, (e, changed) => ...)`, `onLeave()`,
  `onCorrect()`, `onOwner()`. Client entities are read-only except writable
  fields of entities the player owns.
- `room`: `send(msg, { unreliable })`, `calls.name(args, { timeout, signal, wait })`,
  `close()`, `addEventListener(type, fn, { signal })`, `predict()`,
  `interpolate()`, `url`, `id`, `player`, `connection`, `update`, `tick`,
  `tickRate`, `serverTick()`, `serverTime()`, `rtt`, `readyState`,
  `generation`, all read-only. In a room without ticks `tickRate` is 0,
  and `predict()`, `interpolate()` and `serverTick()` throw; its clock
  is `serverTime()`, the room's `room.now()` as the client estimates it,
  `undefined` until the room first answers a ping, so a client draws a
  turn timer from a `turnEndsAt` the room set with `room.now()`.
  `send()`, calls and `predict()` throw an `InvalidStateError` before
  `connect()` resolves (or `room.ready`). While reconnecting, reliable messages and
  calls wait in one queue of up to 64, sent in order once open; unreliable
  ones are dropped.
- Lobbies: `room.lobby` is the state; `setLobbyReady(ready)`,
  `startCountdown()` and `cancelCountdown()` are its calls.
- `RoomClient` is an `EventTarget`. Events: `waking`, `open` (with
  `e.reconnected`; fires before `connect()` resolves, so a listener added
  after it sees only reconnects), `reconnecting` and `close` (`code`,
  `reason`, `wasClean`, `error`), `message` (`data`, `from`,
  `unreliable`), `update`, `sleep`, `wake`, `peers`, `voice`, `lobby`,
  `handoff` (values in `e.detail`). `room.presence` (`join`, `change`,
  `leave` with `e.entry` and `e.changed`, and `leader`), `Voice`,
  `Replay` and `Prediction` (`mispredict`) are `EventTarget`s too; entity
  callbacks stay per-kind functions.
- `readyState`: `"connecting"`, `"waking"`, `"open"`, `"reconnecting"`,
  `"closed"`.
- `IrtError` has `name` from the web's error names (`AbortError`,
  `TimeoutError`, `NetworkError`, `NotAllowedError`, `NotFoundError`,
  `QuotaExceededError`, `VersionError`, `InvalidStateError`,
  `OperationError`, ...) and `code`, the close code or HTTP status. A
  `signal`'s abort keeps its reason as `cause`, and one from
  `AbortSignal.timeout()` is a `TimeoutError`. `DataError` is named the
  same way from its code.

## Engines and frameworks

There are no adapters; the client works with any engine. Construct
`new RoomClient(url, init)` and add `onEnter()`, `onChange()` and `onLeave()`
listeners, and a `waking` listener, before `await room.ready`, so the
`waking` listener sees the room start. `onEnter()` also runs at once for
each entity of its kind already in view, so one added later misses
nothing, and none runs twice for an entity. Map entity IDs to engine objects, and rebuild them from `onLeave()`
and `onEnter()`: after a room restart, or a reconnect the room can't
resume, every entity leaves and enters again as a new object, and after
one it resumes, the entities that changed do. Make the prediction in
`room.ready.then(...)`, since `predict()` throws before, and draw
nothing until it exists. In the engine's frame loop, draw remote
entities at `interpolator.get(e)` and the local player at
`prediction.render(fields)`. On scene or component teardown: remove the
listeners, then `prediction.stop()`, `voice.disconnect()` and
`room.close()`. In React, connect in an effect, never in `useMemo` or
render, and draw the world from a frame loop, not React state. See
[Engines and frameworks](/docs/client/guides/engines), which links a
guide each for Phaser, PixiJS, Three.js, Babylon.js and React.

## Ownership

Every entity has an owner: the room, or a player ID. The owner writes the
kind's writable fields on the client, `entity.field = value`, sent
before each call and message, which see them (an unreliable message can
overtake them), and otherwise at most once per tick, or in a room
without ticks at once and then at most once per 16 ms;
the room checks each in its kind's handler in `writes` and wins. When the
room's value differs from the owner's, the owner gets a **correction**
(`onCorrect()`). Clients can't create or delete entities or change owners.
An engine that runs the player's own movement physics can write the
position to an owned entity that the room bounds with `writes` and the
context's `elapsed`, rather than porting it into a stepper; see
[When the engine moves the player](/docs/client/guides/engines#when-the-engine-moves-the-player).
A player always sees what it owns, and owns its private state. Use it for
cursors, aim, drag-and-drop and settings, not for anything the stepper
moves. See [Ownership](/docs/room/guides/ownership).

## Presence

Every room has presence: one entry per player in the room, `{ player,
name, status, connected }`, synced to every connection whatever interest
says. The runtime adds it before `onJoin()` and removes it 10 seconds after
the player's last connection drops (`connected` is false meanwhile), so
a reconnect doesn't read as leave and join, or at once after the
client's `room.close()`. Don't declare a player-list
kind or write join and leave code for one.

```ts nocheck
// client
for (const p of room.presence) list.add(p.player, p.name);
room.presence.addEventListener("join", (e) => list.add(e.entry.player, e.entry.name));
room.presence.addEventListener("change", (e) => list.update(e.entry.player, e.entry));
room.presence.addEventListener("leave", (e) => list.remove(e.entry.player));
room.presence.setStatus({ typing: true });   // JSON, 1 KB at most; an owner write

// room
room.presence.set(conn.player, { name: "Alice" });   // or the token meta's `name`
room.presence.get(player)?.status;
```

The status is the player's claim and skips `writes`; the room corrects
it with `presence.set`. Presence isn't room state: it's empty after a
wake until players reconnect, so keep lasting per-player data in private
state. See [Presence](/docs/room/guides/presence).

## Prediction

A **stepper** is a step function shared by room and client:
`step(world, inputs, dt, tick)`, where `inputs` maps player IDs to this tick's
input. The room runs it every tick with each player's input; the client
runs it in `room.predict(stepper, { find, sample })` for the local
player, sends each input tagged with its tick, and replays unacknowledged
inputs when the room's state arrives. `sample` runs once per room tick.
Draw `prediction.render(fields)`, use `prediction.entity` for logic,
`settled` to know it agrees with the room. Interpolate everyone else with
`room.interpolate(kind, fields)`. Where players touch or race, list the
input's movement fields (not a jump) in the schema's `held` and draw
other players with `prediction.reckon(kind, fields)`, not `draw()`.

- The stepper must depend only on `world`, `inputs` and `dt`: no
  `Math.random`, `Date.now` or module state.
- `parseInput` validates the client's JSON on the room; throw to drop it.
  It must only validate: the prediction steps with the input as sent, so
  transform input inside `step()`, which both sides run.
- Don't move the predicted entity in `onTick()`; every such move is a
  correction.
- Inputs are JSON, repeated 4 times a message. Declare the input as a
  kind, `defineSchema({ input: entity("input", { mx: "i8", fire: "bool" }) })`,
  to send it as binary, a few bytes a field; see
  [Compact inputs](/docs/client/guides/prediction#compact-inputs).
- A sound or flash played in `step()` plays again on every replay. List
  its payload kind in the schema's `events`, call
  `world.emit(kind, payload, { by: player })` in the step, and play it
  in `prediction.onEvent(kind, { predict, confirm, reject, unpredicted })`,
  whose `predict` runs once; see
  [Predicted events](/docs/client/guides/prediction#predicted-events).
  The room's `events` handler for the kind runs once per event, after
  the step, to score it. A physics
  body's `control` emits with `emit(kind, payload)`.
- Whatever the prediction steps belongs in the stepper; read
  `conn.input` in `onTick()` only for what it doesn't, such as ammo.

See [Client prediction](/docs/client/guides/prediction).

## Physics

`@irtio/physics/rapier2d` and `/rapier3d` are steppers on Rapier; install
`@dimforge/rapier2d-compat@0.21.0` or `-3d-compat@0.21.0` beside it,
exactly that version, and bundle for ES2022 or later. `physics({ gravity,
bodies: [body(Kind, { type, colliders, player, control })] })` gives each
entity of a kind a body posed by its fields: `x`, `y`, (`z`), and
optionally `angle`, an `angle` field (3D: a `quat` field named by
`body()`'s `rotation`, as `rotation: "q"`, or four `f32` fields `qx`..`qw`
without it), and, for dynamic bodies, `vx`, `vy`.
Types are `dynamic`, `fixed`, `kinematic` and `character`; a character's
`control(c, input, dt)` calls `c.move(dx, dy)`, which returns whether it's
grounded. The entities are the truth: writing a pose in room code
teleports the body. Pass the stepper to `defineRoom()` and `room.predict`;
the client predicts its own body against the rest as kinematic proxies.
Drive movement with inputs, not writable fields; pose fields can't be
writable. Use capsule characters spawned above the ground. Colliders
are made once unless the kind gives a `shapeKey`, such as a chunk's edit
count, which makes them again (or `reshape` updates them) when it
changes. `stepper.bodyOf(world, entity)` and `entityOf(world, collider)`
map between entities and bodies. `irt init --template physics` scaffolds
a page with no build step, whose import map gives the module it shares
with the room `@irtio/physics/rapier2d` from irt.io. A 3D level from an editor
bakes to colliders with `npx irt physics bake level.glb`. See
[Physics](/docs/room/guides/physics).

## Lag compensation

To check a shot against where the shooter saw the target, record the
fields a hit check reads and rewind them:
`const poses = defineHistory(Player, ["x", "y"])` (number, bool and
`quat` fields only), `defineRoom({ tickRate: 30, history: [poses], ... })`. Put the shot in the
input, ignore it in the stepper, and check it in `onTick()`:
`conn.input` is this tick's parsed input (undefined without one), and
`room.rewind(poses, conn.viewTick)` is a `ReadonlyMap` of ID to frozen
`{ id, x, y }` as that tick's state update sent them, interpolated
between ticks for a view tick's fraction, without entities that didn't
exist then. A shot in a message or call rewinds to the context's `viewTick` or the
handler context's `viewTick`; a target drawn with `prediction.reckon()`
rewinds to `conn.reckonTick`. Fire from the shooter's present position. Steppers
can't rewind: they also run on the client. The room keeps 1000 ms plus two
ticks, in memory only: it's empty after a wake. With physics, `castRay(ray, maxToi,
targets, shape)` from `@irtio/physics/rapier2d` or `/rapier3d` casts against
rewound poses with Rapier shapes and no world; in 3D a fifth argument,
such as `(t) => t.q`, gives a target's `quat` rotation. See
[Lag compensation](/docs/room/guides/lag-compensation).

## Bots

A **bot** is a player the room drives: it has a `bot:` player ID, takes
a seat, is in presence and owns entities, but has no connection.
Declare behaviours by name in `bots` and let `room.bots.fill()` keep
the seats full:

```ts
// snake-bots.ts
import { defineRoom, defineSchema, entity } from "@irtio/room";

const Snake = entity("snake", { player: "string", x: "f32", y: "f32" }, { key: "player" });

export default defineRoom({
  tickRate: 20,
  schema: defineSchema({ entities: [Snake] }),
  bots: {
    roam: {
      start(bot, { room }) {
        room.presence.set(bot.player, { name: `Bot ${bot.player.slice(4)}` });
        if (!room.entities.get(Snake, bot.player)) room.entities.create(Snake, { player: bot.player, x: 50, y: 50 });
      },
      tick(bot, { room }) {
        const snake = room.entities.get(Snake, bot.player);
        if (snake) snake.x = (snake.x + 1) % 100;
      },
    },
  },
  onCreate({ room }) {
    // People and bots together: a person who joins takes a bot's seat
    room.bots.fill(6, "roam");
  },
  onPlayerLeave(player, { room }) {
    const snake = room.entities.get(Snake, player);
    if (snake) room.entities.delete(snake);
  },
});
```

- Bots, their `bot.data` (4 KB of JSON) and the fill level are room
  state, kept across a wake or a crash, so call `fill()` once, in
  `onCreate()`; `start()` runs again after `onWake()`. Don't count or
  track bots in `room.data`, which a wake loses.
- After a wake or a crash, `fill()` adds nothing for `PRESENCE_GRACE`
  (10 seconds), so the people who were there get their seats back.
- A person who joins a full room takes the last-added bot's seat, and
  `onPlayerLeave()` runs for the bot. A person who leaves is replaced
  once their presence ends.
- With a stepper, `tick()` sets `bot.input` instead. Also:
  `room.bots.add(behaviour, { name?, data? })`, `room.bots.remove(bot)`,
  `isBot(player)`; at most 64 bots a room.

See [Bots](/docs/room/guides/bots).

## Calls

Declare calls once in the schema with `defineCalls()` and `call(fields)`,
as in [Schema](#schema): the room's `calls` handlers and the client's
`room.calls.name(args)` are typed from it, and the room checks the
untrusted args against the fields before the handler, with the rules a
write of each field type gets; args that fail reject the call, unlogged.
`call()` takes no args, `.returns<T>()` types the reply, and fields can't
be `bytes`. For bytes args or a type fields can't describe, declare the
signatures as a type, `defineCalls<{ buy(args: Uint8Array): number }>(parse)`,
with a `parse` per call that checks its args; without `parse`, args are
unchecked JSON. See [Calls](/docs/room/guides/calls).

A handler that returns a value needs the reply typed, or `tsc` and
`irt deploy` fail with a TS2322 ending in "not assignable to type
'void'". In the scaffold's JavaScript `web/schema.js`, cast the call to
`CallDeclaration<Args, Reply>` in JSDoc (`undefined` as `Args` for no
args):

```js
// web/race-schema.js
// @ts-check
import { call, defineCalls, defineSchema } from "@irtio/client";

export const schema = defineSchema({
  calls: defineCalls({
    top: /** @type {import("@irtio/client").CallDeclaration<undefined, { name: string; ms: number }[]>} */ (
      call().returns()
    ),
    finish: /** @type {import("@irtio/client").CallDeclaration<{ ms: number }, { rank: number }>} */ (
      call({ ms: "u32" }).returns()
    ),
  }),
});
```

Casting to `any` or dropping the type leaves the client's reply untyped.

`room.calls.name(args, { timeout?, signal?, wait? })` runs the room's
`calls.name(args, { room, connection })` handler and resolves to its
return value. Handlers kept in their own files are typed with
`implement(schema, { name(args, { room, connection }) {...} })` and
spread into `defineRoom()`'s `calls`. When the handler changed room state, the reply waits
until the change is saved outside the room host, right after the handler in a
room without ticks or at the next tick in one with them, so a reply
means the change survives a room host crash; in `@irtio/testing`, pass
the call to `t.settle()`. It rejects with an `IrtError` named `OperationError`, code 422, when
the room answered with an error: the handler threw (`call buy failed in
the room: not enough coins`), the args are invalid, or there's no such
handler. It rejects with a `TimeoutError` after 10 seconds, an
`AbortError` when its `signal` aborts, and a `NetworkError` when the
connection drops or the room restarts after it was sent. A call made
while reconnecting waits in `send()`'s queue, its `timeout` running;
`{ wait: false }` on the call, or `connect(url, { calls: { wait: false } })`,
rejects it at once with a `NetworkError`. Throw `new CallRejected(message)` for an expected rejection, such
as a game rule: the client gets the message and the room doesn't log it,
where any other error is logged with its stack. A failed call may or may
not have run and is never retried: make
state-changing calls safe to repeat. State a handler changed before it
threw stays changed: check, then write. Use calls for request and reply,
messages for fire-and-forget, state sync for anything continuous.

## Interest

Without `interest`, every connection sees every entity. With it, a
connection sees entities that share a key with it:

```ts nocheck
interest: grid({ cellSize: 50, range: 120, dims: "xy", around: (conn) => conn.data.runner })
```

`grid` places entities by their `x`/`y`/`z` (or `position`); entities
with no position are seen by everyone. `range` is a distance in world
units, `radius` a number of cells. `combine(gridA, gridB, custom)` joins
parts; `limit: { max, priority }` caps a view. `e.kind === Hero` doesn't
narrow `e`'s type in one `keysOf`; give one function per kind instead,
`keysOf: { hero: (hero) => [hero.team], monster: (m) => [m.zone] }`, each
getting its kind's entity typed (`audiences.keysOf` takes the same). A
kind left out has no keys, so only its owner sees it (or, for
`audiences`, gets its restricted fields), and `defineRoom()` throws for a
name that isn't an entity kind. Caps: 4096 keys and
16,384 entities per connection. See [State sync and interest](/docs/room/guides/state-sync).
For a sound or effect at an entity, `room.broadcast(msg, { seeing: entity })`
sends only to the connections whose last state update showed it, and
`room.sees(conn, entity)` asks for one; an entity created since that
update is seen by no one, and one deleted since is still seen.

## Testing

`@irtio/testing` runs the room in process with real clients and a clock
the test controls:

```ts
// room.test.ts
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import room from "./room.js";
import { Aim, Runner, stepper } from "./shared.js";

test("players see each other, keep coins and get corrected aim", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });
  alice.expectMessage({ type: "hello" });

  await expect(alice.client.calls.buy({ price: 5 })).rejects.toThrow("not enough coins");
  t.live.private([...t.live.connections.values()].find((c) => c.player === "alice")!).coins = 9;
  // A call that changed room state replies once a tick has saved it; settle ticks until it does.
  expect(await t.settle(alice.client.calls.buy({ price: 5 }))).toEqual({ coins: 4 });

  const [aim] = alice.mine(Aim);
  aim!.angle = 7;
  await t.host.tick(2);
  alice.expectCorrected(aim!.id, "angle");
  expect(bob.view(Aim).find((a) => a.id === aim!.id)!.angle).toBeCloseTo(7 - 2 * Math.PI, 5);
  expect(bob.view(Runner).map((r) => r.player).sort()).toEqual(["alice", "bob"]);
});

test("a crash keeps one runner per player; hibernation keeps private state", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  await t.host.crash();
  await alice.reconnected();
  expect(alice.view(Runner)).toHaveLength(1);

  alice.private.volume = 3;
  await t.host.tick(2);
  await t.hibernate();
  expect(alice.closedWith).toBe(4011);
  const back = await t.connect({ player: "alice" });
  expect(back.private.volume).toBe(3);
  expect(back.view(Runner)).toHaveLength(1);
});

test("the stepper moves a predicted runner and the room agrees", async () => {
  const t = testRoom(room);
  const alice = await t.connect({ player: "alice" });
  const me = alice.predict(stepper, {
    find: (r) => r.entities.get(Runner, r.player),
    sample: () => ({ dx: 1, dy: 0 }),
  });
  await t.host.tick(40);
  expect(me.mispredictions).toBe(0);
  expect(t.live.entities.get(Runner, "alice")!.x).toBeGreaterThan(10);
});
```

- `testRoom(def, { config?, settings? })`, `config` being `irt.config.ts`'s
  export, is one room; `createTestHost(def)` holds
  several. `t.connect({ player?, meta? })`, `t.live` (the running room),
  `t.stored()` (saved room state), `t.wake()`, `t.hibernate()`,
  `t.fetch("/path", init)` (`fetch()`, resolves to a `Response`), `t.settle()`, `t.host.tick(n)` (it
  throws in a room without a `tickRate`), `t.host.advance(ms)`,
  `t.host.crash()`, `t.host.createRoom/joinByCode/listPublic`.
- A test client: `client` (the real `RoomClient`), `view(kind)`,
  `private`, `mine(kind)`, `messages`, `events`, `closedWith`,
  `send()`, `predict()`, `drop()`, `reconnected()`, `close()`, `reconnects`, `expectSees()`,
  `expectNotSees()`, `expectMessage()`, `expectCorrected()`, `lastUpdate`.
- `tick()` and `advance()` throw `RoomStoppedError` if a room's code threw
  where that stops it.
- To test hidden information, such as another player's cards, assert
  on what the other test client holds (`view(kind)`, `private`,
  `messages`), not on WebSocket frames: state updates of 1 KB or more
  are compressed, so a search of frames misses them. See
  [Hidden information](/docs/guides/testing#hidden-information).
- `t.connect()` rejects with `IrtError` and the close code when the room
  refuses it. `reconnected()` resolves at once if the client already
  reconnected since its last drop or crash.
- Assert after `await t.settle()`, which moves the clock a tick at a
  time, or 50 ms at a time in a room without ticks, until every call in
  flight has replied and owner writes are applied; `t.settle(call)`
  resolves to the call's reply. Room code's own timers and `Date.now()`
  don't follow the test clock: keep real-time deadlines as `room.now()`
  times and act on them with `room.setAlarm()`; count ticks only inside a
  live match. Ticks
  run for 30 seconds after the last player leaves, then stop while hibernated;
  see [Timers across hibernation](/docs/room/guides/hibernation#timers-across-hibernation).

See [Testing rooms](/docs/guides/testing).

## Simulating players

`npx irt simulate --players 20` runs the room locally with 20 bots on
real client connections and checks invariants every tick: visibility
leaks of entities and restricted fields, mispredictions, owned writes lost without a correction, errors
the room logs, room state limits, what reconnects restore and whether
clients end holding what the room sent them. Add `--drops 4` to
exercise reconnects, `--rtt 120 --jitter 20 --loss 0.02` for a slow
network, `--cheaters 2` to have bots write values the room's write
handlers should refuse and `--max-tick-bytes 2000` to fail on a tick
that sends a connection more. It exits 1 on a failure and writes
`.irt/simulate/trace.jsonl`, ending with the verdict and the first
failure's tick, players and values.
A room without ticks is checked every 50 ms.

For scenarios, write `irt.sim.ts`:

```ts nocheck
import { chat, defineSimulation, walk } from "@irtio/testing/simulate";
import room from "./src/room.js";

export default defineSimulation(room, {
  players: 16,
  drops: 2,
  behaviour: [walk(), chat()],
  async run(sim) {
    await sim.wait(100);
    await sim.crash();
  },
  invariants: {
    "score never negative": ({ room }) => room.state.score >= 0 || `score is ${room.state.score}`,
  },
});
```

Bots have `send()`, typed `calls`, `write()` (checked owned writes),
`predict()`, `wait(ticks)`, `until(test)`, `drop()` and `leave()`. A run
is deterministic for `--seed`. See
[Simulating players](/docs/tools/simulate).

## Playtests

To play the game with the person you're working with, as a second
player, use a playtest: `@irtio/playtest` opens the game's own page in a
Chromium you drive, through its MCP server. Setup is
`npm install -D @irtio/playtest playwright`,
`npx playwright install chromium` and
`claude mcp add irt-playtest -- npx -y @irtio/playtest mcp`. With
`npx irt dev` running, `play_join` the page the person is on, wait in
`play_listen` for what they say, answer with `play_say`, and act with
`play_do` (one command at a time) and `play_reflex` (standing orders
that run every frame). The game's commands and reflexes go in a
playtest module, `definePlaytest()` from `@irtio/playtest`, named by
`playtest.module` in `irt.config.ts` and kept outside the site's files.
See [Playtests](/docs/tools/playtest).

## Deploying

```ts
// irt.config.ts
import { defineConfig } from "@irtio/cli/config";

export default defineConfig({
  project: "my-game",
  rooms: { default: "src/room.ts" },
  site: { dir: "web" },
  settings: {
    rooms: { retention: "30d" },
  },
});
```

- `rooms` names every room type; there's no single `room` field.
  `site.build` is optional, for a site that needs a bundler. An app
  with client-side routes needs `site.spa: true`, or deep links get 404.
  For a Vite or SvelteKit app, see [Vite and SvelteKit](/docs/hosting/vite).
- `npx irt deploy` bundles the room, runs `site.build` if any, uploads the build
  and makes it live: the site and room code go live together, and prints
  the site's address and the project URL. `limits` and `webhookUrl`
  can't be set from code.
- **The page can be hosted anywhere**, itch.io, GitHub Pages or your own
  domain; deploy its files whenever you deploy a build, so
  `reloadForNewBuild` loads matching ones. See [Hosting your page](/docs/hosting/pages).
- **Schema hash.** Clients must match the hash of their room's build
  exactly, or they close with 4004. A room still on an older build
  refuses the new site's clients until it moves; see the next point. Sites deploy with their builds, so a web client
  handles 4004 by reloading. Bots and other clients must be rebuilt.
- **Rooms move** to a new build at once: each running room hibernates
  and wakes on it, and its clients reconnect with 4008 (and reload, if
  the schema changed). A project created before 17 December 2026, or one
  with `settings: { rooms: { buildUpdate: "hibernate" } }`, instead keeps
  rooms on their build until they next hibernate, within a minute of their
  last player leaving; one players never leave stays on its build. Until
  then a page from the new site gets 4004 from it if the schema changed,
  and a call the new build adds fails with `the room has no call`, since
  calls aren't in the schema hash. `npx irt deploy` prints how many rooms
  are on another build and `npx irt settings` shows `rooms.buildUpdate`;
  `npx irt restart` moves rooms now. `irt dev` restarts rooms on each
  rebuild, so it doesn't show this.
- **Rooms are created on first connect only with `players.createRooms`
  on**, the default, deployed and under `irt dev` alike. With it off, a connection to
  a room that doesn't exist closes with 4002; use `irt rooms create <id>`
  or `POST /projects/{p}/rooms`.
- **Migrations.** A change old room state doesn't fit (renaming or
  removing a field or kind, changing a type) needs `version: n + 1` and
  `migrations: { [n + 1]: (data) => data' }` on plain `RoomState`. Adding
  fields or kinds doesn't. `irt migrate create <name>` prints that step
  for the changes since the live build, or with `--against <room ID>`
  since a room's room state under `irt dev`. Rolling back past a version bump
  stops migrated rooms. See [Builds and deploys](/docs/hosting/builds).
- CI: `npm test`, then `npx irt deploy` with `IRT_TOKEN` set to a
  project API key.
- Other commands: `irt logs [--follow]`, `irt rooms list|create|delete`,
  `irt rooms fetch <id> <path> [--method M] [--data body]` (a request to
  the room's `fetch()`), `irt rooms send` (lobbies and parties only),
  `irt secrets list|set|unset`, `irt build` (warns on `node:`
  imports a room host may not offer). While `irt dev` runs in the
  project, `irt rooms` works on its rooms, apart from `create` and
  `delete`, which refuse there; `--remote` picks the deployed project's.
- **Dev tools.** While `irt dev` runs, `http://127.0.0.1:7350/v1/dev/`
  shows each room's connections, `room.state`, private state, entities
  with owners, the last 200 messages and calls, a tick profile and its
  alarms; `GET /v1/dev/rooms/{project}/{id}` returns it as JSON. The HTTP
  API's room routes answer there with no key. From `@irtio/client/dev`,
  or `https://irt.io/client/5/dev.js` on a page without a build step,
  `simulateNetwork({ rttMs, jitterMs, loss })` adds latency and loss
  against local rooms, and `devPanel()` adds a panel (Ctrl+`) of controls
  and live values for tuning, which also saves and restores room state
  and adds bots; in a playtest, `play_dev` drives it. See [Dev tools](/docs/tools/dev-tools).

## Plans and limits

Check which limits the account is on before telling anyone how many
players a game takes. Every account can deploy: `irt deploy`, sites and
`irt dev` work on every plan and on free usage.

- **Free usage.** An account on Hobby with no credit, as every new
  account is, runs on free usage: 1 room awake at a time across
  its projects, 4 connections in a room, rooms of `standard` size, 2
  room-hours a day (reset at 00:00 UTC) and 2 projects. A connection
  past a limit closes with 4016, whose reason names it. When the day's
  room-hours run out, players are disconnected and rooms don't wake
  until 00:00 UTC. Free usage has no hosted builds, IRT building pushes
  from a linked GitHub repository.
- **Credit lifts free usage's limits at once**, and credit from a gift
  link or an invite counts like credit you buy. On Hobby with credit, a
  `standard` room takes 64 connections (its `maxPlayers` can set
  fewer), a project runs up to 32 rooms awake (at most 5 across the
  account in the 30 days after its first credit), and usage past the 2
  free room-hours a day is paid from credit, so nobody is disconnected
  for it. Indie and Pro add projects, data and monthly included usage,
  not players per room.
- **Telling them apart.** `irt whoami` prints the balance, such as
  `credits $10.00`. On Hobby, `credits $0.00` is free usage, and the
  dashboard's Billing page says "You're on free usage". `irt usage`
  prints room-hours and cost by day.

See [Plans](/docs/hosting/plans) and [Limits](/docs/hosting/limits).

## Games without a backend

Guests, `createRoom(PROJECT, { public?, joinCode?, meta? })` →
`{ id, url, joinCode }`, `joinByCode(PROJECT, code)` → room URL,
`listPublic(PROJECT)` → active public rooms, each with its `url`, and
`quickJoin(PROJECT, { meta? })` → `{ id, url, joinCode }`, gated by
`players.guests`, `players.createRooms`, `players.listPublic` and
`players.quickJoin`. Each also takes `token?` and `signal?`; pass the
returned `url` to `connect()`. They
reject with `IrtError` whose code is the HTTP status (403 setting off,
404 unknown code, 409 ID taken, 429 limited). See
[Games without a backend](/docs/guides/no-backend). `connect()` doesn't
carry a join code, so a private game for two seats the first two
players by player ID in `room.state` and refuses anyone else by
throwing `CallRejected` from `onJoin()` (4006 with its message as the
reason, read as `IrtError.reason`), including
every connection to a room whose `room.joinCode` is `null`, which
connecting to an unknown room ID creates; see
[Seating two players by join code](/docs/guides/no-backend#seating-two-players-by-join-code).
For spectators, seat the first players in `room.state` the same way but
let everyone after them connect and watch, rejecting their moves in
calls; a guest watches from a link with the room's ID. `maxPlayers` and
the counts `quickJoin()` and `listPublic()` go by are connections,
spectators included, so call `room.setPublic(false)` once the seats are
taken; see [Spectators](/docs/room/guides/spectators).
A guest's `createRoom()` leaves `room.creator` `null`. Keep each
player's games in a `clientRead: "own"` collection the rooms write, not
`localStorage`; see
[Each player's games](/docs/room/guides/player-data#each-players-games).
Don't write the room screens
yourself: the [UI kit](/docs/client/ui-kit), `@irtio/client/ui`, has framework-free custom
elements sharing one theme (`--irt-bg`, `--irt-fg`, `--irt-accent` and
the rest on `:root`). `<irt-room-panel>` creates, joins by
code and quick joins, fires `room-join` with `{ room, url, joinCode }` for the
project to connect to `url` and set `panel.client`, and shows an `<irt-invite>`
(join code, share link with `?code=`, joined by itself when opened, QR
code), the status and the players; the name the player types goes in
their presence status as `name`.
`<irt-room-browser type>` lists public rooms with
players out of `maxPlayers`; `<irt-lobby>` is a lobby with an invite;
`<irt-voice-settings>` and `<irt-voice-chat>` take a `voice`;
`<irt-network>` and `<irt-join-loader>` take a `client`; any renders as
a modal with the `dialog` attribute. Elements that find rooms need a
`project` attribute holding the project URL. Games with accounts sign
[player tokens](/docs/http/player-tokens) (HS256 JWT with the signing key's ID as `kid`:
`sub`, `aud` the project's slug, `iat`, `exp` at most 24 hours later,
optional `room` and `meta`) on their backend.

## Player data and leaderboards

Data that outlives rooms, per project: **player data** (keys per
player, JSON or bytes up to 64 KB, 256 keys and 1 MB a player, each with
a `version`), **collections** of entries (`id`, value, flat `meta`
filtered on, `score` sorted on, `owner`) and **leaderboards** (one score
per player per period). Declare collections in `irt.config.ts`:

```ts nocheck
settings: {
  data: {
    player: { clientWrite: ["settings"] },                        // keys clients may write; default none
    collections: {
      levels: { clientRead: true, clientWrite: "own", maxOwn: 50 },
      highscores: { clientRead: true, leaderboard: { order: "desc", keep: "best", periods: ["all", "week"] } },
    },
  },
},
```

- Room code: `room.playerData(p)`: `get(key)` → `{ value, version }` or
  undefined, `set(key, v, { version? })`, `increment(key, by)` → number,
  `delete`, `list`, `refresh`. `room.collection(name)`: `get(id)`,
  `put({ id?, value, meta?, score?, owner?, version? })` → `{ id,
  version }` (replaces the whole entry), `list({ where, owner, order:
  "-score", limit, after })` → `{ entries, next }` without values,
  `delete`. `room.leaderboard(name)`: `submit(player, score, { meta })`,
  `top({ period: "week", limit })`, `around(player, { count })`,
  `delete(player)`.
- `version: 0` means must not exist; a mismatch is `E_VERSION`. Calls
  reject with `DataError` (`code` `E_INVALID`, `E_FORBIDDEN`,
  `E_UNKNOWN`, `E_VERSION`, `E_TYPE`, `E_QUOTA`, `E_LIMIT`, `E_SPENDING`,
  `E_UNAVAILABLE`).
- The room caches: a `get()` within 5 seconds of its last read or write of that
  key or entry needs no call; its own writes show at once, others'
  within 5 seconds; `refresh()` drops it. `list`, `top`, `around` are calls
  every time. Load a player's data in `onJoin()`, keep it in `conn.data` or
  private state and write it back on change; never `list` or `top` per
  tick.
- After `E_UNAVAILABLE` a write may or may not have happened (5-second
  deadline, nothing queued): retry it with `version`. `increment` can't
  be retried safely.
- Clients: `dataClient(PROJECT, { token? })`, or
  `room.playerData` on a `RoomClient`, has the same calls for its own
  player over HTTP, no room needed; a guest is one player in rooms and
  data calls. Clients read their own data and write `clientWrite` keys;
  `clientRead: true` lets them read a collection, `clientRead: "own"`
  only the entries they own (a player's games, say; room code passes
  `owner` on every `put`); `clientWrite: "own"` lets
  them write their own entries, with `owner` forced to them.
- Authorship is `owner`, never `meta`. A score a client submits can be
  faked: submit scores from room code.
- Files: `files: { map: {}, thumb: { maxBytes: 65536, public: true } }`
  on a collection; room code puts `Uint8Array`s in `put({ files })` and
  reads `entry.files.map.bytes()`. A `public: true` field (global or
  player collections) gives each file a `publicUrl` anyone can load
  without the room. Never serve files to browsers
  from the room's `fetch()`, which only a backend with the API key
  reaches.
- Tests: `host.playerData(p)`, `host.collection(n)`,
  `host.leaderboard(n)` seed and read an in-memory store; pass
  `settings: { data }` to `createTestHost()`.

See [Player data, collections and leaderboards](/docs/room/guides/player-data).

## Porting from another framework

There's no compatibility layer for Colyseus, Playroom Kit or Socket.IO;
port the room code to `defineRoom()` and the client to `@irtio/client`.
Their handlers become `onMessage()`, their acks and RPCs with replies
become calls, data keyed by session or socket ID is keyed by
`conn.player`, and state that was broadcast by hand becomes entities. Playroom's host-player logic
moves into the room. Their lobbies and matchmaking rooms become lobby
and party room types, which gather players, quick join together and
hand off to a match with no room code; see
[Lobbies and parties](/docs/room/guides/lobbies). A game on a realtime
database (Firebase, Supabase) turns each client write its rules checked
into a call, and data its rules hid into a hidden kind. Matchmaking by
skill and anything else that crosses rooms goes to a backend: rooms
don't message each other. A value sent every frame, such as a Socket.IO
`emit` per animation frame, becomes a writable field or a stepper's
input, which go once per tick: a connection that sends more than 240
messages a second is closed with 4005. See
the guides for [Colyseus](/docs/guides/migrate/colyseus),
[Playroom Kit](/docs/guides/migrate/playroom), [Socket.IO](/docs/guides/migrate/socket-io)
and [a realtime database](/docs/guides/migrate/realtime-database).

## Close codes

| Code | Meaning | Client |
|---|---|---|
| 4000 | Protocol version | fails; update `@irtio/client` |
| 4001 | Token invalid or expired, or guests off | fails; get a new token |
| 4002 | Room not found, and `players.createRooms` off | fails; create it first |
| 4003 | Room full | fails |
| 4004 | Schema hash differs from the room's build | fails; reload the site |
| 4005 | Rate or size limit | reconnects after backoff |
| 4006 | Kicked, or `onJoin()` threw | fails |
| 4007 | Room stopped from an error: at once under `irt dev`, and deployed after 3 stops in a row | fails; read `irt logs` |
| 4008 | Room moved or restarted, or deployed room stopped from an error | reconnects at once |
| 4009 | Spending limit | fails |
| 4010 | Wake timed out | reconnects after backoff |
| 4011 | Room hibernated by `room.hibernate()` | fails; offer a rejoin |
| 4012 | Same player connected again elsewhere | fails |
| 4013 | Player banned from the project | fails |
| 4014 | Room code banned the player with `room.ban`, or their network with `network: true` | fails; `reason` is the ban's |
| 4015 | Room is of another type than the client's `type`, or the build has no such type | fails; `reason` says which, and for a room of another type names the type to pass |
| 4016 | The account is on free usage and at one of its limits | fails; `reason` names the limit, and adding credit lifts it |

Anything else reconnects with backoff. See [Errors and close codes](/docs/client/errors).

## Common mistakes

- **Creating a second entity for a player in `onJoin()`.** After a crash
  the old one exists. Find it first, by its key or `ownedBy()`.
- **Keeping a score or inventory on an entity `onLeave()` deletes.**
  `onLeave()` runs before every hibernation too. Use private state or
  `room.state`.
- **Keeping game state in module variables, `room.data` or `conn.data`.**
  None is saved, and module variables are shared by every room in the
  room host.
- **Keeping server-only state, such as a deck, in a player's private
  state or a made-up player's.** Declare a hidden kind, `{ hidden: true }`:
  it's saved like any room state and never sent to a client.
- **Reading `entities.all(kind)` as an array.** It's an iterator:
  Spread it or use `for...of`. Only `tsc` catches this, and `npm test`
  doesn't type-check, so run `npm run typecheck` too.
- **Trusting client input.** Validate every message, input (`parseInput`)
  and owner write (`writes`), and declare call args with `call(fields)`
  or give the call a `parse`.
- **Writing a non-deterministic stepper, or moving the predicted entity
  outside it.** Both give constant mispredictions.
- **Making stepper-driven fields writable.** The room overwrites them
  every tick.
- **Connecting to a fixed room ID that was never created with
  `players.createRooms` off.** It closes with 4002.
- **Reconnecting by hand on `reconnecting` or `close`, or reloading on
  anything but 4004 (`VersionError`).** The client reconnects by itself.
- **Testing two players in two tabs of one browser with
  `guest: "browser"`.** They're one guest, and get 4012.
- **Doing slow work in `onTick()`.** Rooms in a room host share one event
  loop, and a 5-second block kills the room host.
- **Renaming or removing a field without a migration.** Rooms stop on
  wake.
- **Retrying a failed call that isn't safe to repeat.** A failed call may
  have run.
- **Hard-coding a router, a region or `http://127.0.0.1:7350` in the
  site.** Import `PROJECT` from `web/project.js`.
- **Passing a bare room ID or slug.** `connect("arena")` and
  `createRoom("my-game")` reject with a `TypeError`.
- **Sharing a room URL as an invite link.** It's an error page in a
  browser; share the game's page with `?room=` or `?code=`.
- **Building a player list from entities and `onJoin()`/`onLeave()`.**
  Use `room.presence`.
- **Keeping progress that should outlive the room in private state.** Use
  `room.playerData`.
- **Trusting a leaderboard clients submit to, or `meta` as the author of
  an entry.** Use room-code submits and `owner`.
- **Leaving a live check's score on a public board.** Remove it with
  `irt leaderboards delete <board> <player>`.

## Limits

Tick rate 1 to 120, declared by rooms that simulate; a room without one
has no ticks. Messages 64 KB, 240 a second per
connection. Connections per room 64 standard, 256 large, 512 extra
large, 4 on free usage. Room state 8 MB standard, 16 MB large, 32 MB extra large. Private state kept 24 hours by default. Rooms
hibernate 30 seconds after the last connection. Wake timeout 10 seconds. One
connection per player per room. Room IDs 1 to 64 of `A-Z a-z 0-9 _ -`. Data calls 200 a
second per room, 10 a second per client. See [Limits](/docs/hosting/limits).
