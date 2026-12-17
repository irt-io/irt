/** A room URL taken apart: where its router's HTTP endpoints are, and its project and room ID. */
export interface RoomAddress {
  /** The room URL, normalised to http: or https:. */
  url: string;
  /** The room's project URL, ending in a slash. */
  project: string;
  /** The router's base URL over HTTP(S), with no trailing slash; its client endpoints are under `/v1/`. */
  base: string;
  slug: string;
  room: string;
}

/** The project URL, ending in a slash. Throws a TypeError for one that isn't an absolute URL. */
export function projectUrl(project: string | URL): URL {
  if (!(project instanceof URL) && !URL.canParse(project)) {
    throw new TypeError(`${String(project)} isn't a project URL: pass the whole URL, such as https://rooms.irt.io/my-game/`);
  }
  const url = new URL(project);
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return httpUrl(url);
}

/**
 * Takes a room URL apart. Throws a TypeError for one that isn't an absolute URL and for one
 * whose path doesn't end in a project slug and a room ID.
 */
export function resolveRoom(input: string | URL): RoomAddress {
  if (!(input instanceof URL) && !URL.canParse(input)) {
    throw new TypeError(`${String(input)} isn't a room URL: pass the whole URL, such as https://rooms.irt.io/my-game/forest-7`);
  }
  const url = httpUrl(new URL(input));
  const parts = url.pathname.split("/");
  const room = decodeURIComponent(parts.pop() ?? "");
  const slug = decodeURIComponent(parts.pop() ?? "");
  if (!room || !slug) throw new TypeError(`${url.href} isn't a room URL: its path must end in a project and a room ID, such as https://rooms.irt.io/my-game/forest-7`);
  const prefix = parts.join("/");
  return {
    url: url.href,
    project: `${url.origin}${prefix}/${encodeURIComponent(slug)}/`,
    base: `${url.origin}${prefix}`,
    slug,
    room,
  };
}

/** The slug of a project URL and its router's base URL, as `resolveRoom` gives them. */
export function resolveProject(project: string | URL): { project: string; base: string; slug: string } {
  const url = projectUrl(project);
  const parts = url.pathname.split("/");
  parts.pop();
  const slug = decodeURIComponent(parts.pop() ?? "");
  if (!slug) throw new TypeError(`${url.href} isn't a project URL: its path must end in a project, such as https://rooms.irt.io/my-game/`);
  return { project: url.href, base: `${url.origin}${parts.join("/")}`, slug };
}

/** The URL of room `id` in a project. */
export function roomUrl(project: string, id: string): string {
  return new URL(encodeURIComponent(id), project).href;
}

/** A room or project URL with ws: and wss: as http: and https:, so both forms name the same room. */
function httpUrl(url: URL): URL {
  const out = url.protocol === "ws:" || url.protocol === "wss:" ? new URL(url.href.replace(/^ws/, "http")) : new URL(url);
  if (out.protocol !== "http:" && out.protocol !== "https:") throw new TypeError(`${url.href} isn't an http(s) or ws(s) URL`);
  out.search = "";
  out.hash = "";
  return out;
}

/**
 * The room URL with its origin replaced by `connect`, where a router said the room is, or
 * undefined when `connect` isn't the room URL's host or one under it: a router names only its
 * own regions and routers, such as `usw.rooms.irt.io` or `r2.usw.rooms.irt.io` for
 * `rooms.irt.io`.
 */
export function movedUrl(roomUrl: string, connect: string): string | undefined {
  let room: URL;
  let target: URL;
  try {
    room = new URL(roomUrl);
    target = new URL(connect);
  } catch {
    return undefined;
  }
  const under = target.hostname === room.hostname || target.hostname.endsWith(`.${room.hostname}`);
  if (!under || (target.protocol !== "https:" && target.protocol !== "wss:" && target.protocol !== room.protocol)) return undefined;
  room.protocol = target.protocol === "wss:" ? "https:" : target.protocol;
  room.host = target.host;
  return room.toString();
}

/** How long a client waits for the room resolver before dialling the room URL itself. */
const RESOLVE_TIMEOUT = 5000;

/**
 * Where to dial a room: the address the room URL's resolver answers, such as
 * `https://usw.rooms.irt.io/my-game/abc` for `https://rooms.irt.io/my-game/abc`, or the room URL
 * itself when its host answers no such thing, as a router on its own, `irt dev` and a self-hosted
 * room host don't.
 */
export async function resolveConnect(roomUrl: string, fetchFn: typeof fetch = (...args) => fetch(...args)): Promise<string> {
  try {
    const res = await fetchFn(roomUrl, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(RESOLVE_TIMEOUT),
    });
    if (!res.ok || !res.headers.get("content-type")?.includes("json")) return roomUrl;
    const body = (await res.json()) as { connect?: unknown };
    return (typeof body.connect === "string" && movedUrl(roomUrl, body.connect)) || roomUrl;
  } catch {
    return roomUrl;
  }
}

/**
 * Whether a URL is on a development host: loopback, or a name under .localhost or .test, as
 * `irt dev` and @irtio/testing's rooms are. Checks only for development run there.
 * @internal
 */
export function developmentHost(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost") || host.endsWith(".test");
}
