# @irtio/cli

The `irt` command for [IRT](https://irt.io): scaffold a project, run its rooms and site locally,
simulate players, and build and deploy it.

The full guide is at [irt.io/docs/tools/cli](https://irt.io/docs/tools/cli).

## Install

The CLI needs Node 24 or later.

```sh
npm install -g @irtio/cli
```

Or run it without installing, as `npx @irtio/cli <command>`.

## Use

```sh
irt init my-game
cd my-game && npm install
irt dev
```

`irt help` lists every command, and `irt help <command>` one command's flags.

## License

MIT
