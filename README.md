# IRT

The open-source SDKs and room host for [IRT](https://irt.io), which hosts
the multiplayer side of web games. A web page joins a room by URL; when the
game needs rules, you add room code, and the room host runs it.

Everything here runs without IRT: the room host serves a build on your own
machine, and the client SDKs work against it as they do against hosted IRT.
See [Self-hosting](https://irt.io/docs/tools/self-hosting).

## Packages

| Package | |
| --- | --- |
| [`@irtio/client`](packages/client) | Connect to rooms, sync entities, predict and interpolate. |
| [`@irtio/room`](packages/room) | The SDK for room code, and the room host that runs it. |
| [`@irtio/cli`](packages/cli) | The `irt` command: scaffold, run, test, build and deploy. |
| [`@irtio/testing`](packages/testing) | Test rooms in process with fake clients and a controlled clock. |
| [`@irtio/physics`](packages/physics) | Rapier physics as a stepper, shared by rooms and client prediction. |
| [`@irtio/input`](packages/input) | Named actions and axes over keyboard, mouse, gamepad and touch, with a rebinding panel. |
| [`@irtio/playtest`](packages/playtest) | A coding agent plays your game alongside people, in a browser it drives. |
| [`@irtio/protocol`](packages/protocol) | Wire formats shared by rooms and clients. |

The native room core in [`crates/native-core`](crates/native-core) is Rust,
built to wasm and shipped in `@irtio/room`.

## Quick start

```sh
npx @irtio/cli init my-game
cd my-game
npm install
npx @irtio/cli dev
```

The [docs](https://irt.io/docs) cover the client, room code, the CLI and
self-hosting. Their source is the `*.public.md` files under [docs](docs).

## Building

Needs Node 24 or later and the Rust toolchain in
[rust-toolchain.toml](rust-toolchain.toml), with the
`wasm32-unknown-unknown` target. `@irtio/playtest`'s tests drive
Playwright's Chromium. On Linux x64, set
`ONNXRUNTIME_NODE_INSTALL_CUDA=skip` before `npm ci`: otherwise
onnxruntime-node tries to download CUDA binaries, and when that fails npm
leaves out `@irtio/playtest`'s speech engines, which its build needs.

```sh
npm ci
npx playwright install chromium
npm run build
npm test
cargo test --workspace
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports go through
[SECURITY.md](SECURITY.md), not issues.

## License

[MIT](LICENSE).
