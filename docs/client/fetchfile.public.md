---
title: "fetchFile() function"
description: The fetchFile() function downloads an entry's file through a URL room code handed out, and checks it against the file's size and SHA-256.
section: Client API
order: 1
api: Client API
kind: function
since: "5.0"
---

The **`fetchFile()`** function downloads an entry's file straight from storage, through a URL room code got with the file's `url()` and sent to the player, and resolves with its bytes once they match the file's size and SHA-256.

## Syntax

```ts nocheck
fetchFile(url, file)
fetchFile(url, file, options)
```

### Parameters

`url`
: A string or `URL`: the file's URL, as the room sent it.

`file`
: An object with these properties, such as the whole object `url()` resolved with:

  `size`
  : A number: the file's size in bytes.

  `sha256`
  : A string: the file's SHA-256 in lowercase hex.

`options` Optional
: An object with this property:

  `signal`
  : An `AbortSignal` that aborts the download.

### Return value

A `Promise` that resolves with the file as a `Uint8Array`.

### Exceptions

[`DataError`](/docs/client/errors#data-calls)
: Rejects with this, code `E_NOT_FOUND`, once the file is gone, an hour after its entry replaced or dropped it; and code `E_UNAVAILABLE` when the download fails or is aborted, the URL has expired, or the bytes don't match `size` and `sha256`.

## Description

A URL is a bearer link: anyone holding it can read the file until it expires, at most 10 minutes after the room asked for it. The room decides who gets one, and a player who joins or reconnects after it expires needs a fresh one; ask the room again after `E_UNAVAILABLE`. The download doesn't go through the room or count against the player's data calls. [Handing a file to players](/docs/room/guides/player-data#handing-a-file-to-players) covers the room's side.

## Examples

### Loading a level's map

The room sends each player the map's URL when they join, and the client downloads and draws it.

```ts nocheck
// map.ts
import { connect, fetchFile } from "@irtio/client";

const room = await connect("https://rooms.irt.io/my-game/castle");
room.addEventListener("message", async ({ data: m }) => {
  if (m.type !== "map") return;
  drawMap(await fetchFile(m.file.url, m.file));
});
```
