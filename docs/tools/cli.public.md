---
title: Deploying with the CLI
description: Take a project from login to live with irt login, init, dev, build, deploy and logs.
section: Tools
order: 1
---

The `irt` CLI covers the whole loop: log in, create a project, run it
locally, test it, deploy it and read its logs.

## Install

The CLI is the npm package `@irtio/cli` (the name `irt` on npm belongs to
someone else). It needs Node 24 or later. Run it without installing:

```sh
npx @irtio/cli <command>
```

or install it, globally or as a project devDependency, for the `irt`
command:

```sh
npm install -g @irtio/cli
irt <command>
```

Every error is one line that says what to do, and the CLI exits with a
non-zero status. `irt help` lists every command, and `irt help
<command>` or `irt <command> --help` one command's arguments and
flags. `irt --version`, or `-v`, prints the CLI's version. Run with
npx, the usage and the commands errors suggest read `npx @irtio/cli`
instead of `irt`.

## Global options

| Option or variable | Meaning |
|---|---|
| `--project <slug>` | The project to act on; overrides `project` in `irt.config.ts` |
| `IRT_TOKEN` | A token to use instead of the stored login; set it to a project API key (`irt_key_...`) in CI |
| `IRT_API_URL` | The API base URL; default `https://api.irt.io/v1` |
| `IRT_ROOMS_URL` | Where deployed projects' rooms are, for the project URL `irt deploy` prints and `irt init` writes into `web/project.js`; default `https://rooms.irt.io` |

## `irt.config.ts`

A project declares its config and settings in code, next to its room:

```ts
// irt.config.ts
import { defineConfig } from "@irtio/cli/config";

export default defineConfig({
  project: "space-race",
  rooms: { default: "src/room.ts" },
  site: { dir: "web" },
  settings: {
    voice: { enabled: true, maxSpeakers: 8 },
    rooms: { retention: "30d" },
  },
});
```

| Field | Meaning |
|---|---|
| `project` | The project's slug: a-z, 0-9 and -, its name in URLs and in `<slug>.irt-serve.com` |
| `rooms` | The project's room types by name, such as `{ default: "src/room.ts" }`, where each module's default export is the result of `defineRoom()`. A client that names no type gets `default`. See [Room types](#room-types) |
| `site.dir` | Optional: the directory of built site files that's deployed |
| `site.build` | Optional: a shell command that builds the site into `site.dir`, run by `irt build`, `irt deploy` and `irt dev`, from the project's directory. It's also how a site serves files from more than one folder; see [Adding a site](/docs/hosting/sites#adding-a-site) |
| `site.watch` | Optional: globs of the files, relative to the project, whose changes make `irt dev` rebuild the site, such as `["src/**", "index.html"]`; see [`irt dev`](#irt-dev---port-7350---no-watch---reset) |
| `site.crossOriginIsolated` | Optional, default `false`: `true` serves the site with COOP and COEP `require-corp`, `"credentialless"` with COEP `credentialless`; see [Cross-origin isolation](/docs/hosting/sites#cross-origin-isolation) |
| `site.spa` | Optional, default `false`: serve `/index.html` for paths with no extension and no file, for a single-page app's routes; see [Single-page apps](/docs/hosting/sites#single-page-apps) |
| `settings` | Optional: the project's settings; see [Settings](#settings) |
| `playtest.module` | Optional: the playtest module, such as `"playtest/game.ts"`, which `@irtio/playtest` bundles and injects into a coding agent's page; never part of the site. See [Playtests](/docs/tools/playtest#playtest-module) |
| `playtest.speech` | Optional: `{ voice?, listen?, speak? }`, a voice for the built-in speech engine, such as `"af_heart"`, and shell commands that replace transcription or speech, with `{wav}` for the audio file. See [Voice](/docs/tools/playtest#voice) |

`playtest` is read only by `@irtio/playtest`; `irt build` and
`irt deploy` check its shape and otherwise ignore it.

The CLI bundles the file with esbuild, loads it, and checks it before
building, so a bad value fails in one line naming the field and what it
allows, before anything is uploaded:

```text
irt: irt.config.ts: settings.rooms.retention is "2y"; it must be "none", a number of hours or days such as "12h" or "7d" up to 365 days, or "forever"
```

### Room types

A project whose rooms run different code, such as a lobby and a match,
declares each as a [room type](/docs/guides/concepts#rooms) in `rooms`:

```ts nocheck
// irt.config.ts
import { defineConfig } from "@irtio/cli/config";

export default defineConfig({
  project: "space-race",
  rooms: {
    default: "src/hall.ts",
    match: { room: "src/match.ts", size: "large", maxPlayers: 8, retention: "1d" },
    lobby: { lobby: { maxPlayers: 8, to: { type: "match" } } },
    party: { party: { maxPlayers: 4, start: "leader", to: { type: "match", quickJoin: true } }, retention: "1d" },
  },
});
```

| Entry | Meaning |
|---|---|
| `"path"` | The type's room module, whose default export is the result of `defineRoom()` |
| `{room, size?, maxPlayers?, retention?, joinCode?}` | The module, with the type's own room size, cap on connections and retention, over the project's `rooms.size`, none and `rooms.retention`. `joinCode: { length }`, 4 to 8, is the length of its rooms' random join codes, 6 by default; see [`createRoom()`](/docs/client/createroom#join-code-length) |
| `{lobby, retention?}` | A lobby, which runs no code of yours: it gathers players and hands them off to a new private room of a type with room code. `lobby` is its settings; see [Lobbies and parties](/docs/room/guides/lobbies) |
| `{party, retention?}` | A party, a lobby whose players stay connected to it while they play. `party` is its settings |

A project has 1 to 32 types, each named with 1 to 32 characters of
`a-z`, `0-9` and `-`, starting with a letter. A type has one of
`room`, `lobby` and `party`. A lobby or party type takes no `size` or
`maxPlayers` of its own: its size is the smallest whose connection
limit holds its settings' `maxPlayers`, 1 to 256. A type with room code
has `maxPlayers` 1 to its size's connection limit. A create, quick join or connection that
names no type gets the type named `default`; without one, every one of
them must name a type. Clients pass the type to `connect()`,
`createRoom()`, `quickJoin()` and `listPublic()` as `type`.

A type's `size` and `maxPlayers` are copied into each room when it's
created, so a later build's reach only rooms created after it. Its
`retention` isn't: a room without one of its own is kept for its type's
in the live build, so a deploy that changes it reaches the type's
existing rooms. `irt rooms show <id>` prints a room's.

### Settings

`settings` has the same names as the project's settings in the
[HTTP API](/docs/http#project-settings) and the dashboard:

| Setting | Default | Allowed | Meaning |
|---|---|---|---|
| `players.guests` | `true` | boolean | Clients may join with no player token |
| `players.createRooms` | `true` | boolean or `"createRoom"` | Clients may create rooms and use join codes; with `"createRoom"`, only `createRoom()` creates rooms, not connecting to a room that doesn't exist |
| `players.listPublic` | `true` | boolean | Clients may list active public rooms |
| `players.quickJoin` | `false` | boolean | Clients may join any public room with space, or a new one |
| `players.listPublicWithoutToken` | `false` | boolean | Anyone may list public rooms with no token, even with `players.guests` off |
| `players.readLeaderboardsWithoutToken` | `false` | boolean | Anyone may read leaderboards with `clientRead: true` with no token with `players.guests` off; with guests on they always may |
| `voice.enabled` | `false` | boolean | Connections get a voice token |
| `voice.maxSpeakers` | `64` | integer 1 to 64 | A ceiling on each room's own `voice.maxSpeakers`, which defaults to 8 for proximity voice, applied from a room's next wake; see [Voice chat](/docs/room/guides/voice#turning-it-on) |
| `rooms.size` | `"standard"` | `"standard"`, `"large"`, `"extra-large"` | Room size for new rooms |
| `rooms.retention` | `"7d"` | `"none"`, `"<n>h"`, `"<n>d"` up to 365 days, `"forever"` | How long a room is kept after it hibernates; `"none"` deletes it when it empties. A room type's `retention` wins over it; see [Retention](/docs/room/guides/hibernation#retention) |
| `rooms.buildUpdate` | `"restart"` | `"restart"`, `"hibernate"` | Running rooms move to a new build at once, or on their next hibernate |
| `rooms.rollbackOnCrashLoop` | `true` | boolean | When a newly live build crash-loops, make the build it replaced live again, once per build; see [Automatic rollback](/docs/hosting/builds#automatic-rollback) |
| `data.player.clientWrite` | `[]` | player data keys | The keys a client may write for its own player |
| `data.collections.<name>` | none | 1 to 32 of `a-z 0-9 _ -`, from a letter; at most 64 | A collection, with `clientRead` (`true`, `false` or `"own"`, default `false`; `"own"` isn't allowed on a leaderboard), `clientWrite` (`"own"`, default none), `maxOwn` (1 to 10,000, default 100) and `leaderboard` (`order` `"desc"` or `"asc"`, `keep` `"best"`, `"latest"` or `"sum"`, `periods` of `"all"`, `"day"`, `"week"`, `"month"`, default `["all"]`); see [Player data](/docs/room/guides/player-data) |

`irt deploy` sends the settings in the build. When the build goes live,
the settings it declares become the project's, and rolling back to an
older build rolls them back too. A setting the live build declares is
read-only in the dashboard. A setting the config leaves out keeps its
current value. `limits` and `webhookUrl` never come from code: they're
the account owner's, so a deploy can't raise a spending cap, and
`defineConfig()` rejects them.

## `irt login` and `irt logout`

```sh
irt login [--no-wait | --finish]
irt logout
```

`irt login` logs the CLI in with a device code:

1. The CLI prints a short code and a link to
   `https://app.irt.io/device` with the code filled in, and when the
   code expires: 10 minutes after it's printed. It doesn't open a
   browser: open the link in the one signed in to the account the CLI
   should act for.
2. You sign in to the dashboard, or sign up, if you haven't already,
   check that it shows the CLI's code and approve it. The page says when
   and from which address the code was asked for, and whether that's the
   network you're on.
3. The CLI, which keeps running until then, receives a personal token
   and stores it in `~/.config/irt/credentials.json`, readable only by
   you (mode 600). It prints the account it's logged in as. The token
   acts for your account.

A code that expires before it's approved is no use: run `irt login`
again for a new one. Signing up first, then logging in, keeps it from
running out.

A coding agent, which can't keep a command running while it waits for
you, logs in in two steps:

```sh
irt login --no-wait   # prints the link and code, then exits
irt login --finish    # once the code is approved, saves the token
```

`--no-wait` keeps the code in `~/.config/irt/login.json` until
`--finish` uses it. `--finish` checks once: it saves the token if the
code is approved, and otherwise exits with an error that says whether
to approve the code first or, once it has expired, to start again.

`irt logout` deletes the stored token. In CI, don't log in: set
`IRT_TOKEN` to an API key from the dashboard, which acts for one project
only.

## `irt init [dir] [--project <slug>] [--template physics]`

```sh
irt init my-game --project space-race
```

Creates a directory (default: the current one) with a minimal working
game for the project `--project` names. The directory may already hold
files, such as `.git` or notes, which stay; `init` refuses, changing
nothing, when a file it would write, such as `package.json` or
`src/room.ts`, is already there. A slug is 3 to 40 lowercase letters,
digits and single hyphens, starting with a letter and ending with a
letter or digit, other than `www`, and `init` refuses a `--project`
that isn't one. Without `--project`, the slug is made from the
directory's name: lowercased, with runs of other characters turned into
`-`, anything before the first letter dropped (`2048-game` becomes
`game`), and cut to 40 characters; when that's too short, as for a
directory named `ab`, `init` asks for `--project`. `init` prints the slug it used and what to
run next:

```text
created /home/you/my-game for the project space-race
the slug is `project` in irt.config.ts
next: cd my-game, npm install, then npx @irtio/cli dev
to deploy: npx @irtio/cli projects create space-race, then npx @irtio/cli deploy
```

Running it locally needs no account, so the deploy steps come after.
When you're logged in, `init` asks the API whether the project exists
and leaves `projects create` out of them if it does. Logged out, or
when the API can't be reached, they read `npx @irtio/cli login, npx
@irtio/cli projects create space-race if it doesn't exist yet, then npx
@irtio/cli deploy`.

To change the slug later, edit `project` in `irt.config.ts` and the two
project URLs in `web/project.js`. Create the project itself with `irt
projects create <slug>`.

| File | Contents |
|---|---|
| `irt.config.ts` | The project's slug, its room module as the room type `default`, and its site directory, `web` |
| `package.json` | The SDK packages, TypeScript, Vitest and `@types/node`, which types the `node:` modules room code may import |
| `tsconfig.json` | Strict TypeScript over `src`, `irt.config.ts`, `irt.sim.ts` and `web/schema.js`, but not the rest of `web`, so a client copied in from another game isn't checked until you add its files to `include` |
| `src/room.ts` | The room code, in TypeScript, with a typed `move` call |
| `src/room.test.ts` | A test with [`@irtio/testing`](/docs/tools/testing) |
| `vitest.config.ts` | Runs the tests under `src` alone, so `npm test` doesn't run those of a repository cloned or vendored into the project |
| `web/schema.js` | The schema, in JavaScript, which the room imports for its types and the page imports as it is |
| `web/project.js` | The project URL, `PROJECT`: `irt dev`'s on port 7350 while the page is served from this machine or the local network, the deployed project's otherwise |
| `web/index.html` | A static page with no build step: an import map gives it `@irtio/client` from `https://irt.io/client/5.js`, and it connects to the room `main`, `` `${PROJECT}main` ``, as a guest, a separate player in each tab |

`--template physics` writes a physics game instead: balls and walls with
Rapier 2D bodies and a character each player runs and jumps with,
predicted on the page. `web/shared.js` holds the schema and the
[physics stepper](/docs/room/guides/physics), and the page's import map
adds `@irtio/physics/rapier2d` from
`https://irt.io/physics/5/rapier2d.js`, so the page still needs no
build step. `package.json` adds `@irtio/physics` and
`@dimforge/rapier2d-compat`.

The generated `irt.config.ts` declares only what isn't a default, so it
has no `settings`. `irt dev` applies the settings locally: guests, room
creation and public listing as declared, and `rooms.retention: "none"`
deletes a room when it empties. With `voice.enabled`, `irt dev` runs a
LiveKit server for voice; see [Voice chat](/docs/room/guides/voice#turning-it-on).

## `irt dev [--port 7350] [--no-watch] [--reset]`

Runs the project on your machine: `irt-room-host` in local mode with each
room type's bundled room code, lobbies and parties included, serving the client protocol and the site on one
origin, `http://127.0.0.1:<port>`, with the same headers the hosted site
gets. The site's files are served as they are. The local project URL is
`http://127.0.0.1:<port>/<project>/`, and `irt dev` prints it when it
starts, and, without `IRT_SIGNING_KEYS`, the signing key that verifies
[player tokens](/docs/http/player-tokens#tokens-under-irt-dev):

```text
irt dev: the project URL is http://127.0.0.1:7350/space-race/; the game's room URLs go under it
```

A page picks the local project URL or the deployed one by the host it's
served from, as the scaffold's `web/project.js` does, so the same page
reaches local rooms here and deployed ones once deployed. With another
`--port`, change the port in `web/project.js` too. The headers include COOP and COEP
when the site is cross-origin isolated, so `SharedArrayBuffer` behaves
locally as it does on `irt-serve.com`. When a file the room code imports
or `irt.config.ts` changes, it rebuilds and restarts the room host, with
the config reloaded, so connected clients reconnect; when another file
changes, it rebuilds only the site and rooms keep running. It says
which file it was each time. Which files rebuild the site depends on
the config:

- With `site.watch`: the files its globs match, relative to the
  project, such as `src/**` or `index.html`. A directory's name, such
  as `src`, covers what's under it.
- With a `site.build` command and no `site.watch`: any file, since the
  command may read it, except Markdown files, files git ignores, and
  test and tool output in `dist`, `coverage`, `test-results`,
  `playwright-report`, `blob-report` and `screenshots` directories.
- With neither: the files in `site.dir`.

`irt dev` doesn't watch `node_modules` or dot directories. Where it
can't watch files, as on a shared Linux machine where other programs
have used up the user's inotify instances or watches, it says which
limit it is, such as `fs.inotify.max_user_instances`, and checks the
project for changes every second instead, from then on. `--no-watch`
turns both off: it serves what it built when it started, and picks up
changes when you start it again.

A rebuild with a command runs it again before serving what it wrote to
`site.dir`. `irt dev` never watches dot files and directories, such as
`.irt` and `.git`, `node_modules`, the site build's `site.dir`, `*.log`
files, or the temporary files of editors and `sed -i`, so
`irt dev > dev.log` inside the project doesn't rebuild it over and
over. A rebuild that fails, such as on a syntax error, prints why and
keeps the last good build running, its site included, until a save
fixes it. A room module that doesn't finish loading within 15 seconds
fails the build and names it. If room code crashes the room host, with
a throw in a timer, a rejection nothing handles or a loop that blocks
it for 5 seconds, `irt dev` prints the room, and the hook where it
knows it. Rooms that hibernated with an alarm wake for
it after a restart too, and what room code prints, such as with
`console.log()`, appears in `irt dev`'s output after its room, as
`[forest-7] text`, or `[forest-7 (match)] text` for a room type other
than `default`. The room host stops with `irt dev`, however `irt dev`
ends. When the room host exits on its own, `irt dev` says so and
starts it again, unless it exited within 10 seconds of starting, when
the next save of any file starts it instead, or with `--no-watch` the
next start of `irt dev`. A second `irt dev` in the same project, on
any port, refuses to start while the first runs, as one does after the
terminal or tool that started it went away without stopping it, and
names its process ID and the command that stops it. Running means it
answers at the address it left in `.irt/dev`, or touched
`.irt/dev/pid` within the last minute, as a running one does every 20
seconds; a process ID left by an `irt dev` that was killed outright
doesn't stop the next one. If the port is taken, `irt dev` says so and
exits.
Room state is kept in `.irt/data` between runs. `--reset` deletes every
local room and its room state as `irt dev` starts, as after a schema
change that old rooms don't fit when you'd rather start them fresh than
write a migration. Each room's room-scoped collection entries go with
it; player data, global and player collections, replays, clips, saved
states and the signing key are kept, and a restart on a change doesn't
delete rooms again. The inspector at
`/v1/dev/` shows each room's connections, state, entities, recent
messages and calls, and tick profile, and a hibernated room's room state
as last saved, and deletes a room; see [Dev tools](/docs/tools/dev-tools). The HTTP API's
room routes for listing and reading rooms, their requests, messages,
state, profile and replays answer at `/v1/projects/<project>/rooms` with
no API key, as they do at `https://api.irt.io/v1`; see
[HTTP API](/docs/tools/dev-tools#http-api). While it runs,
[`irt rooms`](#irt-rooms) works on its rooms through them.

| Flag | Default | Meaning |
|---|---|---|
| `--port` | `7350` | Port of the local room host and site; LiveKit, with voice on, takes the next three |
| `--reset` | off | Deletes every local room, with its room state and room-scoped entries, before starting, keeping player data, global and player collections, replays and clips |

It listens on `127.0.0.1`. To play from a phone or another machine on
your network, set `IRT_HOSTNAME=0.0.0.0`, as for
[self-hosting](/docs/tools/self-hosting); the project URL it prints then names
this machine's address on the network, which the scaffold's
`web/project.js` picks for a page opened from that address, and the inspector still answers
only on `localhost`.

Paused at a breakpoint in room code, the room host answers nothing, so a
client from 5.6 that hears nothing for 10 seconds after a ping
reconnects, with `reconnecting` and 1006, and gets back in once the
room host runs again, within the presence grace if the pause was short.
The room host's own 15-second drop of silent connections starts over
after a pause, so it doesn't drop clients that waited it out.
See [Errors and close codes](/docs/client/errors#close-codes).

The scaffolded client connects as a guest with the default
`guest: "tab"`, a guest per tab (see
[`connect()`](/docs/client/one-page#connect)), so two tabs of one
browser are two players. With `guest: "browser"`, two tabs are one
guest, and the newer closes the older with 4012.

Player tokens are checked against the secrets in the `IRT_SIGNING_KEYS`
environment variable `irt dev` starts with, comma-separated, each at
least 32 characters, and without it against a key of `irt dev`'s own in
`.irt/data/key`. To test tokens your backend signs, start it with the
backend's signing key, `IRT_SIGNING_KEYS="$IRT_SIGNING_KEY" npx irt dev`;
see [Testing tokens locally](/docs/http/player-tokens#testing-tokens-locally).

With `IRT_WEBHOOK_URL` set, `irt dev` sends [webhooks](/docs/http/webhooks)
for its rooms and players to that URL, which can be `http` and on this
machine: `IRT_WEBHOOK_URL=http://127.0.0.1:8787/irt-webhook npx irt dev`.
They're signed with the secret in `IRT_WEBHOOK_SECRET`, or without it,
with one of `irt dev`'s own in `.irt/data/webhook-secret`, which it
prints when it starts. See
[From irt dev and a self-hosted room host](/docs/http/webhooks#from-irt-dev-and-a-self-hosted-room-host).

In local mode, as deployed, a room is created when a client first
connects to it, if `players.createRooms` is on.

With `voice.enabled` in the project's settings, `irt dev` also runs
LiveKit's server, version 1.9.1, as production does, with LiveKit's
development keys, and stops it when it stops. It takes the three ports
after `--port`, so every port `irt dev` opens is in one block of four:
with the default 7350, signalling on 7351 and RTC media on TCP 7352
and UDP 7353. Signalling and UDP listen on `127.0.0.1`; RTC TCP listens
on every interface, which LiveKit can't narrow. Run two projects with
voice on ports at least four apart. `irt dev` prints them at startup:

```text
irt dev: LiveKit for voice at ws://127.0.0.1:7351, with RTC on TCP 7352 and UDP 7353
```

The first run downloads it from LiveKit's GitHub releases, checks its
checksum, and keeps it in `~/.cache/irt/livekit/1.9.1`
(`$XDG_CACHE_HOME`, or `%LOCALAPPDATA%` on Windows). LiveKit publishes
no macOS build, so on a Mac `irt dev` runs the `livekit-server` on your
`PATH`; install it with `brew install livekit`. When it can't run one,
it says why, such as a port in use, and runs with voice off until you
restart it. With `IRT_LIVEKIT_URL` set, it runs none and uses that
server, such as one of your own on other ports, with the keys of
[Voice chat](/docs/room/guides/voice#turning-it-on). LiveKit offers
only loopback addresses, so voice works in browsers on this machine,
not from a phone.

## `irt simulate`

Runs the project's room locally, in process, with simulated players:
each a bot with a real `@irtio/client` connection, driven by the built-in
behaviours or by the project's `irt.sim.ts`. After every tick, or
every 50 ms of a 20 Hz clock for a room without ticks, it checks
invariants: no client sees an entity its interest excludes or holds
restricted fields it has no access to, predictions don't mispredict too
often, owned writes aren't silently lost, the room
logs no errors, room state stays within limits, reconnects restore the
room's state, clients end the run holding what the room sent them,
cheating bots' writes are refused, the room stays within a per-tick
byte budget when one is set, and the script's own. It prints a line per
invariant with traffic per player and time per tick, writes a trace of
JSON lines, and exits with 1 when an invariant fails. It never runs
against a deployed project. See [Simulating players](/docs/tools/simulate).

| Flag | Default | Meaning |
|---|---|---|
| `--players` | 8 | Bots that join before the first tick |
| `--ticks`, `--seconds` | 30 seconds | How long to run, in ticks or seconds of room time; a room without ticks is counted in ticks of a 20 Hz clock |
| `--seed` | 1 | Seeds the bots, the network and `Math.random()` in room code |
| `--script` | `irt.sim.ts` if it exists | The simulation script |
| `--behaviour` | `walk` | Built-in behaviours for every bot: `walk`, `chat`, `idle`, or several joined by commas |
| `--rtt`, `--jitter`, `--loss` | none | A simulated network for every bot: round trip and jitter in milliseconds, and the fraction of unreliable messages lost |
| `--drops` | 0 | Connections to drop at random ticks, to check reconnects |
| `--cheaters` | 0 | How many of the first bots also run `cheat()`, writing values the room should refuse |
| `--max-tick-bytes` | none | Bytes the room may send one connection in a tick, or in 50 ms in a room without ticks, leaving out full state updates; without it the `bandwidth` invariant is skipped |
| `--trace` | `.irt/simulate/trace.jsonl` | Where to write the trace |
| `--type` | `default` | The [room type](#room-types) to simulate, without a script. With a script, which names its own room, the type whose `size`, `maxPlayers` and `retention` the room takes |
| `--room` | `sim` | The room's ID, which room code reads as `room.id` |
| `--join-code` | off | Creates the room with a join code before the bots join |

Flags override the script's own settings.

## `irt build [--out dir] [--no-typecheck]`

Typechecks the project, bundles the room module with esbuild into one
file, runs the site's `site.build` command if `irt.config.ts` has one,
and writes the build tarball. It prints each room type's schema hash:

```text
built .irt/build/build.tar.gz (9 files)
  room type default: schema 0x1f2e3d4c
  room type match: schema 0x5a6b7c8d, large, max 8 players, retention 1d
  room type lobby: lobby of 1 to 8 players to match, small
```

The typecheck is `tsc --noEmit` with the project's `tsconfig.json`, so it
covers whatever that file includes: the scaffold's covers `src`,
`web/schema.js`, `irt.config.ts` and `irt.sim.ts`, and checks
`web/schema.js` as JavaScript. Any error fails the build after printing
tsc's errors. A
project without `tsconfig.json` isn't checked, and one with it but no
`typescript` installed fails until you install it. `--no-typecheck` skips
the check, such as to deploy a fix while an unrelated file has errors.

A site module the check covers, such as `web/game.js` once it's added
to `include`, that imports a package the page's import map loads, such
as `import * as THREE from "three"`, fails the check
until tsc finds the package's types. Install the package as a
devDependency, with its `@types` package if it ships no types of its
own: `npm install -D three @types/three`. The page still loads it
through the import map, since the site's directory is deployed as it
is and `node_modules` isn't part of it.

A project file that imports a Node module other than `node:assert`,
`buffer`, `crypto`, `events`, `path`, `querystring`, `string_decoder`,
`timers`, `url`, `util` and `zlib` gets a warning, and the build goes on:

```text
warning: src/room.ts imports node:fs, which a room host may not offer; room code can rely on web APIs such as fetch and on node:assert, ... (see https://irt.io/docs/room/one-page#runtime)
```

See [Runtime](/docs/room/one-page#runtime). The tarball:

| Path | Contents |
|---|---|
| `irt-build.json` | `{format: 2, sdk, site: {crossOriginIsolated, spa}, settings, types}`, with each room type's `{entry, schemaHash, schema, stateVersion}`, or for a lobby or party `{native, schemaHash, schema, stateVersion, tickRate, lobby}`, `lobby` with every default filled in, and its own `size`, `maxPlayers` and `retention`; `schemaHash` is `0x` and 8 hex digits, `stateVersion` is the type's `version`. See [Builds](/docs/hosting/builds#whats-in-a-build) |
| `room/` | Each room type's bundled room code, as `{type}.mjs` |
| `site/` | The site's files, if the project has a site |

| Flag | Default | Meaning |
|---|---|---|
| `--out` | `.irt/build` | Directory to write `build.tar.gz` to |
| `--no-typecheck` | off | Build without running `tsc` |

The unpacked files stay in `stage/` under that directory, which
`irt-room-host` runs directly; see [Self-hosting](/docs/tools/self-hosting).

## `irt deploy [--no-live] [--no-typecheck]`

Builds as `irt build` does, typecheck included unless `--no-typecheck`
is given, uploads the build to the project, and makes it live unless
`--no-live` is given. Then it prints how many running rooms are still
on another build and when they move, where the site is served, if the
build has one, and the project URL, which the game's room URLs go under:

```text
deployed build b_01J9Z3 to space-race; it's live
room state of type default: compatible, at version 1; rooms wake from the live build's room state without a migration:
  added player.score (u32); room state without it loads with its default value
1 running room on another build stays on its build until it next hibernates, within a minute of its last player leaving, then wakes on build b_01J9Z3 (rooms.buildUpdate is hibernate). Until then a page from build b_01J9Z3's site gets 4004 from it if the schema changed, and calls the build adds fail there; `irt restart` moves it now
  site:    https://space-race.irt-serve.com
  project: https://rooms.irt.io/space-race/, which room URLs go under
```

When the live build is one that a crash-looping build was
[rolled back](/docs/hosting/builds#automatic-rollback) to, `deploy` says
so after `it's live`, since the build it replaces isn't the one you last
deployed:

```text
build b_01J9Y8 crash-looped and was rolled back to build b_01J9X2 at 2026-12-16T18:59:56Z: 5 crashes within 5 minutes of going live; the last: room main stopped: boom; this deploy replaces build b_01J9X2
```

When your account has no project with the slug, `deploy` says so after
building, and uploads nothing:

```text
irt: there's no project space-race in your account; create it with `irt projects create space-race`, or run `irt projects list` and set `project` in irt.config.ts to one of yours
```

Client code passes it, or a room URL under it, such as
`https://rooms.irt.io/space-race/main`, wherever it's served from; see
[Hosting your page](/docs/hosting/pages).

The `room state of type` lines are the control server's
[schema check](/docs/hosting/builds#schema-check-at-deploy): how each room
type's schema and `version` compare with the same type in the build it
replaces, and each change. They're about room state, not running rooms:
`unchanged` means no migration is needed. The running rooms line says
where the rooms are; see
[When a build goes live](/docs/hosting/builds#when-a-build-goes-live).
A build whose changes old room state can't load, at the same `version`,
is refused. It stays uploaded, the live build stays live, and the CLI
lists each change and exits with 1:

```text
build b_01J9Z4 isn't live; these changes to room type default's room state need a version bump and a migration:
  removed player.hp (u8), so room state that has it won't load
irt migrate create <name> prints the migration step these changes need
irt: build b_01J9Z4 can't replace the live build b_01J9Z3: it changes room state without a version bump, both builds being at version 1: removed player.hp (u8), so room state that has it won't load. Bump `version` in defineRoom to 2 and add a migration, `migrations: { 2: (data) => ... }`, that converts room state from version 1
```

There's no flag to skip the check: rooms would fail to wake on the build.
A build that drops a room type while rooms of it have records is refused
the same way, naming the type; see
[Adding and removing room types](/docs/hosting/builds#adding-and-removing-room-types).

Making a build live does two things at once:

- The site at `<slug>.irt-serve.com` switches to the build's site.
- Rooms move to the build's room code according to the project's
  `buildUpdate` setting: on their next hibernate, or with `restart`
  straight away, a few a second on each host. See
  [New builds](/docs/room/guides/hibernation#new-builds).

Because the site and room code go live together, a client always finds
the room build it was built against. A client loaded from an older build
that connects to a room on a newer one gets close code 4004 and should
reload. A room still on an older build refuses newer clients with 4004
too, until it hibernates and moves. See [Builds and deploys](/docs/hosting/builds) for the schema hash rule,
migrations and rollbacks.

A site marked cross-origin isolated in `irt-build.json` is served with
COOP and COEP. `SharedArrayBuffer` needs them, and they stop the site
loading cross-origin resources that don't opt in. See [Sites](/docs/hosting/sites).

The dashboard lists builds and can make an earlier build live again,
as `irt rollback` does.

## `irt migrate create <name> [--type <room type>] [--against <room ID | file>]`

Compares a room type's schema in the project with the same type in the
live build, as the schema check at deploy does, and prints the next
[migration](/docs/hosting/builds#room-state-versions) to paste into
`defineRoom()`'s `migrations`. `<name>` labels the step's first comment;
`--type` picks the room type, `default` if not given. The control server
makes the comparison, with [`/schema-check`](/docs/http#builds), so the
command needs a login and a project with a live build; nothing is
uploaded or made live.

```text
room type default is at version 1 in the live build b_01J9Z3 and 1 here; 1 change needs one
set `version: 2` in defineRoom and add this to its `migrations`:

// hp-to-health: room state from version 1 to 2.
// Compared with the live build's:
//   removed player.hp (u8), so room state that has it won't load
//   added player.health (u16); room state without it loads with its default value
// A rename shows as a removal plus an addition: move the old values to the new name before deleting them.
2: (data) => {
  for (const e of data.entities) {
    if (e.kind === "player") {
      delete e.values.hp;
    }
  }
  return data;
},
```

The step deletes what the build no longer declares and drops entities of
removed kinds, so room state wakes with the step as printed; a renamed
field loses its values until you copy them across, as
`e.values.health = e.values.hp` before the delete. A field whose type
changed is left with a comment to convert its values. The step is typed
by `migrations` once it's pasted there. Lobby and party types have no
migrations.

With `--against`, the command compares with room state on your machine
instead of the live build's, and prints the step itself, with no login
and no deployed project:

```sh
irt migrate create hp-to-health --against forest-7
irt migrate create hp-to-health --against .irt/data/dev/saves/my-game/forest-7/000003.bin
```

| `--against` | Compares with |
|---|---|
| A room ID | The room's room state as last saved, read from the `irt dev` running in the project; the room type is the room's, and `--type`, if given, must match it |
| A file | Room state in the file: a [saved state](/docs/tools/dev-tools#room) from `.irt/data/dev/saves/<project>/<room>/`, or a room's stored room state, `.irt/data/rooms/<project>/<room>/base`. A file doesn't say its room type, so it's compared with `default`, or the type `--type` names |

An argument is a file when a file, not a directory, of that name exists,
or when it has a `.`, `/` or `\`, which no room ID has. A room ID needs
`irt dev` running for the project in `irt.config.ts`; a file works for
any project. The first line and the step's comment name what the step
was compared with:

```text
room type default is at version 1 in room forest-7's room state and 1 here; 1 change needs one
set `version: 2` in defineRoom and add this to its `migrations`:

// hp-to-health: room state from version 1 to 2.
// Compared with room forest-7's room state:
//   removed player.hp (u8), so room state that has it won't load
//   added player.health (u16); room state without it loads with its default value
```

Room state holds each field's type, but not a string's most characters,
an initial value or who can write a field, so against room state the
step lists added and removed kinds and fields and changed types only. A
string field whose bound got tighter is found only against the live
build.

## `irt physics bake <file.glb> [--out <file.bin>] [--simplify <metres>]`

```sh
irt physics bake assets/arena.glb
irt physics bake assets/arena.glb --out web/arena.bin --simplify 0.05
```

Turns a 3D level exported from an editor as glTF Binary (`.glb`) into
a collision file for
[`trimesh()`](/docs/room/physics-sdk#trimesh) in
`@irtio/physics/rapier3d`. Room code imports the file and the client
fetches it, so both collide with the same mesh;
[Levels from a glTF](/docs/room/guides/physics#levels-from-a-gltf) shows
both. It writes `<file>.bin` beside the `.glb`, or `--out`, and prints
what it kept:

```text
baked assets/arena.glb into assets/arena.bin: 1840 triangles from 5216, 1012 vertices, 3 points (spawn-red, spawn-blue, flag), 25.4 KB
```

The `.bin` holds what collisions need, and nothing else:

- Every triangle of every mesh in the file's default scene goes into
  one mesh, placed by its nodes' transforms. Normals, texture
  coordinates, materials and textures are left out. Primitives of
  points or lines are skipped, and the CLI says how many.
- Vertices at the same place are merged, and triangles with no area,
  and repeats of a triangle, are removed.
- `--simplify` also merges the vertices in each cell of a grid sized
  so that none moves further than the given distance in metres, and the
  CLI prints how many triangles that removed. Detailed meshes lose most
  of their triangles; flat walls and floors lose none; a post or wall
  thinner than the distance can disappear.
- A node with a name and no mesh, children, camera or light, such as
  an empty in Blender, becomes a point with that name, its position
  and its rotation. Two points with one name are an error. Under a
  mirroring scale, a point's rotation is what's left once the
  mirroring is taken as a flip of its x axis.

The CLI refuses a file it can't read in full, saying what to change in
the export: a `.gltf` file rather than a `.glb`, Draco or meshopt
compression, GPU instancing, sparse accessors, a required extension it
doesn't know, a node with two parents, a vertex that isn't a finite
position, or a file with no triangles. `irt build`
doesn't bake, so bake again after each export, as a script in
`package.json`.

## `irt rollback [build-id]`

```sh
irt rollback
irt rollback b_01J9Z3
```

Makes the build before the live one live again, or the build you name.
The site and the build's declared settings switch at once, and running
rooms move to it as `rooms.buildUpdate` says. The CLI prints which:

```text
rolled space-race back to build b_01J9Y8; it's live, with its site and its declared settings
  room type default: schema 0x1f2e3d4c
2 running rooms on other builds stay on their builds until they next hibernate, within a minute of their last player leaving, then wake on build b_01J9Y8 (rooms.buildUpdate is hibernate). Until then a page from build b_01J9Y8's site gets 4004 from them if the schema changed, and calls the build adds fail there; `irt restart` moves them now
```

When the older build has an older room state `version`, rooms that
migrated past it can't run on it, and the CLI prints a `room state of
type default: version 2 to 1, a rollback` line saying so. Each such room wakes from
the room state kept from before its migration, losing progress since
then, and your backend gets a [`room.restored`](/docs/http/webhooks) webhook.
Room state from before a migration is kept for 7 days. A room with none
kept, such as one created on the newer build, fails to wake until a
build at its version is live again; `irt logs` says why.

A rollback goes through the same schema check as a deploy. Rolling back
to a build at the same `version` that lacks a field or kind the live
build added is refused, since rooms that woke on the live build saved
room state with it. Deploy a new build instead.

## `irt restart [room-id]`

```sh
irt restart
irt restart forest-7
```

Moves the project's running rooms, or the one named, onto the live
build now, whatever `rooms.buildUpdate` says. Each room hibernates,
saving its room state, and wakes on the live build, even when it runs
that build already, so a restart also clears whatever a room host held
in memory. Clients close with 4008 and reconnect at once. Rooms move 20
a second on each host. Hibernated rooms aren't touched: they wake on the
live build anyway. Naming a room that isn't running is an error.

## `irt logs [--follow] [--since <time>] [--room <id>] [--level <level>]`

```sh
irt logs --since 10m
irt logs --since 2026-11-11T21:00:00Z
irt logs --follow --room forest-7
irt logs --level warn
```

Prints the output of the project's room hosts; with `--follow`, keeps
printing as new lines arrive. `--since` takes a length back from now in
minutes, hours or days, such as `10m`, `2h` or `1d`, or an ISO 8601
time. The same stream is in the dashboard's
Logs tab, where a room ID, typed or clicked on a line, filters it to
that room as `--room` does. It
holds what room code prints, errors the room SDK logs, such as a hook
that threw, and the host daemon's notes about a room, such as why it
can't wake, that its room state nears its size's limit or that it was
deleted for its retention. A room that runs without
printing or failing writes nothing, and `irt logs` then says it found no
lines. Each host keeps the last 1 MB of a project's lines, in memory.
When the live build is one a crash-looping build was rolled back to,
`irt logs` says so first, as `irt deploy` does, and adds that the build
and its site are live until the next deploy.

Each line is the time, the room, the level and the text:

```text
2026-11-11T21:24:46.380Z forest-7 (match) info woke for alarm after 149888 ms
```

The room's type follows its ID unless it's `default`; `-` stands for a
line that belongs to no room. `--room` prints only that room's lines.
A line is kept up to its first 4096 characters; `irt dev` prints lines
whole.

A line's level is one of `debug`, `info`, `warn` and `error`, from the
`console` method that printed it: `console.debug()` and
`console.trace()` are `debug`; `console.log()`, `console.info()`,
`console.dir()` and `console.table()` are `info`; `console.warn()` is
`warn`; and `console.error()` is `error`. The room SDK's own lines
carry their level, such as `error` for a hook that threw, and the host
daemon's notes about a room are `warn`. Output with no level, written
to `process.stdout` or `process.stderr` directly or by a room built
with `@irtio/room` before 5.5, is `info` on stdout and `error` on
stderr. `--level` prints only lines at that level or above, so
`--level warn` leaves out `debug` and `info`.

What room code prints belongs to the room whose hook, tick, message,
call or alarm was running, including in the timers, promises and
`await`s it started there. So:

- What a room type's module prints at its top level, and in timers it
  sets there, belongs to no room.
- Something shared that a room's code creates lazily, such as a cache
  or a connection kept in a module variable, belongs to the room that
  created it: what it prints later, from its own timers or callbacks,
  shows under that room.
- A callback that room A registered and room B's code calls prints as
  room B.
- `--room` leaves out lines that belong to no room, among them the note
  that lines were dropped over the log rate.

A room host may write 64 KB of output a second, with bursts of up to
256 KB; beyond that, lines are dropped and a line says how many bytes.
Each line room code prints counts about 50 bytes more than its text
toward that, for its room and type.

## `irt rooms`

```sh
irt rooms list [--public] [--all] [--local | --remote]
irt rooms show <id> [--local | --remote]
irt rooms profile <id> [--record | --stop] [--local | --remote]
irt rooms create [id] [--type <room type>] [--public] [--join-code] [--retention <value>] [--remote]
irt rooms delete <id> [--remote]
irt rooms send <id> '<json>' [--local | --remote]
irt rooms fetch <id> <path> [--method <method>] [--data <body>] [--local | --remote]
```

While `irt dev` runs in the project, `irt rooms` works on its rooms
through the [HTTP API](/docs/tools/dev-tools#http-api) it serves, and
says so on stderr, which keeps piped output clean:

```text
using irt dev on :7350 (--remote for the deployed project)
```

| Flag | Default | Meaning |
|---|---|---|
| `--remote` | off | Work on the deployed project's rooms, even while `irt dev` runs |
| `--local` | off | Work on `irt dev`'s rooms, without the line on stderr; fails when `irt dev` isn't running in the project |

With neither, `irt rooms` picks a side each time it runs, so a script
that means local rooms passes `--local`, which fails rather than reach
the deployed project, and one that means deployed rooms passes
`--remote`.

`irt dev` leaves its address in `.irt/dev` beside `irt.config.ts` while
it runs, so any directory of the project finds it, and `irt rooms`
checks that this project's `irt dev` answers there before using it.
When `.irt/dev` names an `irt dev` that doesn't answer and its process
is still running, as while it restarts its room host, `irt rooms` fails
rather than reach the deployed project:

```text
irt: irt dev (pid 41230) isn't answering at http://127.0.0.1:7350; try again, or add --remote for the deployed project
```

When that process is gone, as after `irt dev` was killed outright,
`irt rooms` says so on stderr and goes to the deployed project:

```text
irt dev isn't running; using the deployed project
```

With `--project` naming a project other than `irt dev`'s, the rooms are
the deployed ones, and stderr says that too. `list`, `show`, `profile`, `send` and
`fetch` work on `irt dev`'s rooms. `create` and `delete` fail rather
than change the deployed project: under `irt dev` a room is created when
a client first connects to it. Add `--remote` to create or delete a
deployed room.

The deployed project's rooms need a login, so without one `irt rooms`
says:

```text
irt: not logged in: run `irt login`, or start `irt dev` to use local rooms
```

A project that was never deployed has no rooms. `list` says so and
exits 0, as for an empty list; the commands that act on a room fail
saying so, rather than that the room wasn't found.

`profile` prints an active room's tick profile over the last second, as
its room host measured it: the ticks a second it ran against its tick
rate and, for a deployed room, the share of a core it used, which
`irt dev` doesn't measure; then per phase, such as `stepper`, `onTick`,
`interest` and `flush`, how many ran and their p50, p95 and max in
milliseconds, then a `last runs:` line with how long `onCreate()`,
`onWake()` and `onHibernate()` took when each last ran, for those that
have. It doesn't wake a hibernated room.

`profile --record` records an `irt dev` room's profile until you press
Ctrl-C, then prints each phase over the whole recording, with its total,
and the `last runs:` line; see
[Recording a profile](/docs/tools/dev-tools#recording-a-profile). It
doesn't wake a hibernated room, and the recording goes on through the
room's hibernations. A second Ctrl-C while the profile is fetched is
ignored, so the profile isn't lost. It fails with `--remote`, since
deployed rooms aren't recorded, when the room is already recording,
and when the recording ends before you stop it, as when a change to
room code restarts `irt dev`'s room host. `profile --stop` stops a
recording started anywhere, such as in the inspector or by a
`--record` that was killed, and prints it:

```text
$ irt rooms profile forest-7 --record
recording since 2026-12-10T12:00:00.000Z; press Ctrl-C to stop and print the profile
^C
recorded 31.0 s from 2026-12-10T12:00:00.000Z, in milliseconds:
tick               620 × p50 0.39  p95 1.12  max 3.8  total 301.7
onMessage           48 × p50 0.05  p95 0.11  max 0.2  total 2.9
```

`list` prints each room's ID, status, players and [room type](#room-types). It lists only active
rooms, so a room that emptied and hibernated drops out of it until it
wakes; use `--all` to list every room the project keeps, with
hibernated ones shown as `hibernated`, and without their type unless
they sleep. A room that sleeps with its connections held, after
[`room.hibernate({ keepConnections: true })`](/docs/room/guides/hibernation#sleeping-rooms),
is `hibernated` with those connections as `players held`. `--public` lists only public
rooms. `show` prints one room's status, players, type, build, size,
its `maxPlayers`, the retention it's kept for and its room
state size as last saved to object storage, which for a running room
trails by up to 30 seconds: the room state the limit counts, and apart
from it the changes saved since. Under `irt dev` it's the size as last
stored locally, which is current. For an active deployed room it also
prints the ticks a second it ran against its tick rate, and its CPU.
When the live build's last crash in the past hour was this room's,
`show` says the room is failing and prints the crash; under `irt dev`
it doesn't look for crashes, which `irt dev` prints as they happen.
Under `irt dev`, `show` also prints the room's
[alarms](/docs/room/room/alarms), the running room's or, for a
hibernated room, those in its room state as last saved: how many and
how far away the next is, then each one's name, time and distance,
earliest first, `(unnamed)` being the alarm set without a name:

```text
alarms: 2, the next in 4m 12s
  (unnamed)   2026-12-10T12:04:12.000Z  in 4m 12s
  season-end  2026-12-31T00:00:00.000Z  in 20d 11h
```

`create --type` sets the new room's
[room type](#room-types), default `default`. `create --retention` gives the room a
retention of its own, such as `forever` or `30d`, which wins over the
project's `rooms.retention`; see [Retention](/docs/room/guides/hibernation#retention).
`fetch` sends a request to the room's
[`fetch()`](/docs/room/one-page#requests-from-your-backend) at `path`, below
`/fetch`, such as `/scores?top=10`, and prints the response's body. It's
a `GET`, or a `POST` with `--data`; `--method` picks another. `--data` is
sent as `application/json` when it parses as JSON, else as `text/plain`.
A response with a status of 400 or more fails, printing the status and
body. `send` sends a
[lobby or party](/docs/room/guides/lobbies) a
message, which it sends on to every connection; a room with room code
refuses it, so send it a request instead. Both wake a hibernated
room.

## `irt secrets`

```sh
irt secrets list
irt secrets set <name> <value>
irt secrets unset <name>
```

Secrets reach room code as `env` on every hook's context, such as
`onJoin(connection, { room, env })`, and as `process.env`; see
[Runtime](/docs/room/one-page#runtime). A room host reads them when it starts, so a changed
secret reaches rooms on room hosts started after the change: `irt deploy`
starts new ones for the new build, and rooms move to them as the
project's `rooms.buildUpdate` setting says. Their values are never shown again
after they are set; `list` shows names only. Names are 1 to 64 letters,
digits and underscores; `PATH`, `NODE_OPTIONS`, `HTTPS_PROXY`,
`NODE_USE_ENV_PROXY` and names starting with `IRT_` are reserved for
IRT.

## `irt bans`

```sh
irt bans list
irt bans add <player> [--reason <text>] [--for <30m|12h|7d>]
irt bans remove <player>
```

`add` bans a player from every room of the project, permanently or for
`--for` minutes, hours or days. Their connections close with 4013 within
a few seconds. See [Moderation](/docs/hosting/moderation).

## `irt leaderboards`

```sh
irt leaderboards top <name> [--period <all|day|week|month>] [--limit <n>]
irt leaderboards delete <name> <player>
```

`top` prints a leaderboard's best entries in a period, default `all`,
one per line: rank, player ID, score and `meta`, at most `--limit`,
1 to 100, default 20. `delete` deletes the player's entry in every
period the board keeps, such as a score a test against the deployed
project left, and deletes nothing else of theirs. Both run as the
server, so they reach a board clients can't read. See
[Player data, collections and leaderboards](/docs/room/guides/player-data).

## `irt projects`

```sh
irt projects list
irt projects create <slug> [name]
irt projects delete <slug> --yes
```

`list` prints a `slug` and `name` header, then each project of your
account under it:

```text
slug        name
demo        Demo
space-race  Space Race
```

The slug is what `irt.config.ts`, `--project` and the project's URLs
use; the name is only for display.

`create` is refused when your account already has as many projects as
its plan allows, 2 on Hobby; delete one or move to a plan that allows
more, as [Plans](/docs/hosting/plans) describes:

```text
irt: the Hobby plan allows 2 projects; delete one, or move to Indie, which allows 8: https://irt.io/docs/hosting/plans; `irt projects list` shows yours, and `irt projects delete <slug> --yes` deletes one
```

Deleting a project stops its site and rooms for good. Its slug is never
reused, not even by you, so `delete` asks for `--yes`.

## `irt api-keys`

```sh
irt api-keys list
irt api-keys create <name>
irt api-keys delete <id>
```

API keys act for one project, for backends and CI. `create` prints the
key once; it can't be shown again. `list` shows each key's ID, name and
first characters.

## `irt signing-keys`

```sh
irt signing-keys list
irt signing-keys create
irt signing-keys delete <id>
```

Signing keys sign [player tokens](/docs/http/player-tokens). `create` prints
the new key's ID and its secret once; it can't be shown again, so store
it on your backend. `list` shows each key's ID and when it was created.
A project has at most 5. Deleting a key stops the player tokens it
signed from connecting; to rotate, create a new key, move your backend
to it, then delete the old one. These commands need `irt login`: an API
key can't manage signing keys.

## `irt webhooks`

```sh
irt webhooks show
irt webhooks set <url>
irt webhooks unset
irt webhooks rotate-secret
```

`set` and `unset` change the project's `webhookUrl`, where
[webhook](/docs/http/webhooks) events go. `rotate-secret` makes a new signing
secret and prints it once; it signs every event from then on, so update
your backend straight away. Events are sent only once the project has
both a URL and a secret. These commands need `irt login`: an API key
can't change where events go.

## `irt whoami`, `irt status` and `irt usage`

```sh
irt whoami
irt status
irt usage [--from 2026-11-01] [--to 2026-11-30]
```

`whoami` shows the user, account and credit balance the login acts for.
`status` shows the project, its live build with its room types, the latest build that was
[rolled back](/docs/hosting/builds#automatic-rollback) for crash-looping and
why, and whether that rollback was undone, the live build's crashes in the last hour with the last one's
message, and its active rooms and players. `usage` prints room-hours by room size, traffic,
build-minutes and cost by day, and the total; dates are UTC and inclusive,
and default to the last 30 days.

## `irt settings`

```sh
irt settings
```

Prints the project's settings as they are now, one per line, such as
`voice.enabled  true`: those its live build's `irt.config.ts` declares,
those set in the dashboard or the HTTP API, and the defaults for the
rest. The names are those of [Settings](#settings). `rooms.retention`
is the project's default: a room type's own `retention`, which `irt
status` lists, wins over it, and `irt rooms show <id>` prints the one a
room is kept for.

## `irt stats`

```sh
irt stats [--from 2026-11-03T00:00:00Z] [--to 2026-11-04T00:00:00Z]
irt stats --build <id> [--from <time>] [--to <time>]
```

Prints each build's peak players and rooms, reconnects and crashes,
with the last crash's time and message, and the errors, ticks, average
and longest tick, share of their ticks run and CPU against their
reservation that its rooms report, over a range
of at most 14 days, by default the last 24 hours. With `--build`, it
prints that build's numbers minute by minute, over at most 24 hours, by
default the last hour. Times are RFC 3339, in UTC. These are the
numbers of [Stats and usage alerts](/docs/hosting/stats). Tick cost there is per
build; per room and per hook it's only in the `irt dev`
inspector; see [Dev tools](/docs/tools/dev-tools#inspector).

## `irt builds [logs <id>]`

```sh
irt builds
irt builds logs 0193f4b8-1a2c-7e44-8f03-6b9d2c7e4a90
```

With a GitHub repository linked in the dashboard's Builds tab, each
push to its branch starts a build job: one attempt to build that commit.
A job that succeeds makes a build and makes it live, unless a job for a
newer push made its build live first. Jobs are charged by the
build-minute from your account's credit; `irt deploy` stays free. `irt builds`
lists the project's last 50 jobs, newest first: each job's ID, short
commit SHA, branch, state, how long it ran, what it cost, its
[tests](/docs/hosting/builds#tests) when it ran them, and the commit's
message. A job is `queued`, `running`, `succeeded`, `failed` or
`cancelled`, and its time and cost show once it ends:

```text
0193f4c2-7d1e-7b3a-9c41-2f6e8d0a5b17  f00dfac  main  running  -  -  Add a lobby
0193f4b8-1a2c-7e44-8f03-6b9d2c7e4a90  a1b2c3d  main  succeeded  1m 35s  $0.0079  Faster trees
```

`irt builds logs <id>` prints a job's log, each line with its time and
the step that wrote it, and keeps printing while the job is queued or
running, asking for new lines every 2 seconds. When the job ends, it
says how, and exits with 1 if the job failed or was cancelled:

```text
2026-11-04T10:00:03Z install added 212 packages
2026-11-04T10:01:05Z build built in 3.1s
build job 0193f4b8-1a2c-7e44-8f03-6b9d2c7e4a90 succeeded; its build 0193f4b9-0c4d-7a21-9e3f-5b8c1d2e7f60 is live
```

A job's log is kept up to 5 MB, and the CLI says when later lines were
left out. Secret build variables show as `***` in it.

## `irt skill install [--dir <path>] [--force]`

```sh
irt skill install
```

Writes the IRT skill for coding agents, the integration rules, common
mistakes and which `irt` commands to run, to `.claude/skills/irt/SKILL.md`
in the project: the nearest directory with `irt.config.ts`, or the
current one. Claude Code loads it when it works on the project. `--dir`
writes `SKILL.md` into that directory instead, such as
`~/.claude/skills/irt` for every project.

A file that's already the same is left alone. One that differs, because
you edited it or an older CLI wrote it, isn't replaced unless you pass
`--force`. The skill points agents to
[Building with a coding agent](/docs/guides/agents).

## `irt mcp [--allow-writes]`

```sh
claude mcp add irt -- npx -y @irtio/cli mcp
```

Runs an MCP server on stdio for coding agents, with tools that search
and read the IRT docs and read the project's status, builds, rooms, room
state, logs, usage and bans with your login. `--allow-writes` adds tools
that create and delete rooms, send rooms messages, make builds live and
ban players. See [MCP server](/docs/tools/mcp) for setup in other
clients and the full tool list.

## Without the CLI

Everything the CLI does goes through the [HTTP API](/docs/http), so a
CI pipeline can upload builds and make them live with an API key.
