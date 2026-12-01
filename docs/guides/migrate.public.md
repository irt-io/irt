---
title: Migrating to IRT
description: Port a game from Colyseus, Playroom Kit or Socket.IO to IRT rooms, each with a concept map, a game ported side by side and a checklist that ends in tests.
section: Guides
order: 8
---

Each guide ports a small game from another framework to IRT, side by side. It maps the framework's concepts to IRT's, says what has no equivalent, and ends in a checklist whose last step is a test suite for the ported room.

## Pages

[Migrating from Colyseus](/docs/guides/migrate/colyseus)
: Port a Colyseus 0.16 project, whose rooms and state sync have the same shape as IRT's.

[Migrating from Playroom Kit](/docs/guides/migrate/playroom)
: Move host-player logic and client-written state into a room.

[Migrating from Socket.IO](/docs/guides/migrate/socket-io)
: Port a Socket.IO 4 game server to rooms.
