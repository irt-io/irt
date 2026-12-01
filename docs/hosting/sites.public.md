---
title: Sites
description: How a build's web client is served from <project>.irt-serve.com and by irt dev, with the project URL in every page, 404 pages, caching, single-page app routes, cross-origin isolation and the reserved /api path.
section: Hosting
order: 3
---

A build can carry the project's **site**: its web client's static files.
The live build's site is served at `https://<slug>.irt-serve.com`, and
`irt dev` serves it locally the same way, so a client always finds the
room code it was built against.

## Adding a site

```ts
// irt.config.ts
import { defineConfig } from "@irtio/cli/config";

export default defineConfig({
  project: "space-race",
  rooms: { default: "src/room.ts" },
  site: { dir: "dist", build: "npm run build:web" },
});
```

`irt build`, `irt deploy` and `irt dev` run `site.build`, if given, from
the project's directory, then take every file under `site.dir`. Use any
bundler: Vite, esbuild, or none: the page `irt init` writes is a static
`index.html` with `site: { dir: "web" }` and no build. A project without
`site` deploys room code only.

## How files are served

A path is looked up the way GitHub Pages looks it up:

1. The file at the path. `/` and any path ending in `/` mean that
   directory's `index.html`.
2. A directory with an `index.html`: `/about` redirects with a 301 to
   `/about/`, which serves `/about/index.html`, so the page's relative
   links resolve inside the directory.
3. The path with `.html` added: `/about` serves `/about.html`.
4. In a single-page app, with `site.spa: true`, a path with no file
   extension serves `/index.html` with status 200, so client side routes
   such as `/rooms/forest-7` work.
5. Otherwise the site's `404.html` with status 404, or a plain 404 if
   the site has none.

- Only `GET` and `HEAD`; anything else is 405.
- Content types come from the extension: HTML, JavaScript, CSS, JSON,
  source maps, images, fonts, audio, video, `.wasm`, and `.glb` and
  `.gltf` models. Other files are `application/octet-stream`. Every
  response has `X-Content-Type-Options: nosniff`.
- HTML is served with `Cache-Control: no-cache`, so browsers check for a
  new version on every load. A file whose name has a content hash before
  its extension, 8 or more hex digits after a `.` or `-` as in
  `main.3f2a1b9c.js`, or esbuild's 8 capitals and digits after a `-` as
  in `main-K3QZ7XAB.js`, is served with
  `public, max-age=31536000, immutable`; everything else with
  `public, max-age=300`. Give bundles hashed file names, as most bundlers
  can, so a new build's HTML never loads an old build's scripts.
- When a build goes live, every edge server serves it within 10 seconds.

`irt-serve.com` is the user content domain: projects' files are never
served from `irt.io`. A site is served at its project's
`<project>.irt-serve.com` address only.

## Cookies and storage

Until `irt-serve.com` is on the Public Suffix List, browsers treat every
`*.irt-serve.com` project as one site for cookies: another project's
page can set a cookie that yours receives. Name your own cookies with the
`__Host-` prefix, which a sibling subdomain can't set. `localStorage` and
other storage are per origin, so they're your project's alone already.

## Project URL in every page

Every HTML file the site serves declares the project's URL, which
relative room URLs such as `connect("forest-7")` resolve against. A page
that doesn't declare one gets this tag at the end of its `<head>`, or at
the end of the file if it has no `</head>`:

```html
<meta name="irt-project" content="https://rooms.irt.io/space-race/">
```

A page that has its own `irt-project` tag in its `<head>` is served as
it is, so a page can point at another project. One the page puts in
`<body>` doesn't count: the added tag comes first, and the client reads
the first. The tag is added as the page is served, so HTML responses
have no `Content-Length`, and the file in the build is unchanged.

`irt dev` adds the same tag pointing at itself, so one page connects
locally and deployed with no code that checks where it runs; see
[`irt dev`](#irt-dev). A page hosted somewhere else writes the tag itself.

## Single-page apps

A single-page app routes in the browser, so its paths have no files:

```ts
// irt.config.ts
import { defineConfig } from "@irtio/cli/config";

export default defineConfig({
  project: "space-race",
  rooms: { default: "src/room.ts" },
  site: { dir: "dist", build: "npm run build:web", spa: true },
});
```

With `site.spa: true`, a path with no file extension that matches no
file, directory or `.html` page serves `/index.html`, so a link or
reload on `/rooms/forest-7` opens the app there. Missing files with an
extension, such as `/logo.png`, still get the 404. Without `spa`, a
mistyped path gets the 404 instead of the home page.

## Cross-origin isolation

`site.crossOriginIsolated: true` serves the site with

```text
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

which make the page cross-origin isolated. That's what
`SharedArrayBuffer`, Wasm threads and precise timers need, such as for a
physics engine running in workers. The cost: the page can then load a
cross-origin resource only if it opts in, with
`Cross-Origin-Resource-Policy: cross-origin` or CORS and a `crossorigin`
attribute. Fonts, images and scripts from a CDN that doesn't send those
headers stop loading, and so do iframes and popups from other origins.
Serve such files from the site itself, or leave the flag off.

`site.crossOriginIsolated: "credentialless"` sends
`Cross-Origin-Embedder-Policy: credentialless` instead, which isolates
the page too but lets it load cross-origin resources that don't opt in,
fetched without cookies. A browser that doesn't support
`credentialless` leaves the page unisolated, so check
`crossOriginIsolated` in the page before relying on it.

The setting is part of the build, so it changes when a build goes live and
rolls back with it.

## `/api` is reserved

`/api` and every path under it answer 404 with this
`application/problem+json` body, as the [HTTP API's errors](/docs/http#errors) are:

```json
{
  "type": "about:blank",
  "title": "Not Found",
  "status": 404,
  "detail": "No backend is deployed for this project",
  "code": "not_found"
}
```

whatever files the site has. The path is kept for backends hosted on the
site's own origin, so don't put site files under `/api/`; a file there is
never served.

## `irt dev`

`irt dev` serves the site and the local room host on one origin,
`http://127.0.0.1:7350` by default (`--port` changes it):

| Path | Serves |
|---|---|
| `/<project>/<room ID>`, as a WebSocket | The client protocol over WebSocket for that room, as on its deployed room URL; a plain request there gets the site |
| `/v1/rooms`, `/v1/codes/...` | The client HTTP API that `createRoom()`, `joinByCode()` and `listPublic()` use |
| `/api`, `/api/...` | 404, as deployed |
| anything else | The site, as deployed: directory indexes, `.html` pages, `404.html`, and the `index.html` fallback and COOP and COEP when the build asks for them |

Every page it serves declares the local project URL,
`http://127.0.0.1:7350/<project>/`, unless the page declares its own, as
the deployed site declares `https://rooms.irt.io/<project>/`. So
`connect("forest-7")` connects to the local room under `irt dev` and to
the deployed one on `irt-serve.com`, from the same page. `irt dev`
prints the project URL when it starts, and `irt deploy` prints the
deployed one. With `IRT_HOSTNAME=0.0.0.0`, the tag names this machine's
address on the network, so a page opened from a phone reaches it too.

Locally every response is `Cache-Control: no-store`, so a rebuild shows
on the next reload. `irt dev` reruns `site.build` and restarts the room
host when a project file changes; connected clients reconnect. Paths
under `/v1/` belong to the room host, so keep site files out of a `v1`
directory.

## Common mistakes

- **Hard-coding `http://127.0.0.1:7350` as the project URL.** The
  deployed site then can't connect. Leave the tag to `irt dev` and the
  site, and connect with relative room URLs.
- **Turning on `crossOriginIsolated` with assets on another origin.**
  They stop loading unless they send CORP or CORS headers.
- **Bundles without hashed names.** They're cached for 5 minutes, so a
  page can mix a new `index.html` with old scripts.
- **A single-page app without `site.spa: true`.** Its routes get the 404
  page when they're opened or reloaded.
- **Files under `/api/`.** They're never served.
- **Deploying the site separately from the room.** Sites deploy only with
  their build, which is what keeps clients and rooms on one schema; see
  [Builds and deploys](/docs/hosting/builds#schema-hash).
