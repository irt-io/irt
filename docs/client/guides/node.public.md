---
title: Node clients and bots
description: Run @irtio/client from Node scripts, bots and load tests, with the schema the room uses.
section: Client API
order: 4
---

`@irtio/client` runs in Node 24 or later as well as in browsers, so a
script can play a room: an external bot, a smoke test against `irt dev`
or a deployed project, or a load test. To fill a seat with a bot the
room drives itself, with no connection, see [Bots](/docs/room/guides/bots). Node has no
WebTransport, so the client connects over WebSocket; everything else
works as in a browser. On an older Node, which may lack a global
`WebSocket`, `connect()` rejects with an `IrtError` naming the Node version
it needs and the one it found.

## Running TypeScript with the room's schema

A script needs the same schema module as the room, or the router refuses
it with 4004. The schema is TypeScript, so either bundle the script or
run it with a TypeScript loader.

**Bundle with esbuild**, which a scaffolded project already has:

```sh
npx esbuild scripts/bot.ts --bundle --platform=node --format=esm --packages=external --outfile=.irt/bot.mjs
node .irt/bot.mjs
```

`--packages=external` leaves `@irtio/client` and its dependencies in
`node_modules` instead of bundling them, and the schema, imported by a
relative path, is bundled into the script.

**Or run it with a loader** such as [tsx](https://tsx.is):

```sh
npx tsx scripts/bot.ts
```

Node 24's own type stripping (`node scripts/bot.ts`) doesn't work here:
it doesn't rewrite the `.js` extensions in imports such as
`"../src/schema.js"` to the `.ts` files they name.

## Writing a bot

This bot plays the room from [Quickstart](/docs/guides/quickstart), whose
schema is:

```ts
// src/schema.ts
import { defineSchema, entity } from "@irtio/room";

export const Player = entity("player", { owner: "string", x: "f32", y: "f32" });
export const Board = entity("board", { moves: "u32" });
export const Mine = entity("mine", { moves: "u32" });
export const schema = defineSchema({ state: Board, private: Mine, entities: [Player] });
```

```ts
// scripts/bot.ts
import { connect, createRoom, joinByCode } from "@irtio/client";
import { Player, schema } from "../src/schema.js";

// The project URL: irt dev's by default, or the deployed one given on the command line
const project = process.argv[2] ?? "http://127.0.0.1:7350/dots/";

// Create a room with a join code, then resolve the code as a second player would
const { joinCode } = await createRoom(project, { joinCode: true });
const url = await joinByCode(project, joinCode!.toLowerCase());

const room = await connect(url, { schema });
console.log(`joined ${room.id} as ${room.player}`);
room.addEventListener("message", (e) => console.log("message", e.data));
room.addEventListener("close", (e) => {
  console.log("closed", e.code, e.error?.message ?? "");
  process.exit(e.wasClean ? 0 : 1);
});

const timer = setInterval(() => {
  room.send({ type: "move", x: Math.random() * 100, y: Math.random() * 100 });
  const others = [...room.entities.all(Player)].filter((p) => p.owner !== room.player);
  console.log(`tick ${room.tick}: ${others.length} others, ${room.state.moves} moves`);
}, 1000);

setTimeout(() => {
  clearInterval(timer);
  room.close();
}, 10_000);
```

Things to know about the script:

- **The project URL.** A script passes it to the room-wide requests,
  and whole room URLs under it, such as `new URL("main", project)`, to
  `connect()`, as a page does. Under `irt dev` it's
  `http://127.0.0.1:7350/<project>/`, or the `--port` you gave it;
  deployed, it's `https://rooms.irt.io/<project>/`, which `irt deploy`
  prints. For a relative URL, such as `"main"`, `connect()` and the
  room-wide requests reject with a `TypeError`, and
  `new RoomClient()` and `dataClient()` throw it.
- **Guests.** Without a `token`, the client joins as a guest when the
  project allows guests. Node has no web storage by default, so each
  client keeps its guest token in its own memory: every `connect()`,
  `new RoomClient` or `dataClient()` is a new guest with a new player ID,
  even in the same process, and private state doesn't carry over to the
  next client or run. That lets one script play several people. Pass a
  player token from your backend to play as a known player; see
  [Player tokens](/docs/http/player-tokens). To keep a guest's identity
  across runs with no backend, see [Keeping a guest across runs](#keeping-a-guest-across-runs).
- **Join codes** are uppercase, but `joinByCode()` accepts them in any case
  and with spaces around them, so codes typed by people or passed on a
  command line need no cleaning.
- **Exiting.** An open client keeps the process alive, as it reconnects
  on its own. Call `room.close()` to end it, and exit on `close`.

## Keeping a guest across runs

A client that connects with `guest: "browser"` keeps its guest token
in `localStorage` when there is one, and Node has one behind a flag.
Connect with `guest: "browser"` and run the script with Node's web
storage turned on and a file to keep it in, and every run is the same
guest, with the same player ID and private state, for as long as the
guest token lasts (30 days):

```sh
node --experimental-webstorage --localstorage-file=.irt/guest.db .irt/bot.mjs
```

Without `guest: "browser"` the token goes in Node's `sessionStorage`,
which lasts only as long as the process.

That's the simplest way to test "a guest comes back" from a script. Each
file is one guest per project; use another file for a second player. On
Node 24, `--localstorage-file` alone is accepted silently and does
nothing: `localStorage` stays undefined, and each run is a new guest
again. It needs `--experimental-webstorage` with it. Node prints a
warning when the flag is on.

With web storage on, every client in the process shares one guest, so two clients in one process are the same player, and in one
room the second closes the first with 4012. To play several returning guests from one
script, run a process per player, each with its own file.

## Predicting from a script

`room.predict()` works in Node too. Its `sample` runs once per room tick from
the next tick on, and receives the prediction, so a bot can steer by
where it predicts itself:

```ts
// scripts/runner.ts
import { connect } from "@irtio/client";
import { Runner, schema, stepper } from "../src/shared.js";

const room = await connect("http://127.0.0.1:7350/runners/track-1", { schema });

const me = room.predict(stepper, {
  find: (r) => [...r.entities.all(Runner)].find((e) => e.owner === r.player),
  sample: (p) => ({ dx: (p.entity?.x ?? 0) < 40 ? 1 : 0, dy: 0 }),
});

const check = setInterval(() => {
  if ((me.entity?.x ?? 0) < 40 || !me.settled) return;
  console.log(`reached ${me.entity!.x} after ${me.mispredictions} mispredictions`);
  clearInterval(check);
  room.close();
}, 100);
```

```ts
// src/shared.ts
import { defineSchema, defineStepper, entity } from "@irtio/client";

export const Runner = entity("runner", { owner: "string", x: "f32", y: "f32" });
export const schema = defineSchema({ entities: [Runner] });

export const stepper = defineStepper<{ dx: number; dy: number }>({
  step(world, inputs, dt) {
    for (const r of world.all(Runner)) {
      const input = inputs.get(r.owner);
      if (input) r.x += input.dx * 6 * dt;
    }
  },
});
```

## Load tests

A load test is a script like the bot above, with many clients, each a
new guest. Under `irt dev` guests aren't limited, so one machine can
play thousands of them. A deployed project mints at most
[30 guests a minute](/docs/hosting/limits) for each client address.
Past that, a connection without a token still joins, but a
`dataClient()` with neither a token nor a guest yet fails its first
call with `E_LIMIT` until the minute is up, so a load test that works
locally can fail deployed.

Against a deployed project, have the script sign its own
[player tokens](/docs/http/player-tokens) with a signing key from
`irt signing-keys create`, which the guest limit doesn't apply to:

```ts
// scripts/load.ts
import { connect } from "@irtio/client";
import { playerToken } from "@irtio/client/token";
import { schema } from "../src/schema.js";

const clients = await Promise.all(
  Array.from({ length: 200 }, async (_, i) => {
    const token = await playerToken({ key: process.env.IRT_SIGNING_KEY!, project: "dots", player: `load-${i}` });
    return connect("https://rooms.irt.io/dots/load-test", { schema, token });
  }),
);
console.log(`${clients.length} clients connected`);
```

Give each client its own player ID: a second connection of the same
player to a room closes the first.

## Testing

To drive a room from a test, use [`@irtio/testing`](/docs/tools/testing)
instead: it runs the room in process with the real client and a clock
the test controls, so nothing waits on timers. Scripts like the ones here
are for checking a room as it really runs, under `irt dev` or deployed.

## Common mistakes

- **A copy of the schema in the script.** Import the room's own schema
  module; a copy that drifts gives 4004.
- **Running TypeScript with plain `node`.** Bundle it, or use a loader
  that resolves `.js` imports to `.ts` files.
- **Expecting a bot to keep its player ID across runs.** A guest in Node
  is new each run unless web storage is on; pass a player token, or run
  with `--experimental-webstorage --localstorage-file`.
- **Leaving the process running.** Call `close()`; the client otherwise
  reconnects for as long as the process lives.
