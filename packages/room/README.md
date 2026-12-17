# @irtio/room

The SDK for [IRT](https://irt.io) room code, `defineRoom()` and the schema, and the room host that
runs it under `irt dev`, in tests and when self-hosting.

The full guide is at [irt.io/docs/room](https://irt.io/docs/room).

## Install

```sh
npm install @irtio/room
```

## Use

```ts
import { defineRoom } from "@irtio/room";
import { Player, schema } from "./schema.js";

export default defineRoom({
  schema,
  onJoin(connection, { room }) {
    room.entities.create(Player, { player: connection.player, x: 0, y: 0 });
  },
});
```

`irt dev` from [`@irtio/cli`](https://www.npmjs.com/package/@irtio/cli) runs it locally, and
`irt deploy` hosts it on IRT.

## License

MIT
