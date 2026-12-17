# @irtio/client

The client SDK for [IRT](https://irt.io) games: connect to rooms, sync entities, call the room,
predict and interpolate, with voice chat and a UI kit as subpaths.

The full guide is at [irt.io/docs/client](https://irt.io/docs/client).

## Install

```sh
npm install @irtio/client
```

A page can also import it from `https://irt.io/client/5.js` with no build step.

## Use

```ts
import { connect } from "@irtio/client";
import { schema } from "./schema.js";

const room = await connect("main", { schema });
console.log("joined as", room.player);
```

## License

MIT
