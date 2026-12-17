---
title: Vite and SvelteKit
description: Deploy a site built with Vite, or with SvelteKit's static adapter, with irt dev and irt deploy, with client-side routes, the project URL and Vitest beside the app's Vite.
section: Hosting
order: 4
---

A web client built with **Vite**, or with SvelteKit and its static
adapter, is a [site](/docs/hosting/sites) like any other: `irt dev`,
`irt build` and `irt deploy` run its build command and serve the files
it writes, and the site goes live with the room code it was built
against. This page covers what such a project sets in `irt.config.ts`
and the few things that differ from a page with no build step.

## Building a Vite app

Give the app's build a script of its own, and point `site.build` at it
and `site.dir` at Vite's output directory:

```json
{
  "scripts": {
    "build:web": "vite build",
    "test": "vitest run"
  }
}
```

```ts
// irt.config.ts
import { defineConfig } from "@irtio/cli/config";

export default defineConfig({
  project: "quilting",
  rooms: { default: "src/room.ts" },
  site: { dir: "dist", build: "npm run build:web", spa: true },
});
```

The room module and the schema module it shares with the app can live
in the app's `src/`: Vite bundles only what the page imports, and
`irt build` bundles the room from `rooms`. Vite's default `base`, `/`,
is right, since the site is served at the root of
`https://<project>.irt-serve.com`.

Vite's hashed file names change with every build, so a new page never
loads old scripts. Its hashes mix upper and lower case, though, which
the site doesn't take for a hash, so browsers check bundles for a new
version on every load.
To have them cached for a year, as the
[How files are served](/docs/hosting/sites#how-files-are-served)
section of Sites describes, make the hashes hex in `vite.config.ts`. Set `build.target` to
`"es2022"` as well: [`@irtio/physics`](/docs/room/guides/physics) loads
Rapier with a top-level `await`, which Vite 6 and earlier refuse to
build at their default target.

```ts nocheck
// vite.config.ts
import { defineConfig } from "vite";

export default defineConfig({
  build: { target: "es2022", rollupOptions: { output: { hashCharacters: "hex" } } },
});
```

`irt dev` runs `site.build` when it starts and again after each change,
then serves what it wrote; reload the page to see a change. See the
[`irt dev`](/docs/hosting/sites#irt-dev) section of Sites.

## Building a SvelteKit app

SvelteKit deploys as a single-page app with `@sveltejs/adapter-static`
and a fallback page. In `svelte.config.js`:

```js
import adapter from "@sveltejs/adapter-static";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";

export default {
  preprocess: vitePreprocess(),
  kit: { adapter: adapter({ fallback: "index.html" }) },
};
```

and turn server rendering off for every route, in
`src/routes/+layout.ts`:

```ts
export const ssr = false;
```

The adapter writes the app to `build/`, with `index.html` as the page
every route starts from:

```ts
// irt.config.ts
import { defineConfig } from "@irtio/cli/config";

export default defineConfig({
  project: "quilting",
  rooms: { default: "src/room.ts" },
  site: { dir: "build", build: "npm run build:web", spa: true },
});
```

with `"build:web": "vite build"` in `package.json`, as for a Vite app.
The room module and the schema can live in `src/` beside `src/routes/`,
as `src/room.ts` and `src/lib/schema.ts`.

`irt build` and `irt deploy` typecheck with `tsc --noEmit` and the
project's `tsconfig.json` before they build. SvelteKit's `tsconfig.json`
extends `.svelte-kit/tsconfig.json`, which `svelte-kit sync` writes, as
SvelteKit's `prepare` script does on `npm install`; `tsc` doesn't check
`.svelte` files, which `svelte-check` does.

## Client-side routes

An app with routes in the browser, such as `/game/QX7RT2`, has no file
for those paths. With `site.spa: true`, the site serves `/index.html`
for a path with no file extension that matches no file, so a link to a
route, or a reload on one, opens the app there. Without it, those paths
get the site's 404. `irt dev` serves the same fallback.

For SvelteKit, the fallback page has to be the `index.html` that
`site.spa` serves, so name it that in the adapter's `fallback`. An app
with one page and no routes doesn't need `spa`, but it does no harm.

## Project URL in a bundled app

Keep the project URL in one module, as the `web/project.js` that
`irt init` writes does: `irt dev`'s while the page is served from your
machine or your network, and the deployed project's otherwise.

```ts
// src/project.ts
// The project URL, which the game's room URLs go under: irt dev's while the page is served from
// this machine or the local network, the deployed project's otherwise.
const local = /^(localhost$|127\.|\[::1\]$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname);
export const PROJECT = local ? `http://${location.hostname}:7350/quilting/` : "https://rooms.irt.io/quilting/";
```

Build room URLs under it, such as `` connect(`${PROJECT}main`) ``, and
pass it to `createRoom()`, `joinByCode()` and `dataClient()`. It picks
by the page's host, not by how the app was built, so it covers the
built site under `irt dev`, the deployed site and Vite's own dev
server, `vite` or `vite dev`, alike. To use Vite's hot reload, keep
`irt dev` running on port 7350 for the rooms; its client HTTP API
answers pages on any origin.

Unlike the scaffold, which uses `location.origin` because `irt dev`
serves its page too, this example explicitly selects the room server's
port for Vite's separate dev server. If you pass `irt dev --port`,
change `7350` here to that port.

The module reads `location`, so import it where code runs in the
browser: in a component, or anywhere in a SvelteKit app with
`ssr = false`.

## Testing with Vitest

Room tests use [`@irtio/testing`](/docs/tools/testing), which works
with any Vitest version. Vitest reads the app's `vite.config.ts`, so
pick a Vitest that supports the app's Vite: Vitest 5, the version
`irt init` installs, needs Vite 6, 7 or 8, and Vitest 3 supports
Vite 5. In an app on Vite 5:

```sh
npm install -D vitest@3 @irtio/testing
```

Then `npm test` runs the room's tests beside the app's own. See
[Testing rooms](/docs/guides/testing).

## Common mistakes

- **A client-routed app without `site.spa: true`.** A link to a route,
  or a reload on one, gets the 404 page.
- **A SvelteKit fallback named anything but `index.html`.** `site.spa`
  serves `/index.html`, so a fallback such as `200.html` isn't served.
- **Pointing `site.build` at a script that runs `irt build` or
  `irt deploy`**, such as the `build` script `irt init` writes. Each
  runs `site.build` again. Run the app's build from a script of its
  own, such as `build:web`.
- **Hard-coding `irt dev`'s project URL.** The deployed site then
  connects to rooms on the player's own machine. Pick it by the page's
  host, as `src/project.ts` does.
- **Upgrading the app's Vite to fit the scaffold's Vitest.** Install a
  Vitest that supports the Vite the app has.

## See also

- [Sites](/docs/hosting/sites), for how the site is served
- [Hosting your page](/docs/hosting/pages), for the project URL
- [`irt.config.ts`](/docs/tools/cli#irtconfigts), for every `site` setting
- [SvelteKit's static adapter](https://svelte.dev/docs/kit/adapter-static)
