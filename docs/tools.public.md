---
title: Tools
description: The irt CLI, the dev tools, the testing library, player simulation, the MCP server, playtests with a coding agent and the self-hosted room host.
section: Tools
order: 0
---

These are the tools for building, testing and running a project: the `irt` CLI that runs it locally and deploys it, the inspector and profiler `irt dev` serves, the testing and simulation that check rooms before they ship, playtests in which a coding agent plays beside you, and the room host for running a build on your own machine.

## Pages

[Deploying with the CLI](/docs/tools/cli)
: Take a project from login to live with `irt login`, `init`, `dev`, `test`, `build`, `deploy` and `logs`.

[Dev tools](/docs/tools/dev-tools)
: The `irt dev` inspector, the per-room tick profiler, and simulated latency, jitter and loss.

[`@irtio/testing`](/docs/tools/testing)
: Reference for the library that runs rooms in process with test clients and a controlled clock.

[Simulating players](/docs/tools/simulate)
: Run the room locally with dozens of scripted players and check invariants every tick.

[MCP server](/docs/tools/mcp)
: Give a coding agent the docs and read access to your project with `irt mcp`.

[Playtests](/docs/tools/playtest)
: Have a coding agent play the game beside you, through its own page, with commands, reflexes and voice chat.

[Self-hosting](/docs/tools/self-hosting)
: Run a build on your own machine with the open-source room host.
