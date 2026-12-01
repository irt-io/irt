# Contributing

Thanks for helping. Bug reports, docs fixes and pull requests are all
welcome.

## Before you start

For anything bigger than a small fix, open an issue first and say what
you'd like to change. Some parts of the protocol are shared with hosted
IRT, which isn't open source, so a change there may need work on our side
too.

## Pull requests

- Keep a pull request to one change, with tests that cover it.
- `npm run typecheck`, `npm test`, `cargo fmt --all --check`,
  `cargo clippy --workspace --all-targets -- -D warnings` and
  `cargo test --workspace` pass. CI runs them on every pull request.
- A change to how something behaves updates its page under [docs](docs).
- Sign off every commit (`git commit -s`), which certifies the
  [Developer Certificate of Origin](https://developercertificate.org/):
  that you wrote the change or have the right to contribute it under the
  MIT license.

### How a pull request lands

This repository is published from IRT's own repository, where hosted
IRT's tests run as well. Once a pull request is approved, we apply it
there as one commit with you as its author, and it arrives here with the
next sync. GitHub then shows the pull request as closed by that commit,
not merged; the commit, and the credit, are yours.

## Code style

- Comments explain what the code can't: why it is this way, a constraint
  from outside, or a trap for the next reader. Don't restate what the next
  line does.
- No commented-out code, and no `TODO` without a linked issue.
- Validate at boundaries such as network input and room code; inside,
  trust your own types.
- No abstraction with a single implementation unless it's a real
  boundary.
- Test behaviour through public interfaces, with names that say what
  happens.
- Formatting is the formatter's job: rustfmt with defaults, and the
  existing style in TypeScript.
