---
title: "string() function"
description: The string() function declares a string field of at most a number of characters.
section: Room API
order: 1
api: Room API
kind: function
since: "5.0"
---

The **`string()`** function declares a `string` field of at most `max` characters, for [`entity()`](/docs/room/entity) or [`call()`](/docs/room/call).

## Syntax

```ts nocheck
string(max)
```

### Parameters

`max`
: The most characters, a whole number from 1 to 16,384, counted as `value.length` counts them, the way `<input maxlength>` does.

### Return value

A field declaration, typed `string`.

### Exceptions

`RangeError`
: Thrown if `max` isn't a whole number from 1 to 16,384.

## Description

A longer value is refused like any value over its field's limit: the room logs it and keeps the field's value, a client's write throws a `RangeError`, and a call arg fails the call's check. The 16 KB of UTF-8 every `string` field has still applies. The bound is part of the schema hash.

## Examples

### Bounding a player's chosen name

A name tag holds at most 16 characters, and the `rename` call takes the same bound, so a longer name fails the call's check before the handler runs.

```ts
// names.ts
import { call, defineCalls, defineRoom, defineSchema, entity, string } from "@irtio/room";

const Tag = entity("tag", { player: "string", text: string(16) }, { key: "player" });
const schema = defineSchema({ entities: [Tag], calls: defineCalls({ rename: call({ text: string(16) }) }) });

export default defineRoom({
  schema,
  calls: {
    rename({ text }, { room, connection }) {
      const tag = room.entities.get(Tag, connection.player) ?? room.entities.create(Tag, { player: connection.player });
      tag.text = text;
    },
  },
});
```

## See also

- [`entity()`](/docs/room/entity)
- [`json()`](/docs/room/json)
