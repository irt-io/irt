---
title: Migrating to IRT
description: Port a game from Colyseus, Playroom Kit, Socket.IO, raw WebSockets, a realtime database such as Firebase, PartyKit or Hathora to IRT rooms, with concept maps and checklists that end in tests.
section: Guides
order: 8
---

Each guide maps another framework's concepts to IRT's, says what has no equivalent, and ends in a checklist whose last step is a test suite for the ported room. The guides for Colyseus, Playroom Kit, Socket.IO, PartyKit and Hathora also port a small game side by side.

## Pages

[Migrating from Colyseus](/docs/guides/migrate/colyseus)
: Port a Colyseus 0.16 project, whose rooms and state sync have the same shape as IRT's.

[Migrating from Playroom Kit](/docs/guides/migrate/playroom)
: Move host-player logic and client-written state into a room.

[Migrating from Socket.IO](/docs/guides/migrate/socket-io)
: Port a Socket.IO 4 game server to rooms, or one on raw WebSockets with zones of its own.

[Migrating from a realtime database](/docs/guides/migrate/realtime-database)
: Turn a Firebase or Supabase game, whose clients write the database under security rules, into room code.

[Migrating from PartyKit](/docs/guides/migrate/partykit)
: Port a `Party.Server` and its PartySocket client, whose hosted platform shut down in October 2026, to a room.

[Migrating from Hathora](/docs/guides/migrate/hathora)
: Move a web game's server from Hathora's rooms, lobbies and processes, which it wound down in 2026, to room code.

