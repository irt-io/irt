---
title: Overview
description: What IRT is, from a web page that connects to a room URL to the room code, site, voice and backend APIs a game grows into.
section: Guides
order: 1
---

IRT hosts the multiplayer side of web games. Every room has a URL,
`https://rooms.irt.io/<project>/<room ID>`, and a web page joins it with
one module script:

```html
<!doctype html>
<meta charset="utf-8">
<meta name="irt-project" content="https://rooms.irt.io/dots/">
<title>Hello</title>
<script type="module">
  import { connect } from "https://irt.io/client/5.js";

  const room = await connect("lobby");
  room.addEventListener("message", (e) => console.log(e.from, e.data));
  room.send({ hello: "everyone" });
</script>
```

The page can be served from anywhere, and needs no install or build. A
new project's rooms run no code of yours: they pass messages between
the players in them and keep presence, who's there. When the game needs
rules, you add room code, and IRT runs it, saves its state, serves your
site, carries voice between players and gives your backend, if you have
one, an API and webhooks. [Start with a script tag](/docs/guides/script-tag)
builds a first game this way.

IRT is invite-only: [request an invite](/request-invite) to create a
project.

## What IRT runs for a project

**Rooms.** A room is one running game instance, addressed by its room
URL. Your room code runs in a room host, a Node process isolated from
other accounts' rooms. A room host runs many rooms of the same build,
and each room starts, hibernates and stops on its own.

**State sync.** Rooms declare typed entities. Changes go to clients as
binary deltas, encoded once per tick or, in a turn-based room without
ticks, as soon as something changes, and interest keys decide which
entities each connection sees, so a voxel world or a map with many NPCs
sends each player only what is near them.

**Sites.** A build can include your web client. It's served from
`<project>.irt-serve.com` and goes live together with the room code it
was built against.

**Voice.** Rooms can get a voice server. Who hears whom comes from the
room: by default each listener hears the closest speakers it can see.

**Prediction.** The client SDK includes a prediction library built around
a step function shared with the room, for games that need responsive
movement, such as shooters.

## How the parts connect

```text
page ── WebTransport or WebSocket ──> https://rooms.irt.io/<project>/<room ID>
  │                                          │
  │                                   router ──> your room
  │                                                    │
  └── served from anywhere                room state in object storage
```

Each part of the diagram does one job:

- Every room has a URL, `https://rooms.irt.io/<project>/<room ID>`, and
  clients connect to it. A page declares its project's URL with a meta
  tag, `<meta name="irt-project" content="https://rooms.irt.io/<project>/">`,
  and connects to rooms by ID relative to it. WebTransport is tried
  first, with WebSocket as the fallback.
- The router behind that URL authenticates the connection with a player
  token, or as a guest when the project allows guests, and forwards it
  to the room host that runs the room. Client code names only room URLs.
- The page can be served from anywhere: an IRT site on
  `<project>.irt-serve.com`, itch.io, GitHub Pages or your own domain.
  See [Hosting your page](/docs/hosting/pages).
- When the last connection closes, the room hibernates: its room state
  goes to object storage and it costs no room-hours. The next connection
  wakes it. See [How rooms hibernate and wake](/docs/room/guides/hibernation).
- Your backend, if you have one, creates and deletes rooms, sends
  messages into them and reads their state through the
  [HTTP API](/docs/http), and hears about them through
  [webhooks](/docs/http/webhooks).

Games with no backend are a first-class case: project settings let
clients join as guests, create rooms, join by code and list public rooms.

## What you use

| Tool | For |
|---|---|
| `https://irt.io/client/5.js` | Connecting any web page to rooms, with no install or build |
| The dashboard at `app.irt.io` | Projects, settings, keys, secrets, builds, rooms, logs, usage |
| The `irt` CLI | Room code: running rooms and the site locally, testing, deploying, logs |
| The HTTP API at `api.irt.io/v1` | Everything the dashboard does, for backends and CI |
| `@irtio/client/token` | Signing player tokens in your backend |
| `@irtio/testing` | Running rooms in process in tests, with fake clients and a controlled clock, and simulated players |

## Next

Where to go from here depends on what you're building:

- [Start with a script tag](/docs/guides/script-tag) is a multiplayer
  page in one HTML file, and the
  [Quickstart](/docs/guides/quickstart) grows it into a game with room
  code, tests and a deploy.
- [Concepts](/docs/guides/concepts) defines the words used everywhere in these
  docs.
- [Deploying with the CLI](/docs/tools/cli) walks through a project from login
  to live.
- [Limits](/docs/hosting/limits) lists the numbers rooms work within.
- [Self-hosting](/docs/tools/self-hosting) runs a build on your own machine
  with the open-source room host.
- [Building with a coding agent](/docs/guides/agents) is the whole
  integration on one page, for agents and people in a hurry.
- [Engines and frameworks](/docs/client/guides/engines) shows the client
  in [Phaser](/docs/client/guides/engines/phaser), [PixiJS](/docs/client/guides/engines/pixi),
  [Three.js](/docs/client/guides/engines/three), [Babylon.js](/docs/client/guides/engines/babylon)
  and [React](/docs/client/guides/engines/react).
- Coming from another framework? There are migration guides from
  [Colyseus](/docs/guides/migrate/colyseus), [Playroom Kit](/docs/guides/migrate/playroom)
  and [Socket.IO](/docs/guides/migrate/socket-io).
