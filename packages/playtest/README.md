# @irtio/playtest

Playtests for [IRT](https://irt.io) games: a coding agent plays your game beside you, as a real
player in the game's own page, in a Chromium it drives, with commands, reflexes, screenshots and
voice chat.

The full guide is at [irt.io/docs/tools/playtest](https://irt.io/docs/tools/playtest).

## Install

```sh
npm install -D @irtio/playtest playwright
npx playwright install chromium
```

Playwright is a peer dependency. To use a Chromium or Chrome you already have instead of
Playwright's, pass its path after `mcp` or `serve` with `--chromium <path>`, or set
`IRT_PLAYTEST_CHROMIUM`.

## Run

From the project directory, the one with `irt.config.ts`, while `irt dev` runs:

```sh
# As an MCP server, for Claude Code and other MCP clients
claude mcp add irt-playtest -- npx -y @irtio/playtest mcp

# Or as a local server, for an agent already running or a script
npx @irtio/playtest serve
npx @irtio/playtest call play_join '{"url":"/"}'
```

`npx @irtio/playtest call` with no tool lists the tools and how to use them.

## License

MIT
