---
title: Quickstart
description: Build, test and deploy a small multiplayer room and its web client from scratch.
section: Guides
order: 3
---

This guide builds a page with no build step and the room code it
connects to: every player is a dot on a shared board, a click moves
your dot, the room counts everyone's moves, and each player sees a count of their own. The room
decides where a dot may go and keeps the counts, so no player can fake
them and they outlast every visit. It uses the four packages a game
needs:

| Package | Used in | What it is |
|---|---|---|
| `@irtio/room` | room code | `defineRoom()`, entities, interest, steppers |
| `@irtio/client` | the web client | `connect()`, the entity store, prediction |
| `@irtio/testing` | tests | rooms in process with test clients and a test clock |
| `@irtio/cli` | your shell | the `irt` command: `init`, `dev`, `login`, `deploy` |

You need Node 24 or later. The CLI is `@irtio/cli` on npm; the name `irt`
there belongs to someone else, so run it with `npx @irtio/cli`.
Everything up to deploying, from creating the project to testing it and
running it locally, works without an irt.io account; you log in only at
the last step, [Deploy](#7-deploy).

## 1. Create the project

```sh
npx @irtio/cli init dots --project dots
cd dots
npm install
```

The only install script the project's dependencies run is
`esbuild`'s, which the CLI bundles room code with and Vitest uses. The
scaffolded `package.json` lists it in `allowScripts`, the field where
npm 11 records the install scripts you allow, so npm doesn't warn that
it's "not yet covered by allowScripts". npm runs it either way; there's
nothing to approve.

`irt init` writes a small starter game that runs as it is: each player
is a square that the arrow keys move, and the room counts everyone's
moves. The rest of this guide replaces its room, schema, test and page
with the dots game, keeping the config, `package.json` and
`tsconfig.json`. These are the files for the project slug `dots`. A
slug is 3 to 40 lowercase letters, digits and single hyphens, starting
with a letter. A few slugs are reserved; see
[Limits](/docs/hosting/limits#accounts-and-projects).

| File | Contents |
|---|---|
| `irt.config.ts` | The project's slug, its room type and its site's directory |
| `package.json` | The four packages, TypeScript, `@types/node` for the `node:` modules room code may import, and Vitest, and scripts for `irt dev`, `vitest run`, `tsc --noEmit` (`typecheck`), `irt build` and `irt deploy` |
| `tsconfig.json` | Strict TypeScript over `src`, `irt.config.ts` and `web/schema.js`, checked as JavaScript; add other site files to `include` to check them |
| `web/schema.js` | The schema the room and the page share |
| `web/project.js` | The project URL the page's room URLs go under |
| `web/index.html` | The page, with its script inline and no build step |
| `src/room.ts` | The room code |
| `src/room.test.ts` | A test with `@irtio/testing` |
| `vitest.config.ts` | Runs the tests under `src` alone, so a repository you clone into the project doesn't run its own |

```ts
// irt.config.ts
import { defineConfig } from "@irtio/cli/config";

export default defineConfig({
  project: "dots",
  rooms: { default: "src/room.ts" },
  site: { dir: "web" },
});
```

The config names only what isn't a default: the slug, the module of the
`default` room type, which a client that names no type joins, and the
directory deployed as the site, as it is. The project's settings keep
their defaults, which let players join as guests and create a room by
connecting to it.

The page finds rooms under the project URL, which `web/project.js`
picks: `irt dev`'s while the page is served from your machine or your
network, and the deployed project's otherwise.

```js
// web/project.js
// The project URL, which the game's room URLs go under: irt dev's while the page is served from
// this machine or the local network, the deployed project's otherwise.
const local = /^(localhost$|127\.|\[::1\]$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname);
// irt dev serves the page and rooms on the same origin, including a custom --port.
// With a separate frontend dev server, set the local URL to irt dev's origin instead.
export const PROJECT = local ? `${location.origin}/dots/` : "https://rooms.irt.io/dots/";
```

Change the slug here and in `irt.config.ts` together.

**Local rooms persist.** [`irt dev`](/docs/tools/cli) keeps room state in
`.irt/data` across restarts. To try a fresh game in step 5, change
`` `${PROJECT}main` `` to `` `${PROJECT}round-2` `` in the page and
reload both tabs. Use the same new ID for both players.
For automated tests, [generate one ID per run](/docs/guides/testing#two-client-smoke-test).


## 2. Declare the schema

The schema lists the room's entity kinds, its shared and private state,
and the calls a client makes. The room and the page import the same
module, so their schema hashes match; a client built against a different
schema is refused with close code 4004. It's plain JavaScript in the
site's directory, so the page imports it as it is, and the room, in
TypeScript, gets its types from it.

```js
// web/schema.js
// @ts-check
import { call, defineCalls, defineSchema, entity } from "@irtio/client";

/** A player's dot, found by its player's ID, the kind's key. */
export const Player = entity("player", { player: "string", x: "f32", y: "f32" }, { key: "player" });

/** Shared state: every connection sees it. */
export const Board = entity("board", { moves: "u32" });

/** Private state: only its own player sees it, and it outlasts a visit. */
export const Mine = entity("mine", { moves: "u32" });

export const schema = defineSchema({
  state: Board,
  private: Mine,
  entities: [Player],
  calls: defineCalls({ move: call({ x: "f32", y: "f32" }) }),
});
```

An entity's fields can't be named `id`, `kind` or `patch`, which every
entity object has already: `entity()` throws on them when the module
loads, and TypeScript flags them before then.

`move` is a typed call: the client calls it as `room.calls.move({ x, y })`,
and the room checks that `x` and `y` are finite numbers before its
handler runs. `@irtio/room` exports the same `defineSchema()`, `entity`
and `call()`, but the page loads only the client.

## 3. Write the room

```ts
// src/room.ts
import { defineRoom } from "@irtio/room";
import { Player, schema } from "../web/schema.js";

const SIZE = 100;
const clamp = (v: number) => Math.min(SIZE, Math.max(0, v));

export default defineRoom({
  schema,
  onJoin(connection, { room }) {
    // After a room host restart, the player's dot from before is still here.
    if (room.entities.get(Player, connection.player)) return;
    room.entities.create(Player, { player: connection.player, x: Math.random() * SIZE, y: Math.random() * SIZE });
  },
  calls: {
    move({ x, y }, { room, connection }) {
      const dot = room.entities.get(Player, connection.player);
      if (!dot) return;
      dot.x = clamp(x);
      dot.y = clamp(y);
      room.state.moves += 1;
      room.private(connection).moves += 1;
    },
  },
  onPlayerLeave(player, { room }) {
    const dot = room.entities.get(Player, player);
    if (dot) room.entities.delete(dot);
  },
});
```

The room module's default export is the result of `defineRoom()`. Each
hook takes what happened first, such as the connection that joined, and
a context last, whose `room` is the room. A call handler takes the call's
args first, as the function the client called would.

The room has no `tickRate`, since it changes only when a player moves:
setting an entity's field records the change, and the room sends every
client what changed as soon as its code has run. A game that simulates,
moving things every frame, declares a `tickRate`; see
[With or without ticks](/docs/room/one-page#with-or-without-ticks).

Each piece of data here lasts as long as it should:

- A player's dot is an entity created in `onJoin()` and deleted in
  `onPlayerLeave()`, so it's on the board while they're in the room.
  `onPlayerLeave()` runs at once after a player's client closes with
  `room.close()`, and 10 seconds after a dropped connection with no new
  one, so a dropped network that reconnects keeps the dot. It also runs
  for every player before the room hibernates. `onLeave()`, which
  runs whenever a connection closes, would lose it on every drop.
- The board's move count is `room.state`, which every player sees.
- Each player's own count is private state, kept by player ID: it comes
  back when they rejoin, for up to 24 hours after they left by default.

Entities, `room.state` and private state are room state: they're saved
when the room hibernates and restored when it wakes, with no code of
yours. If the room host crashes, the room restarts from its room state
without running `onLeave()` or `onPlayerLeave()`, and `onJoin()` runs again
as players reconnect, which is why it looks for an existing dot. See
[Where player data lives](/docs/room/guides/state-sync#where-player-data-lives).

## 4. Test it

```ts
// src/room.test.ts
import { testRoom } from "@irtio/testing";
import { expect, test } from "vitest";
import config from "../irt.config.js";
import { Player } from "../web/schema.js";
import room from "./room.js";

test("a move reaches every player and is counted", async () => {
  const t = testRoom(room, { config });
  const alice = await t.connect({ player: "alice" });
  const bob = await t.connect({ player: "bob" });

  await t.settle(alice.client.calls.move({ x: 10, y: 20 }));

  expect(bob.client.entities.get(Player, "alice")).toMatchObject({ x: 10, y: 20 });
  expect(t.live.state.moves).toBe(1);
  expect(alice.private.moves).toBe(1);
  expect(bob.private.moves).toBe(0);
});

test("the counts survive hibernation, and the dot doesn't", async () => {
  const t = testRoom(room, { config });
  const alice = await t.connect({ player: "alice" });
  await t.settle(alice.client.calls.move({ x: 1, y: 1 }));
  await alice.close();
  await t.hibernate();

  const back = await t.connect({ player: "alice" });
  expect(back.client.state.moves).toBe(1);
  expect(back.private.moves).toBe(1);
  expect(back.view(Player)).toHaveLength(1);
});

test("a crash keeps the player's dot", async () => {
  const t = testRoom(room, { config });
  const alice = await t.connect({ player: "alice" });
  await t.settle(alice.client.calls.move({ x: 5, y: 5 }));
  await t.host.crash();
  await alice.reconnected();
  expect(alice.view(Player)).toMatchObject([{ player: "alice", x: 5, y: 5 }]);
});
```

```sh
npm test
```

`npm test` runs Vitest on the tests under `src`, as the scaffolded
`package.json` and `vitest.config.ts` set it up.
It doesn't type-check, so run `npm run typecheck` too; `irt build` and
`irt deploy` type-check before they build.
The test room doesn't read `irt.config.ts` itself, so each test passes
its config, as the scaffolded test does. Its settings and room types
then apply in the test as they do under `irt dev` and once deployed;
without it, every setting has its default. Time in a test room moves
only when the test moves it. `t.settle()` moves it until nothing is
pending, here the call and the state update that follows it. See
[`@irtio/testing`](/docs/tools/testing).

## 5. Write the page

```html
<!-- web/index.html -->
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Dots</title>
    <script type="importmap">
      { "imports": { "@irtio/client": "https://irt.io/client/5.js" } }
    </script>
  </head>
  <body>
    <p id="status">Connecting</p>
    <canvas width="400" height="400" style="border: 1px solid"></canvas>
    <script type="module">
      import { connect } from "@irtio/client";
      import { PROJECT } from "./project.js";
      import { Player, schema } from "./schema.js";

      const canvas = document.querySelector("canvas");
      const ctx = canvas.getContext("2d");
      const status = document.querySelector("#status");

      const room = await connect(`${PROJECT}main`, { schema });
      status.textContent = `Connected as ${room.player}`;
      room.addEventListener("reconnecting", () => (status.textContent = "Reconnecting"));
      room.addEventListener("open", () => (status.textContent = `Connected as ${room.player}`));
      room.addEventListener("close", (e) => (status.textContent = e.error?.message ?? "Closed"));

      canvas.addEventListener("click", (ev) => {
        const scale = 100 / canvas.width;
        room.calls.move({ x: ev.offsetX * scale, y: ev.offsetY * scale }).catch(() => {});
      });

      function draw() {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        const scale = canvas.width / 100;
        for (const p of room.entities.all(Player)) {
          ctx.fillStyle = p.player === room.player ? "crimson" : "steelblue";
          ctx.beginPath();
          ctx.arc(p.x * scale, p.y * scale, 6, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.fillStyle = "black";
        ctx.fillText(`moves: ${room.state.moves}, yours: ${room.private.moves}`, 8, 16);
        requestAnimationFrame(draw);
      }
      draw();
    </script>
  </body>
</html>
```

The import map gives the page the client from
`https://irt.io/client/5.js`, the same code as `@irtio/client` on npm,
so `web/schema.js` imports `"@irtio/client"` in the page and in the room
alike, and nothing is built. A click calls `move`, which rejects while
the connection is down; the next click tries again. A dot jumps to where
it's moved: smoothing it with
[`room.interpolate()`](/docs/client/room-client/interpolate) needs ticks
to smooth between, so it throws in this room, which has no `tickRate`.

The script is inline, so the page is one file, and nothing typechecks
it. Moved into a module of its own, such as `web/game.js`, and added to
`tsconfig.json`'s `include`, it's checked as `web/schema.js` is, by
`npm run typecheck` and by `irt deploy`. A
package you add to the import map for it then needs its types installed
as a devDependency, such as `npm install -D three @types/three`, or the
check fails on the import. The page still loads the package through the
import map: `node_modules` isn't deployed.

`` `${PROJECT}main` `` is the room URL of the room `main`: under
`irt dev` it's on the local server, such as
`http://127.0.0.1:7350/dots/main`, and on the deployed site
`https://rooms.irt.io/dots/main`, so the same code connects to the local
room or the live one. The same `web/project.js` works for a page hosted
elsewhere; see [Hosting your page](/docs/hosting/pages).

`await connect(...)` resolves once the client holds the room's full
state, so `room.state` and `room.private` are set from then on. The
client is an `EventTarget`: it reconnects by itself after a dropped
connection, firing `reconnecting` and then `open`, and fires `close`
only when the connection ends for good, with the reason in `e.error`. Without
a `token`, the client joins as a guest. With `guest: "tab"`, the
default, the guest token is kept in `sessionStorage`, so each tab is its
own player and a reload keeps the tab's player ID and private state.
With `guest: "browser"` it's kept in `localStorage` instead, so every
tab of a browser, and a browser restart, keep one player; two tabs in
one room are then the same player, and the newer closes the older with
4012.

## 6. Run it locally

```sh
npx @irtio/cli dev
```

`irt dev` runs a local room host and serves the room and the `web/`
directory on `http://127.0.0.1:7350`, with the same headers the hosted
site gets. Open it in two tabs and click: each tab is its own player. It
restarts the room host when the room's files change, and serves a
changed page at the next reload.

Browsers slow a hidden tab's timers to about once a second and stop its
animation frames, so in a game that moves on them only the front tab
plays. To play two players by hand, open the two tabs in two windows
side by side; for more, add bots, as in
[Simulating players](/docs/tools/simulate).

## 7. Deploy

Deploying needs an irt.io account and the project in it:

```sh
npx @irtio/cli login
npx @irtio/cli projects create dots
npx @irtio/cli deploy
```

`irt login` prints a link to `https://app.irt.io/device` with a code
filled in, which expires in 10 minutes, and waits. Open it in a browser
signed in to your irt.io account and approve the code; the CLI then
stores a token in `~/.config/irt/credentials.json`. If you don't have an
account yet, sign up first, or run `irt login` again once you have one.
A coding agent runs `irt login --no-wait` and, once you've approved the
code, `irt login --finish`; see [`irt login`](/docs/tools/cli#irt-login-and-irt-logout).
Then `irt projects create dots` creates
the project in your account. If `dots` is taken, pick another and set
it as `project` in `irt.config.ts` and in both URLs in `web/project.js`. An account on Hobby has at most
2 projects, so to make a third, delete one with `irt projects delete`
or move to a plan that allows more; see [Plans](/docs/hosting/plans).

`irt deploy` bundles the room into a build with the site's files, uploads it and makes it
live, then prints the site's address, `https://dots.irt-serve.com`, and
the project URL its rooms are under, `https://rooms.irt.io/dots/`. The
site can be hosted anywhere else as well; see [Hosting your
page](/docs/hosting/pages). The first client
to connect creates the room, as under `irt dev`, because the project
setting `players.createRooms` is on by default. With it off, connecting
to a room that was never created closes with 4002, and rooms are created
with `irt rooms create <id>` or by your backend; see
[Games without a backend](/docs/guides/no-backend). See
[Builds and deploys](/docs/hosting/builds) for what a deploy does to clients
and rooms.

Every account can deploy. An account on Hobby with no credit, as a new
one is,
runs on [free usage](/docs/hosting/plans#free-usage): 1 room awake at a
time, 4 connections in a room and 2 room-hours a day, and a connection
past a limit closes with 4016. Credit, including a gift link's, lifts
those limits at once: a `standard` room then takes 64 connections, and
usage past 2 room-hours a day is paid from credit. `irt whoami` prints
the account's balance.

## Common mistakes

- **Importing the schema twice under different declarations.** The room
  and client must build the schema from the same module. Two copies
  that differ in a field name, type or order give different hashes, and
  the client fails with 4004.
- **Trusting what a client sends.** A call declared with `call()` fields
  has its types checked, but not its ranges: clamp them, as `src/room.ts`
  does, before writing them to entities. `onMessage()` gets whatever the
  client sent, unchecked.
- **Keeping a player's score on their entity.** The entity is deleted in
  `onPlayerLeave()`, which also runs before the room hibernates. Keep it in
  private state or `room.state`.
- **Creating a second entity for a player in `onJoin()`.** After a room
  host crash the old one is still there; find it first.
- **Reading `room.entities.all(kind)` as an array.** It returns an
  iterator: its `length` is `undefined`, not a count, and nothing throws.
  Spread it, `[...room.entities.all(Player)]`, to count or sort, or loop
  with `for...of` as `web/index.html` does. `npm run typecheck` reports
  the mistake; `npm test` doesn't.
- **Writing a client entity.** Entities on the client are read-only; a
  write throws. Send a message, or use [prediction](/docs/client/guides/prediction)
  for the local player.
- **Calling `send()` before `connect()` resolves.** It throws an
  `InvalidStateError`, as `WebSocket.send()` does while connecting. Await
  `connect()` first.
- **Advancing nothing in a test.** Test time moves only when the test
  moves it, so assert after `await t.settle()`, as step 4 does.
  `t.host.tick()` throws in this room, which has no `tickRate`.
