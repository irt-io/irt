import { readProblem } from "@irtio/protocol";
import { checkToken, tokenProblem } from "./data.js";
import { IrtError } from "./error.js";
import { movedUrl, resolveProject, roomUrl } from "./url.js";

/** How long a client waits for the nearest region before calling the project's host itself. */
const REGION_TIMEOUT = 5000;
/** `promise`, or a rejection with the signal's reason once it aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    promise.then(resolve, reject);
  });
}

async function fromFunction(token: () => string | Promise<string>): Promise<string> {
  let fresh: unknown;
  try {
    fresh = await token();
  } catch (e) {
    throw new Error(`the token function failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
  const why = tokenProblem(fresh);
  if (why) throw new Error(`the token function ${why}`);
  return fresh as string;
}

/** Each API base's nearest region, asked once a page. */
const regions = new Map<string, Promise<string>>();

/**
 * Where to send the client HTTP API: the nearest region's routers when the base is the room
 * resolver, rooms.irt.io, which answers `/v1/region`, else the base itself, as a router, `irt dev`
 * and a self-hosted room host are. Asked rather than followed as a redirect, since browsers drop
 * `Authorization` from a redirect to another origin.
 */
export function apiBase(base: string, fetchFn: typeof fetch = (...args) => fetch(...args)): Promise<string> {
  let found = regions.get(base);
  if (!found) {
    found = (async () => {
      try {
        const res = await fetchFn(`${base}/v1/region`, { signal: AbortSignal.timeout(REGION_TIMEOUT) });
        if (!res.ok || !res.headers.get("content-type")?.includes("json")) return base;
        const body = (await res.json()) as { connect?: unknown };
        const near = typeof body.connect === "string" ? movedUrl(`${base}/`, body.connect) : undefined;
        return near ? near.replace(/\/$/, "") : base;
      } catch {
        return base;
      }
    })();
    regions.set(base, found);
  }
  return found;
}

/** What every room-wide request takes, as `fetch` takes a `RequestInit`. */
export interface RoomsInit {
  /** A player token, or a function that returns one or a Promise of one; guests leave it out. */
  token?: string | (() => string | Promise<string>);
  /** Aborts the request, rejecting with an AbortError. */
  signal?: AbortSignal;
}

async function request<T>(
  target: string | URL,
  init: RoomsInit,
  method: string,
  path: (slug: string) => string,
  body?: (slug: string) => unknown,
): Promise<{ json: T; project: string }> {
  const { project, base, slug } = resolveProject(target);
  checkToken("the request", init.token);
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  const p = path(slug);
  let res: Response;
  try {
    const token = typeof init.token === "function" ? await untilAborted(fromFunction(init.token), init.signal) : init.token;
    if (token) headers.authorization = `Bearer ${token}`;
    res = await fetch(`${await untilAborted(apiBase(base), init.signal)}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body(slug)), signal: init.signal });
  } catch (e) {
    if (init.signal?.aborted) throw new IrtError(0, `${method} ${p} was aborted`, String(init.signal.reason ?? ""), "AbortError");
    throw new IrtError(0, `${method} ${p} failed: ${(e as Error).message}`);
  }
  const json: unknown = await res.json().catch(() => ({}));
  if (!res.ok) {
    const { code, detail } = readProblem(json);
    throw new IrtError(res.status, `${method} ${p} failed with ${res.status}: ${detail ?? code ?? "no details"}`);
  }
  return { json: json as T, project };
}

/** A room a room-wide request made or found: its ID, its URL and its join code, if it has one. */
export interface RoomRef {
  id: string;
  url: string;
  joinCode: string | null;
}

/**
 * Creates a room from the client, for games without a backend, of room `type`, else the build's
 * `default` type. `maxPlayers` caps its connections, from 1 to its size's connection limit; past
 * it, connecting closes with 4003. `code` is a join code of the game's own, refused with 409 when
 * a room has it.
 */
export async function createRoom(
  project: string | URL,
  init: RoomsInit & { id?: string; type?: string; public?: boolean; joinCode?: boolean; code?: string; meta?: unknown; maxPlayers?: number } = {},
): Promise<RoomRef> {
  const { json, project: url } = await request<{ id: string; joinCode: string | null }>(project, init, "POST", () => "/v1/rooms", (slug) => ({
    project: slug,
    id: init.id,
    type: init.type,
    public: init.public,
    joinCode: init.joinCode,
    code: init.code,
    meta: init.meta,
    maxPlayers: init.maxPlayers,
  }));
  return { id: json.id, url: roomUrl(url, json.id), joinCode: json.joinCode };
}

/**
 * Returns the URL of the room a join code names, in any case and with surrounding spaces
 * ignored. Rejects with a NotFoundError, status 404, when no room has the code.
 */
export async function joinByCode(project: string | URL, code: string, init: RoomsInit = {}): Promise<string> {
  const normal = code.trim().toUpperCase();
  const { json, project: url } = await request<{ room: string }>(project, init, "GET", (slug) => `/v1/codes/${encodeURIComponent(slug)}/${encodeURIComponent(normal)}`);
  return roomUrl(url, json.room);
}

/**
 * Joins any public room of room `type`, else `default`, with space, or a new one, for games
 * without a backend: the active public room with the most players under its connection limit or `maxPlayers` whose `meta` has every
 * top-level key and value of `meta`, else such a hibernated room, else a new public room with
 * `meta` and this call's `maxPlayers`. The room's slot is held for 10 seconds for this client to
 * connect. Needs `players.quickJoin`.
 */
export async function quickJoin(
  project: string | URL,
  init: RoomsInit & { type?: string; meta?: Record<string, unknown>; maxPlayers?: number } = {},
): Promise<RoomRef> {
  const { json, project: url } = await request<{ id: string; joinCode: string | null }>(project, init, "POST", () => "/v1/quick-join", (slug) => ({
    project: slug,
    type: init.type,
    meta: init.meta,
    maxPlayers: init.maxPlayers,
  }));
  return { id: json.id, url: roomUrl(url, json.id), joinCode: json.joinCode };
}

/** A room in the public list. `maxPlayers` is its own player limit, else its size's connection limit. */
export interface PublicRoom {
  id: string;
  url: string;
  type: string;
  players: number;
  maxPlayers: number;
  meta: unknown;
}

/** Lists the project's active public rooms, of room `type` when given. */
export async function listPublic(project: string | URL, init: RoomsInit & { type?: string } = {}): Promise<PublicRoom[]> {
  const type = init.type ? `&type=${encodeURIComponent(init.type)}` : "";
  const { json, project: url } = await request<{ rooms: Omit<PublicRoom, "url">[] }>(project, init, "GET", (slug) => `/v1/rooms/${encodeURIComponent(slug)}?public${type}`);
  return json.rooms.map((r) => ({ ...r, url: roomUrl(url, r.id) }));
}
