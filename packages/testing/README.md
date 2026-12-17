# @irtio/testing

Tests for [IRT](https://irt.io) rooms: rooms run in process with real clients, a controlled clock
and simulated networks, and `@irtio/testing/simulate` drives scripted players against a room and
checks invariants every tick.

The full guide is at [irt.io/docs/tools/testing](https://irt.io/docs/tools/testing), and
simulation's at [irt.io/docs/tools/simulate](https://irt.io/docs/tools/simulate).

## Install

```sh
npm install -D @irtio/testing vitest
```

## Use

With Vitest, or Node's `node:test`:

```ts
import { testRoom } from "@irtio/testing";
import { expect, it } from "vitest";
import room from "../src/room.js";

it("lets a player join", async () => {
  const t = testRoom(room);
  await t.connect({ player: "alice" });
  expect(t.live.presence.size).toBe(1);
});
```

## License

MIT
