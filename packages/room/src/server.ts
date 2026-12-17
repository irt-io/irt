import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import { type WebSocket, WebSocketServer } from "ws";
import { DATA_STATUS, type DataReply, decodeReplayFile, DEFAULT_ROOM_TYPE, MAX_DATA_REQUEST, PROBLEM_TYPE, type ProjectSettings, problem, ROOM_STATE_LIMITS, type RoomSize } from "@irtio/protocol";
import { atomicWrite, diskFault, LocalData } from "./data.js";
import { Playbacks, RECORDED_TYPES, type InputRecording } from "./playback.js";
import { DiskStorage, type LiveKit, LocalError, LocalParent, type LocalParentOptions, localKey, localNetwork, localSigningKey, type RoomPath, type RoomStorage, type RoomSummary } from "./local.js";
import { ProfileRecording } from "./profile.js";
import { type Alarm, MAX_FETCH_BODY } from "./room.js";
import { type DeclaredKind, decodeDeclared, decodeRoomState, type RoomState } from "./store.js";
import { webhookSecret, Webhooks } from "./webhooks.js";

const INSPECTOR_PAGE = new URL("../inspector.html", import.meta.url);
/** A project slug as the control server allows one. */
const SLUG = "[a-z](?:[a-z0-9]|-(?=[a-z0-9])){2,39}";
/** A room URL's path: a project slug and a room ID. */
const ROOM_PATH = new RegExp(`^/(${SLUG})/([A-Za-z0-9_-]{1,64})$`);

const PROJECT_SLUG = new RegExp(`^${SLUG}$`);

export function isProjectSlug(s: string): boolean {
  return PROJECT_SLUG.test(s);
}

/** The room a room URL's path names, or undefined for any other path. */
export function roomPath(pathname: string): RoomPath | undefined {
  const m = ROOM_PATH.exec(pathname);
  return m ? { project: m[1]!, room: m[2]! } : undefined;
}

export interface LocalServer {
  /** The router address for client config, such as `http://127.0.0.1:7350`. */
  readonly url: string;
  /** The file holding the signing key the server generated, when it was given no signing keys. */
  readonly signingKeyFile?: string;
  readonly parent: LocalParent;
  /**
   * Stops taking connections, hibernates every room and closes, as a room host drains. Rooms
   * that haven't saved after `timeout` milliseconds are stopped without saving.
   */
  drain(timeout: number): Promise<void>;
  close(): Promise<void>;
}

export interface LocalServerOptions {
  /** Room state, join codes, player data and collections in `data.sqlite`, and, when no guest key is given, a generated guest key. */
  dataDir: string;
  port?: number;
  hostname?: string;
  /**
   * The address clients reach the server at, such as `https://game.example.com`, which public
   * files' `publicUrl`s are under. Without it, they're under the address the server listens
   * on, or this machine's network address when it listens on every interface.
   */
  publicUrl?: string;
  /** Verify player tokens. Without them, a signing key generated in `dataDir` does. */
  signingKeys?: readonly string[];
  /** Signs guest tokens. Without it, a key generated in `dataDir` does. */
  guestKey?: string;
  /** Serves a site's files outside `/v1/` as the sites Worker does, with irt.config.ts's `site` options. */
  site?: { dir: string; crossOriginIsolated?: boolean | "credentialless"; spa?: boolean };
  settings?: ProjectSettings;
  livekit?: LiveKit;
  /**
   * Serves the inspector under `/v1/dev/`: every room's connections, state, private state,
   * entities, recent messages and calls, and tick profile. Only for `irt dev`, since it shows
   * every player's private state to anyone who can reach the port.
   */
  inspector?: boolean;
  /**
   * The project whose rooms the server API's room routes serve under the inspector, at
   * `/v1/projects/{project}/rooms`; any project's when unset.
   */
  project?: string;
  /**
   * Sends the room and player events the room host sees to `url`, as webhooks, signed with
   * `secret`, else with a secret generated in `dataDir`.
   */
  webhook?: { url: string; secret?: string };
  /** How often, in milliseconds, the inspector saves each awake room's changed state on its own; `AUTOSAVE_INTERVAL` by default. */
  autosaveInterval?: number;
  /** How long, in milliseconds, a server API call waits for its room to wake and answer; `API_TIMEOUT` by default. */
  apiTimeout?: number;
  /** How long, in milliseconds, a connection may go unheard from before it's dropped; `SILENT_DROP` by default. */
  silentDrop?: number;
  /** Deletes every room in `dataDir` before serving, as `LocalParent.delete` does, keeping player data, global and player collections, replays, clips and keys. */
  reset?: boolean;
}

/**
 * Serves a room build to clients directly: the client protocol over WebSocket on room URL paths,
 * `/<project>/<room ID>`, the
 * client HTTP API with `/v1/data/{project}` and `/v1/guest`, `/healthz`, and room state and
 * player data in `dataDir`. For `irt dev` and self-hosting.
 */
export async function startLocalServer(opts: LocalServerOptions & Pick<LocalParentOptions, "room" | "rooms">): Promise<LocalServer> {
  const site = opts.site && siteHandler(opts.site);
  const guestKey = opts.guestKey ?? localKey(opts.dataDir);
  const generated = opts.signingKeys ? undefined : localSigningKey(opts.dataDir);
  // Known once the server listens, unless it's named.
  let filesOrigin = opts.publicUrl?.replace(/\/+$/, "") ?? "";
  const data = new LocalData({
    path: join(opts.dataDir, "data.sqlite"),
    files: join(opts.dataDir, "files"),
    publicFiles: () => `${filesOrigin}${PUBLIC_FILES}`,
  });
  const storage = new DiskStorage(opts.dataDir);
  const webhooks = opts.webhook && new Webhooks(opts.webhook.url, opts.webhook.secret ?? webhookSecret(opts.dataDir));
  // Set once the server listens, before any client can connect and so before nearly every event.
  let url = "";
  const parent = new LocalParent({
    data,
    room: opts.room,
    rooms: opts.rooms,
    storage,
    signingKeys: opts.signingKeys ?? [generated!.key],
    guestKey,
    settings: opts.settings,
    livekit: opts.livekit,
    trace: opts.inspector === true,
    events: webhooks && ((e) => webhooks.send(e, `${url}/${e.project}/${e.room}`)),
  });
  if (opts.reset) {
    let deleted = 0;
    for (const project of storage.projects()) for (const id of storage.rooms(project)) if (parent.delete(project, id)) deleted++;
    // What's left is a room's directory a crash left without its record, or a join code naming none.
    for (const dir of ["rooms", "codes"]) rmSync(join(opts.dataDir, dir), { recursive: true, force: true });
    const msg = `deleted ${deleted === 1 ? "1 room and its" : `${deleted} rooms and their`} room state and room-scoped entries; player data, global and player collections, replays and clips are kept`;
    console.log(JSON.stringify({ level: "info", msg }));
  }
  const playbacks = new Playbacks(parent);
  const api = new ServerApi(opts.apiTimeout ?? API_TIMEOUT);
  // The hash of each room's state when it was last saved on its own, so an unchanged room isn't saved again.
  const autosaved = new Map<string, string>();
  // Rooms whose last automatic save the disk refused, logged once until one is saved.
  const unsaved = new Set<string>();
  const autosave = opts.inspector
    ? setInterval(() => {
        const running = parent.runningRooms();
        const keys = new Set(running.map((r) => `${r.project}/${r.id}`));
        for (const k of unsaved) if (!keys.has(k)) unsaved.delete(k);
        for (const r of running) {
          if (r.status !== "active") continue;
          const state = parent.roomState(r.project, r.id);
          if (!state) continue;
          const hash = createHash("sha256").update(state.base);
          for (const batch of state.log) hash.update(batch);
          const digest = hash.digest("hex");
          const k = `${r.project}/${r.id}`;
          if (autosaved.get(k) === digest) continue;
          try {
            new SavedStates(opts.dataDir, { project: r.project, room: r.id }).add(state, true);
          } catch (e) {
            const fault = diskFault(e);
            if (!fault) throw e;
            if (!unsaved.has(k)) console.error(JSON.stringify({ level: "error", project: r.project, room: r.id, msg: `the automatic saved state wasn't kept: ${fault}` }));
            unsaved.add(k);
            continue;
          }
          unsaved.delete(k);
          autosaved.set(k, digest);
        }
      }, opts.autosaveInterval ?? AUTOSAVE_INTERVAL)
    : undefined;
  autosave?.unref();
  const sweep = () => {
    const running = new Set(parent.runningRooms().map((r) => `${r.project}/${r.id}`));
    // A room whose saves were dropped is saved again when it runs, whatever its state.
    for (const k of autosaved.keys()) if (!running.has(k)) autosaved.delete(k);
    sweepAutosaves(opts.dataDir, running, Date.now());
  };
  if (opts.inspector) sweep();
  const swept = opts.inspector ? setInterval(sweep, AUTOSAVE_SWEEP) : undefined;
  swept?.unref();
  let draining = false;
  const http = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    if (path === "/healthz") {
      res.writeHead(draining ? 503 : 200, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end(draining ? "draining" : "ok");
    } else if (req.method === "GET" && roomPath(path) && req.headers.accept?.includes("json")) {
      // A client resolving the room URL first, as it does with the room resolver: there's
      // nothing to resolve, so it dials here.
      res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" }).end();
    } else if (req.method === "GET" && path === "/v1/region") {
      // As above: a client asks the room resolver for the nearest region, and here is the only one.
      res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" }).end();
    } else if (opts.inspector && path.startsWith("/v1/dev/")) {
      try {
        serveInspector(parent, storage, opts.project, playbacks, opts.dataDir, req, res);
      } catch (e) {
        refused(res, e);
      }
    } else if (opts.inspector && path.startsWith("/v1/projects/")) void serveServerApi(parent, storage, opts.project, api, req, res);
    else if (path.startsWith(PUBLIC_FILES)) servePublicFile(data, req, res, path.slice(PUBLIC_FILES.length));
    else if (site && !path.startsWith("/v1/")) site(req, res);
    else serveHttp(parent, req, res).catch((e: unknown) => refused(res, e));
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  // A link that stalls without closing gives no other sign. Every WebSocket client answers a
  // ping by itself, and a client pings only every 15 seconds while its room sleeps, so the
  // server pings each connection that has sent nothing but pongs since the last round.
  const silentDrop = opts.silentDrop ?? SILENT_DROP;
  const every = silentDrop / 3;
  const heardAt = new WeakMap<WebSocket, number>();
  const spoke = new WeakSet<WebSocket>();
  let lastRound = performance.now();
  const probe = setInterval(() => {
    const now = performance.now();
    // A round this late means this process was blocked, as at a breakpoint under `irt dev`,
    // and what clients sent meanwhile hasn't been read yet, so every connection waits anew.
    const blocked = now - lastRound > every + 1000;
    lastRound = now;
    for (const ws of wss.clients) {
      if (blocked) heardAt.set(ws, now);
      if (now - (heardAt.get(ws) ?? now) >= silentDrop) ws.terminate();
      else if (!spoke.delete(ws)) ws.ping();
    }
  }, every);
  probe.unref();
  http.on("upgrade", (req, socket, head) => {
    const pathname = new URL(req.url ?? "/", "http://x").pathname;
    const room = roomPath(pathname);
    if (!room) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const heard = () => heardAt.set(ws, performance.now());
      heard();
      ws.on("pong", heard);
      const handle = parent.accept(
        {
          send: (data) => ws.send(data),
          close: (code, reason) => ws.close(code, reason),
        },
        room,
        localNetwork(req.socket.remoteAddress),
      );
      ws.on("message", (data, isBinary) => {
        heard();
        spoke.add(ws);
        if (!isBinary) {
          ws.close(1003, "binary frames only");
          return;
        }
        const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
        handle.message(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      });
      ws.on("close", (code) => handle.closed(code));
      ws.on("error", () => ws.terminate());
    });
  });
  await new Promise<void>((resolve) => http.listen(opts.port ?? 7350, opts.hostname ?? "127.0.0.1", resolve));
  const addr = http.address() as AddressInfo;
  filesOrigin ||= reachableOrigin(addr);
  url = `http://${addr.address.includes(":") ? `[${addr.address}]` : addr.address}:${addr.port}`;
  const close = async () => {
    clearInterval(autosave);
    clearInterval(swept);
    clearInterval(probe);
    api.close();
    playbacks.close();
    parent.close();
    data.close();
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  };
  return {
    url,
    ...(generated && { signingKeyFile: generated.path }),
    parent,
    drain: async (timeout) => {
      draining = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([parent.drain(), new Promise((resolve) => (timer = setTimeout(resolve, timeout)))]);
      clearTimeout(timer);
      await close();
    },
    close,
  };
}

/**
 * Answers a request that a LocalError or a write the disk refused, as `diskFault` tells, cut
 * short; throws any other error.
 */
function refused(res: ServerResponse, e: unknown): void {
  const fault = diskFault(e);
  if (!fault && !(e instanceof LocalError)) throw e;
  const [status, code, message] = e instanceof LocalError ? [e.status, e.code, e.message] : [503, "unavailable", `the data directory couldn't be written: ${fault}`];
  if (res.headersSent) res.destroy();
  else res.writeHead(status, { "Content-Type": PROBLEM_TYPE, "Cache-Control": "no-store" }).end(JSON.stringify(problem(status, code, message)));
}

async function serveHttp(parent: LocalParent, req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }
  const reply = (status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  };
  const fail = (status: number, code: string, message: string) => {
    res.writeHead(status, { "Content-Type": PROBLEM_TYPE }).end(JSON.stringify(problem(status, code, message)));
  };
  const answer = (data: DataReply) => (data.ok ? reply(200, data) : fail(DATA_STATUS[data.error.code], data.error.code, data.error.message));
  const auth = req.headers.authorization;
  const authorized = (project: string) => !auth || (auth.startsWith("Bearer ") && parent.verify(auth.slice(7), project) !== undefined);
  // The router records the token's player as the creator of a room a client creates.
  const creator = (project: string) => {
    const sub = auth?.startsWith("Bearer ") ? parent.verify(auth.slice(7), project)?.sub : undefined;
    return typeof sub === "string" ? sub : undefined;
  };
  const unauthorized = () => fail(401, "unauthorized", "token invalid or expired");
  const url = new URL(req.url ?? "/", "http://x");
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  try {
    if (req.method === "POST" && url.pathname === "/v1/rooms") {
      let body: { project?: unknown; id?: unknown; type?: unknown; public?: unknown; joinCode?: unknown; code?: unknown; meta?: unknown; maxPlayers?: unknown };
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return fail(400, "invalid", "body must be JSON");
      }
      if (typeof body.project !== "string") return fail(400, "invalid", "project is required");
      if (!authorized(body.project)) return unauthorized();
      if (body.id !== undefined && typeof body.id !== "string") return fail(400, "invalid", "id must be a string");
      if (body.type != null && typeof body.type !== "string") return fail(400, "invalid", "type must be a string");
      if (body.maxPlayers != null && typeof body.maxPlayers !== "number") return fail(400, "invalid", "maxPlayers must be a number");
      if (body.code != null && typeof body.code !== "string") return fail(400, "invalid", "code must be a string");
      return reply(
        200,
        parent.createRoom(body.project, {
          id: body.id as string | undefined,
          type: (body.type ?? undefined) as string | undefined,
          public: body.public === true,
          joinCode: body.joinCode === true,
          code: (body.code ?? undefined) as string | undefined,
          meta: body.meta ?? null,
          maxPlayers: (body.maxPlayers ?? undefined) as number | undefined,
          creator: creator(body.project),
        }),
      );
    }
    if (req.method === "POST" && url.pathname === "/v1/quick-join") {
      let body: { project?: unknown; type?: unknown; meta?: unknown; maxPlayers?: unknown };
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return fail(400, "invalid", "body must be JSON");
      }
      if (typeof body.project !== "string") return fail(400, "invalid", "project is required");
      if (!authorized(body.project)) return unauthorized();
      if (body.type != null && typeof body.type !== "string") return fail(400, "invalid", "type must be a string");
      if (body.maxPlayers != null && typeof body.maxPlayers !== "number") return fail(400, "invalid", "maxPlayers must be a number");
      return reply(
        200,
        parent.quickJoin(body.project, {
          type: (body.type ?? undefined) as string | undefined,
          meta: (body.meta ?? undefined) as Record<string, unknown> | undefined,
          maxPlayers: (body.maxPlayers ?? undefined) as number | undefined,
          creator: creator(body.project),
        }),
      );
    }
    if (req.method === "POST" && url.pathname === "/v1/guest") {
      let body: { project?: unknown };
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return fail(400, "invalid", "body must be JSON");
      }
      if (typeof body.project !== "string") return fail(400, "invalid", "project is required");
      return reply(200, parent.guest(body.project));
    }
    if (req.method === "POST" && parts.length === 3 && parts[0] === "v1" && parts[1] === "data") {
      const project = parts[2]!;
      const sub = auth?.startsWith("Bearer ") ? parent.verify(auth.slice(7), project)?.sub : undefined;
      const unauthorized = () => fail(401, "unauthorized", "data calls need a player token or a guest token from POST /v1/guest");
      if (typeof sub !== "string" && (auth || !parent.boardsWithoutToken)) return unauthorized();
      let op: unknown;
      try {
        op = JSON.parse(await readBody(req, MAX_DATA_REQUEST));
      } catch {
        return fail(400, "E_INVALID", `the body must be an operation as JSON, at most ${MAX_DATA_REQUEST / 1024} KB`);
      }
      if (typeof sub === "string") return answer(parent.query(project, { kind: "client", player: sub }, op));
      const read = parent.queryWithoutToken(project, op);
      return read ? answer(read) : unauthorized();
    }
    if (req.method === "GET" && parts.length === 5 && parts[0] === "v1" && parts[1] === "clips") {
      if (!authorized(parts[2]!)) return unauthorized();
      const clip = parent.sharedClip(parts[2]!, parts[3]!, parts[4]!);
      if (!clip) return fail(404, "not_found", "clip not found");
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "private, no-store" }).end(clip);
      return;
    }
    if (req.method === "GET" && parts.length === 4 && parts[0] === "v1" && parts[1] === "codes") {
      if (!authorized(parts[2]!)) return unauthorized();
      const room = parent.roomForCode(parts[2]!, parts[3]!);
      return room ? reply(200, { room }) : fail(404, "not_found", "no room has this join code");
    }
    if (req.method === "GET" && parts.length === 3 && parts[0] === "v1" && parts[1] === "rooms") {
      if (!authorized(parts[2]!)) return unauthorized();
      return reply(200, { rooms: parent.publicRooms(parts[2]!, url.searchParams.get("type") || undefined) });
    }
    return fail(404, "not_found", "no such endpoint");
  } catch (e) {
    if (e instanceof LocalError) return fail(e.status, e.code, e.message);
    throw e;
  }
}

/**
 * The inspector's page and JSON, for this machine only, and for pages from it: the dev panel
 * runs in the game's page, which a dev server of its own may serve on another port, so loopback
 * origins get CORS headers, and a request from any other page is refused, since a cross-origin
 * form can post without a preflight and a link or image can GET.
 */
function serveInspector(parent: LocalParent, storage: RoomStorage, apiProject: string | undefined, playbacks: Playbacks, dataDir: string, req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  const loopbackOrigin = origin !== undefined && isLoopbackOrigin(origin);
  if (loopbackOrigin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Vary", "Origin");
  }
  // A page elsewhere that leaves out Origin, as a navigation or a no-cors GET does, still says so in Sec-Fetch-Site.
  const site = req.headers["sec-fetch-site"];
  const otherPage = origin !== undefined ? !loopbackOrigin : site === "cross-site" || site === "same-site";
  const elsewhere = thisMachineOnly(req, "the inspector") ?? (otherPage ? "the dev endpoints take requests only from localhost pages" : undefined);
  if (elsewhere) {
    res.writeHead(403, { "Content-Type": PROBLEM_TYPE, "Cache-Control": "no-store" }).end(JSON.stringify(problem(403, "forbidden", elsewhere)));
    return;
  }
  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }
  const reply = (status: number, body: unknown): void => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body));
  };
  const fail = (status: number, code: string, message: string): void => {
    res.writeHead(status, { "Content-Type": PROBLEM_TYPE, "Cache-Control": "no-store" }).end(JSON.stringify(problem(status, code, message)));
  };
  let parts: string[];
  try {
    parts = new URL(req.url ?? "/", "http://x").pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return fail(400, "invalid", "bad path");
  }
  if (req.method === "POST" && parts.length === 4 && parts[2] === "host" && parts[3] === "restart") {
    parent.restartHost();
    return reply(200, { restarted: true });
  }
  if (parts.length >= 6 && parts[2] === "rooms") {
    const room = roomPath(`/${parts[3]}/${parts[4]}`);
    if (!room) return fail(404, "not_found", "no such room");
    const { project, room: id } = room;
    const [action, sub, subAction] = parts.slice(5);
    const status = parent.status(project, id);
    if (action === "saves") {
      const saves = new SavedStates(dataDir, room);
      if (sub === undefined && req.method === "GET") return reply(200, { saves: saves.list() });
      if (sub === undefined && req.method === "POST") {
        const state = parent.roomState(project, id);
        return state ? reply(201, saves.add(state)) : fail(404, "not_found", `room ${project}/${id} doesn't exist`);
      }
      if (subAction === "restore" && parts.length === 8 && req.method === "POST") {
        const state = saves.read(sub!);
        if (!state) return fail(404, "not_found", `no saved state ${sub}`);
        return parent.restoreState(project, id, state) ? reply(200, { restored: sub }) : fail(404, "not_found", `room ${project}/${id} doesn't exist`);
      }
      return fail(405, "invalid", "saved states take GET and POST");
    }
    if (action === "stored" && parts.length === 6 && req.method === "GET") {
      const bytes = new URL(req.url ?? "/", "http://x").searchParams.get("bytes") === "1";
      let stored: ReturnType<typeof storedRoom>;
      try {
        stored = storedRoom(parent, storage, project, id, bytes);
      } catch (e) {
        if (e instanceof LocalError) return fail(e.status, e.code, `room ${project}/${id}'s state doesn't decode: ${e.message}`);
        throw e;
      }
      return stored ? reply(200, stored) : fail(404, "not_found", `room ${project}/${id} doesn't exist`);
    }
    if (action === "profile" && sub === "recording" && parts.length === 7) {
      if (!storage.record(project, id)) return fail(404, "not_found", `room ${project}/${id} doesn't exist`);
      try {
        return reply(200, recordProfile(parent, project, id, req.method));
      } catch (e) {
        if (e instanceof LocalError) return fail(e.status, e.code, e.message);
        throw e;
      }
    }
    if (action === "hibernate" && parts.length === 6 && req.method === "POST") {
      if (status !== "active") return fail(409, "conflict", `room ${project}/${id} is ${status ?? "not created"}, not active`);
      parent.hibernate(project, id);
      return reply(200, { hibernating: true });
    }
    if (action === "recordings") {
      const recordings = new InputRecordings(dataDir, room);
      if (sub === undefined && req.method === "GET") return reply(200, { recordings: recordings.list() });
      if (sub === undefined && req.method === "POST") {
        readBody(req, MAX_RECORDING_BYTES).then(
          (body) => {
            let recording: Omit<InputRecording, "id" | "at">;
            try {
              recording = parseInputRecording(JSON.parse(body));
            } catch (e) {
              return fail(400, "invalid", `the recording isn't one: ${(e as Error).message}`);
            }
            try {
              reply(201, recordings.add(recording));
            } catch (e) {
              refused(res, e);
            }
          },
          () => fail(413, "too_large", `a recording is at most ${MAX_RECORDING_BYTES >> 20} MB`),
        );
        return;
      }
      if (subAction === "play" && parts.length === 8 && req.method === "POST") {
        const recording = recordings.read(sub!);
        if (!recording) return fail(404, "not_found", `no recording ${sub}`);
        if (new URL(req.url ?? "/", "http://x").searchParams.get("from") === "start") {
          const state = recording.save === null ? undefined : new SavedStates(dataDir, room).read(recording.save);
          if (!state) return fail(409, "conflict", `recording ${sub}'s saved state ${recording.save ?? ""} is gone, so it can only play from now`);
          parent.restoreState(project, id, state);
        }
        playbacks.play(room, recording).then(
          () => reply(200, { playing: recording.id, duration: recording.duration }),
          (e: Error) => fail(409, "conflict", e.message),
        );
        return;
      }
      return fail(405, "invalid", "recordings take GET and POST");
    }
    if (action === "playback" && parts.length === 6 && req.method === "GET") return reply(200, playbacks.status(room));
    if (action === "playback" && subAction === undefined && sub === "stop" && req.method === "POST") return reply(200, { stopped: playbacks.stop(room) });
    if (action === "sleep" && parts.length === 6 && req.method === "POST") {
      if (parent.sleep(project, id)) return reply(200, { sleeping: true });
      if (status === "active") return fail(409, "conflict", `room ${project}/${id} can't sleep now: irt dev is stopping, or holds room state the disk refused`);
      return fail(409, "conflict", `room ${project}/${id} is ${status ?? "not created"}, not active`);
    }
    if (action === "wake" && parts.length === 6 && req.method === "POST") {
      if (status !== "hibernated" && status !== "stopped") return fail(409, "conflict", `room ${project}/${id} is ${status ?? "not created"}, not hibernated or stopped`);
      parent.wake(project, id);
      return reply(200, { waking: true });
    }
    if (action === "delete" && parts.length === 6 && req.method === "POST") {
      return parent.delete(project, id) ? reply(200, { deleted: true }) : fail(404, "not_found", `room ${project}/${id} doesn't exist`);
    }
    if (action === "bots") {
      const call =
        parts.length === 6 && req.method === "GET"
          ? { type: "dev-bots" }
          : parts.length === 6 && req.method === "POST"
            ? { type: "dev-add-bot", behaviour: new URL(req.url ?? "/", "http://x").searchParams.get("behaviour") ?? "" }
            : parts.length === 8 && subAction === "remove" && req.method === "POST"
              ? { type: "dev-remove-bot", player: sub }
              : undefined;
      if (!call) return fail(405, "invalid", "bots take GET and POST");
      if (status !== "active") return fail(409, "conflict", `room ${project}/${id} is ${status ?? "not created"}, not active`);
      parent.api(project, id, call).then(
        ({ ok, result }) => (ok ? reply(200, result) : fail(422, "rejected", String(result))),
        (e: Error) => fail(409, "conflict", e.message),
      );
      return;
    }
    if (parts.length > 5) return fail(404, "not_found", "no such endpoint");
  }
  if (req.method !== "GET") return fail(405, "invalid", "the inspector is read-only");
  if (parts.length === 2) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(readFileSync(INSPECTOR_PAGE));
    return;
  }
  if (parts.length === 3 && parts[2] === "rooms") return reply(200, { rooms: parent.runningRooms(), stats: parent.lastStats ?? null });
  if (parts.length === 3 && parts[2] === "stored") {
    // The rooms the server API would list, less the running ones the line above gives.
    const projects = apiProject === undefined ? storage.projects() : [apiProject];
    const rooms = projects.flatMap((project) =>
      storage.rooms(project).flatMap((id) => {
        const status = parent.status(project, id);
        return status === "hibernated" || status === "stopped" ? [{ project, id, status }] : [];
      }),
    );
    return reply(200, { rooms: rooms.sort((a, b) => (`${a.project}/${a.id}` < `${b.project}/${b.id}` ? -1 : 1)) });
  }
  if (parts.length === 3 && parts[2] === "data") return reply(200, { projects: parent.data.projectsWithData() });
  // irt dev's CLI checks that what answers on the port in .irt/dev/url is this project's irt dev.
  if (parts.length === 3 && parts[2] === "host" && req.method === "GET") return reply(200, { dataDir, project: apiProject ?? null });
  if (parts.length === 4 && parts[2] === "data") return reply(200, parent.data.inspect(parts[3]!));
  if (parts.length === 5 && parts[2] === "rooms") {
    const bytes = new URL(req.url ?? "/", "http://x").searchParams.get("bytes") === "1";
    const room = parent.inspectRoom(parts[3]!, parts[4]!, { bytes });
    if (!room) return fail(404, "not_found", `room ${parts[3]}/${parts[4]} isn't running`);
    const kept = parent.profiles.of(room.project, room.id);
    return reply(200, { ...room, hooks: kept.hooks, recording: kept.recording?.summary(Date.now()) ?? null, alarms: roomAlarms(parent, room.project, room.id) });
  }
  fail(404, "not_found", "no such endpoint");
}

/** A room's size, from its type, else the project's. */
function roomSize(parent: LocalParent, type: string): RoomSize | "small" {
  return parent.types.get(type)?.size ?? parent.settings.rooms.size;
}

/** The bytes of a room's room state as stored, or null before its first save, as the router's `stateBytes`. */
function storedBytes(state: { base: Uint8Array; log: readonly Uint8Array[] }): number | null {
  const bytes = state.log.reduce((n, batch) => n + batch.length, state.base.length);
  return bytes === 0 ? null : bytes;
}

/**
 * A room's stored room state, as `parent.stored` gives it, decoded as the inspector shows a
 * running room's, read-only and with no room host involved; undefined for a room without a
 * record. A `bytes` field's value is its length, or base64 with `bytes`.
 */
function storedRoom(parent: LocalParent, storage: RoomStorage, project: string, id: string, bytes: boolean) {
  const record = storage.record(project, id);
  if (!record) return undefined;
  const type = record.type ?? DEFAULT_ROOM_TYPE;
  const state = parent.stored(project, id);
  const kept = parent.profiles.of(project, id);
  const head = {
    project,
    id,
    type,
    generation: record.generation,
    status: parent.status(project, id),
    bytes: storedBytes(state),
    maxRoomState: ROOM_STATE_LIMITS[roomSize(parent, type)],
    hooks: kept.hooks,
    recording: kept.recording?.summary(Date.now()) ?? null,
  };
  if (head.bytes === null) return { ...head, version: null, declared: null, tick: null, savedAt: null, alarms: [], state: null, private: {}, entities: [] };
  let decoded: RoomState;
  let declared: DeclaredKind[];
  try {
    ({ data: decoded, declared } = decodeDeclared(state.base, state.log));
  } catch (e) {
    throw new LocalError(422, "invalid", (e as Error).message);
  }
  // Stored kinds don't say they're hidden; the build's schema does.
  const hidden = new Set(parent.schemaOf(type).kinds.flatMap((k) => (k.hidden ? [k.name] : [])));
  const plain = (values: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v instanceof Uint8Array ? (bytes ? Buffer.from(v).toString("base64") : `<${v.length} bytes>`) : v]));
  return {
    ...head,
    version: decoded.version,
    declared,
    tick: decoded.tick,
    savedAt: decoded.savedAt,
    alarms: storedAlarms(decoded),
    state: plain(decoded.state),
    private: Object.fromEntries(Object.entries(decoded.private).map(([player, values]) => [player, plain(values)])),
    entities: decoded.entities.map((e) => ({ id: e.id, kind: e.kind, owner: e.owner ?? null, hidden: hidden.has(e.kind), values: plain(e.values) })),
  };
}

/**
 * A room's alarms, earliest first, as `room.alarms` lists them: the running room's, else those in
 * its room state as last saved. Null when that room state doesn't decode.
 */
function roomAlarms(parent: LocalParent, project: string, id: string): readonly Alarm[] | null {
  const rt = parent.host.room(project, id);
  if (rt && !rt.stopped) return rt.alarms;
  const { base, log } = parent.stored(project, id);
  if (storedBytes({ base, log }) === null) return [];
  try {
    return storedAlarms(decodeRoomState(base, log));
  } catch {
    return null;
  }
}

function storedAlarms(state: RoomState): Alarm[] {
  const alarms = Object.entries(state.alarms ?? {}).map(([name, at]) => ({ name, at }));
  if (state.alarm !== undefined) alarms.push({ name: "", at: state.alarm });
  return alarms.sort((a, b) => a.at - b.at || (a.name < b.name ? -1 : 1));
}

/** A room's `alarm`, the earliest, and `alarms`, every one, for the server API, with times as the API writes them. */
function alarmsJson(alarms: readonly Alarm[] | null): { alarm: string | null; alarms: { name: string; at: string }[] | null } {
  const at = (ms: number) => new Date(ms).toISOString();
  return { alarm: alarms?.[0] ? at(alarms[0].at) : null, alarms: alarms && alarms.map((a) => ({ name: a.name, at: at(a.at) })) };
}

/**
 * Starts a room's profile recording for a POST, and gives the recording so far for a GET, or
 * for a DELETE, which stops it. The recording is `irt dev`'s, so it goes on through the room's
 * hibernations, and starting one doesn't wake the room. Only the inspector's routes serve it:
 * the server API's routes behave as deployed, which records nothing.
 */
function recordProfile(parent: LocalParent, project: string, id: string, method: string | undefined): unknown {
  const kept = parent.profiles.of(project, id);
  const recording = kept.recording;
  if (method === "POST") {
    if (recording) {
      const since = new Date(recording.startedAt).toISOString();
      throw new LocalError(409, "conflict", `room ${project}/${id} has recorded a profile since ${since}; stop it with \`irt rooms profile ${id} --stop\` or the inspector's Stop recording button`);
    }
    kept.recording = new ProfileRecording(Date.now());
    return { startedAt: new Date(kept.recording.startedAt).toISOString() };
  }
  if (method !== "GET" && method !== "DELETE") throw new LocalError(405, "invalid", "a profile recording takes POST to start, GET to read and DELETE to stop");
  if (!recording) throw new LocalError(409, "conflict", `room ${project}/${id} isn't recording a profile`);
  if (method === "DELETE") kept.recording = undefined;
  return { ...recording.summary(Date.now()), hooks: kept.hooks };
}

/** How long a server API call waits for its room to wake and answer, as the router's API calls wait. */
export const API_TIMEOUT = 10_000;
/**
 * A connection the server hears nothing from for this long, its pings and WebSocket pongs
 * included, is dropped as the router drops one, and its player's presence grace starts.
 */
export const SILENT_DROP = 15_000;
/** How long a room that failed to wake fails the calls that come for it, rather than being woken again by each. */
const FAILED_WAKE_HOLD = 1000;
/** How many rooms a page of `?status=all` holds, as the control server's. */
const ALL_PAGE = 500;
/** How long the hosted API keeps a replay after it ends, which its `expiresAt` says. */
const REPLAY_RETENTION = 24 * 3600_000;
/** How many replay files' summaries a server keeps, so a long session doesn't keep every one it listed. */
const REPLAY_SUMMARIES = 1000;
/** How many bytes from a replay file's start its summary is kept with: its header, which names when it started. */
const REPLAY_HEAD = 64;
/** The largest body axum's Json extractor takes, which the control server's `/messages` uses. */
const MAX_MESSAGE_BODY = 2 * 1024 * 1024;
const REPLAY_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ROOM_ID = /^[A-Za-z0-9_-]{1,64}$/;

// What a room's fetch takes and gives back, as the control server's crates/control/src/rooms.rs
// passes it on.
const MAX_FETCH_HEADERS = 32;
const FETCH_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const FETCH_REQUEST_HEADERS = new Set(["accept", "accept-language", "content-type", "idempotency-key", "if-match", "if-modified-since", "if-none-match", "if-unmodified-since", "user-agent"]);
const FETCH_RESPONSE_HEADERS = new Set(["cache-control", "content-language", "content-type", "etag", "last-modified", "location", "retry-after"]);

function fetchHeader(name: string, allowed: ReadonlySet<string>): boolean {
  return allowed.has(name) || (name.startsWith("x-") && !name.startsWith("x-forwarded-") && !name.startsWith("x-irt-") && name !== "x-real-ip");
}

/** A room's wake that server API calls wait on together. */
interface Wake {
  readonly done: Promise<void>;
  /** How many calls wait on it. When the last one leaves, the wake stops looking. */
  waiters: number;
  stopped: boolean;
  /** Until when the wake, which failed, fails the calls for its room. */
  failedUntil?: number;
}

/** What a replay's file says of it. */
interface ReplaySummary {
  tickRate: number;
  startedAt: number;
  firstTick: number | null;
  lastTick: number | null;
}

/** What one server's HTTP API routes keep between requests. */
export class ServerApi {
  /** The wake of each room calls wait on, by `project/room`, failed ones kept FAILED_WAKE_HOLD. */
  readonly wakes = new Map<string, Wake>();
  /** What each replay file said, by `project/room/replay`, with its length and first bytes, since replays only grow. */
  readonly replays = new Map<string, { bytes: number; head: Buffer; summary: ReplaySummary }>();
  /** Aborted when the server closes, which ends every wake and call. */
  readonly closing = new AbortController();

  constructor(readonly timeout: number) {}

  close(): void {
    this.closing.abort();
    this.wakes.clear();
  }
}

/**
 * Whether a request comes from a browser, by headers browsers send and page scripts can't
 * remove: an `Origin`, `Sec-Fetch-Site` or `Sec-Fetch-Dest`, which current browsers send, or a
 * `User-Agent` starting `Mozilla/`, which every browser sends, Safari before 16.4 included.
 * Not `Sec-Fetch-Mode` alone, which Node's fetch sends on every request.
 */
function fromBrowser(req: IncomingMessage): boolean {
  return req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined || req.headers["sec-fetch-dest"] !== undefined || (req.headers["user-agent"] ?? "").startsWith("Mozilla/");
}

/**
 * The hosted server API's room routes, `/v1/projects/{project}/rooms/...`, for `irt dev`: with
 * no key, and with the shapes and errors of the control server and router
 * (crates/control/src/rooms.rs and replays.rs, crates/router/src/api.rs), so a script works
 * against either. Listing, reading a room with its room state size, its fetch, messages, state
 * and profile, and its replays; the other routes answer 404. Only `served`'s rooms are there,
 * or any project's when the build doesn't name its project.
 *
 * Deployed, these routes need an API key, which a page never holds, so a request from a browser
 * gets what a request without a key gets there, before anything runs: a page can't wake a room
 * or run its fetch through `irt dev` either.
 */
async function serveServerApi(parent: LocalParent, storage: RoomStorage, served: string | undefined, api: ServerApi, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const reply = (status: number, body: unknown): void => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body));
  };
  const fail = (status: number, code: string, message: string): void => {
    // A call answered as the server closes would keep its connection open after close() ended the idle ones.
    if (api.closing.signal.aborted) res.setHeader("Connection", "close");
    res.writeHead(status, { "Content-Type": PROBLEM_TYPE, "Cache-Control": "no-store" }).end(JSON.stringify(problem(status, code, message)));
  };
  const elsewhere = thisMachineOnly(req, "the server API under irt dev");
  if (elsewhere) return fail(403, "forbidden", elsewhere);
  if (req.method === "OPTIONS") return fail(405, "invalid", "the server API takes no preflight: pages can't call it");
  if (fromBrowser(req)) return fail(401, "unauthorized", "missing or invalid credentials");
  const unserved = () => fail(404, "not_found", "irt dev serves only the server API's room routes for listing and reading rooms, their fetch, messages, state, profile and replays");
  // Routed as the control server routes, on the path as sent: its names aren't decoded, and an
  // empty segment matches no route.
  const raw = req.url ?? "/";
  const pathname = raw.split("?")[0]!;
  const segments = pathname.slice(1).split("/");
  const [, , rawProject = "", collection, rawId, action, ...rawRest] = segments;
  if ((action === "fetch" ? segments.slice(0, 6) : segments).includes("")) return unserved();
  let project: string, id: string | undefined, rest: string[];
  try {
    project = decodeURIComponent(rawProject);
    id = rawId === undefined ? undefined : decodeURIComponent(rawId);
    rest = rawRest.map(decodeURIComponent);
  } catch {
    return fail(400, "invalid", "bad path");
  }
  if (collection !== "rooms") return unserved();
  if (!isProjectSlug(project) || (served !== undefined && project !== served)) return fail(404, "not_found", "project not found");
  const url = new URL(raw, "http://x");
  // The room URL clients connect to here, as the control server's `url` names rooms.irt.io.
  const roomUrl = (room: string) => `http://${req.headers.host}/${project}/${room}`;
  const running = new Map(parent.runningRooms().flatMap((r) => (r.project === project ? [[r.id, r]] : [])));
  try {
    if (id === undefined) {
      if (req.method !== "GET") return unserved();
      return reply(200, listRooms(parent, storage, project, url.searchParams, running, roomUrl));
    }
    if (!ROOM_ID.test(id)) return fail(400, "invalid", "a room ID is 1 to 64 letters, digits, '_' and '-'");
    if (action === undefined && req.method === "GET") {
      const record = storage.record(project, id);
      if (!record) return fail(404, "not_found", "room not found");
      const type = record.type ?? DEFAULT_ROOM_TYPE;
      const now = serverStatus(running.get(id));
      return reply(200, {
        id,
        type,
        status: now,
        build: record.generation === 0 ? null : parent.build,
        size: roomSize(parent, type),
        public: record.public,
        joinCode: record.joinCode,
        meta: record.meta,
        maxPlayers: record.maxPlayers ?? null,
        players: now === "active" ? running.get(id)!.connections : now === "hibernated" ? parent.heldConnections(project, id) : 0,
        createdAt: new Date(record.created).toISOString(),
        stateBytes: storedBytes(parent.stored(project, id)),
        ...alarmsJson(roomAlarms(parent, project, id)),
        url: roomUrl(id),
      });
    }
    if (action === "fetch") {
      // The control server's routes are `/fetch` and `/fetch/{*path}`, whose path isn't empty.
      if (rawRest.length === 1 && rawRest[0] === "") return fail(404, "not_found", "no such route; a request for the room's / goes to /fetch");
      return await roomFetch(parent, api, project, id, `/${rawRest.join("/")}`, url.search.slice(1), req, res);
    }
    if (action === "messages" && rest.length === 0 && req.method === "POST") {
      // As axum's Json extractor refuses a body, before the room is woken.
      const type = req.headers["content-type"]?.split(";")[0]!.trim().toLowerCase() ?? "";
      if (type !== "application/json" && !/^application\/[^/]+\+json$/.test(type)) return fail(415, "invalid", "Expected request with `Content-Type: application/json`");
      const sent = await readBytes(req, MAX_MESSAGE_BODY);
      if (!sent) return fail(413, "too_large", "Failed to buffer the request body: length limit exceeded");
      let body: unknown;
      try {
        body = JSON.parse(sent.toString("utf8"));
      } catch (e) {
        return fail(400, "invalid", `Failed to parse the request body as JSON: ${(e as Error).message}`);
      }
      // The router reads `{message}`, a missing `message` being null.
      if (typeof body !== "object" || body === null || Array.isArray(body)) return fail(422, "invalid", "Failed to deserialize the JSON body into the target type: expected {message}");
      const message = (body as { message?: unknown }).message ?? null;
      return reply(200, await wakeAndCall(parent, api, project, id, { type: "message", message }));
    }
    if (action === "state" && rest.length === 0 && req.method === "GET") {
      return reply(200, await wakeAndCall(parent, api, project, id, { type: url.searchParams.get("meta") === "1" ? "state-meta" : "state" }));
    }
    if (action === "profile" && rest.length === 0 && req.method === "GET") {
      if (parent.status(project, id) !== "active") return fail(409, "room_not_active", "the room isn't active, so it has no tick profile");
      return reply(200, await wakeAndCall(parent, api, project, id, { type: "profile" }));
    }
    if (action === "replays" && req.method === "GET") {
      const [replay, file] = rest;
      if (replay === undefined) {
        const replays = storage.listReplays(project, id, "replays").flatMap((r) => replayJson(parent, storage, api, project, id, r) ?? []);
        return reply(200, { replays: replays.sort((a, b) => b.startedAt.localeCompare(a.startedAt)) });
      }
      const found = REPLAY_ID.test(replay) && rest.length <= 2 ? replayJson(parent, storage, api, project, id, replay) : undefined;
      if (!found) return fail(404, "not_found", "replay not found");
      if (file === undefined) return reply(200, found);
      if (file !== "file") return unserved();
      const bytes = storage.readReplay(project, id, "replays", replay)!;
      res
        .writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="${id}-${replay}.irtr"`,
          "Cache-Control": "private, no-store",
        })
        .end(bytes);
      return;
    }
    return unserved();
  } catch (e) {
    if (e instanceof LocalError) return fail(e.status, e.code, e.message);
    fail(500, "internal", (e as Error).message);
  }
}

/**
 * A room's status as the router reports it: active until it has hibernated, waking until it's
 * active, and hibernated otherwise, a room that stopped from an error included, since the
 * router holds no room that stopped.
 */
function serverStatus(room: RoomSummary | undefined): "active" | "waking" | "hibernated" {
  if (room?.status === "active" || room?.status === "hibernating") return "active";
  return room?.status === "starting" || room?.status === "waking" ? "waking" : "hibernated";
}

/** A page of the project's rooms: the active ones, or with `?status=all` every one it keeps, as the control server lists them. */
function listRooms(
  parent: LocalParent,
  storage: RoomStorage,
  project: string,
  query: URLSearchParams,
  running: ReadonlyMap<string, RoomSummary>,
  roomUrl: (room: string) => string,
): { rooms: unknown[]; cursor: string | null } {
  const active = [...running.values()]
    .filter((r) => serverStatus(r) === "active")
    .map((r) => {
      const record = storage.record(project, r.id)!;
      const type = record.type ?? DEFAULT_ROOM_TYPE;
      return { id: r.id, type, status: "active", build: parent.build, size: roomSize(parent, type), public: record.public, meta: record.meta, maxPlayers: record.maxPlayers ?? null, players: r.connections, url: roomUrl(r.id) };
    })
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const status = query.get("status");
  if (status === null || status === "active") {
    // A bare `?public` means public rooms only, as on the router.
    const pub = query.get("public");
    const publicOnly = pub !== null && pub !== "false" && pub !== "0";
    return { rooms: publicOnly ? active.filter((r) => r.public) : active, cursor: null };
  }
  if (status !== "all") throw new LocalError(400, "invalid", `status is ${JSON.stringify(status)}; it must be "active" or "all"`);
  if (query.has("public")) throw new LocalError(400, "invalid", "status=all lists every room; public applies only to active rooms");
  const cursor = query.get("cursor") ?? "";
  const ids = storage
    .rooms(project)
    .filter((id) => id > cursor)
    .sort();
  const page = ids.slice(0, ALL_PAGE);
  const byId = new Map(active.map((r) => [r.id, r]));
  return {
    rooms: page.map((id) => byId.get(id) ?? { id, status: "hibernated", players: 0, url: roomUrl(id) }),
    cursor: ids.length > ALL_PAGE ? page.at(-1)! : null,
  };
}

/**
 * Starts waking a room for the calls that will wait on it, and looks every few milliseconds
 * until it's active, since the local parent doesn't say when a room it woke is up. Fails when
 * the room stopped once woken, such as when its code throws on load, and then holds the failure
 * for FAILED_WAKE_HOLD, so a burst of calls wakes a failing room once. Stops looking when no
 * call waits any longer, or the server closes.
 */
function startWake(parent: LocalParent, api: ServerApi, project: string, id: string): Wake {
  const key = `${project}/${id}`;
  const look = async (wake: Wake) => {
    // Waits a turn first, so the wake is in `wakes` before it can end.
    let woke = false;
    for (let first = true; ; first = false) {
      await new Promise((resolve) => setTimeout(resolve, first ? 0 : 5).unref());
      if (wake.stopped || api.closing.signal.aborted) throw new LocalError(503, "unavailable", "the wake was given up");
      const status = parent.status(project, id);
      if (status === "active") return;
      if (status === undefined) throw new LocalError(404, "not_found", "room not found");
      if (status === "stopped" && woke) throw new LocalError(503, "unavailable", "the room could not be woken");
      if (status === "hibernated" || status === "stopped") {
        parent.wake(project, id);
        woke = true;
      }
    }
  };
  const wake = { waiters: 0, stopped: false } as { -readonly [K in keyof Wake]: Wake[K] };
  wake.done = look(wake);
  api.wakes.set(key, wake);
  const forget = () => {
    if (api.wakes.get(key) === wake) api.wakes.delete(key);
  };
  wake.done.then(forget, () => {
    if (wake.stopped || api.closing.signal.aborted) return forget();
    wake.failedUntil = Date.now() + FAILED_WAKE_HOLD;
    setTimeout(forget, FAILED_WAKE_HOLD).unref();
  });
  return wake;
}

/**
 * Resolves once the room is active, waking it when it isn't, on the wake other calls wait on
 * when there is one. Rejects when the wake fails, or when `signal` aborts.
 */
function woken(parent: LocalParent, api: ServerApi, project: string, id: string, signal: AbortSignal): Promise<void> {
  const key = `${project}/${id}`;
  if (parent.status(project, id) === "active") {
    // The room is up, a failure held for it from an earlier wake no longer holding.
    if (api.wakes.get(key)?.failedUntil !== undefined) api.wakes.delete(key);
    return Promise.resolve();
  }
  let wake = api.wakes.get(key);
  // A wake given up, or a failure no longer held, is past: this call wakes the room anew.
  if (wake?.stopped || (wake?.failedUntil !== undefined && wake.failedUntil <= Date.now())) wake = undefined;
  wake ??= startWake(parent, api, project, id);
  if (wake.failedUntil !== undefined) return wake.done;
  const joined = wake;
  joined.waiters++;
  return new Promise((resolve, reject) => {
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      signal.removeEventListener("abort", abort);
      if (--joined.waiters === 0 && joined.failedUntil === undefined) joined.stopped = true;
    };
    const abort = () => {
      leave();
      reject(new Error("the call stopped waiting"));
    };
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    joined.done.then(
      () => {
        leave();
        resolve();
      },
      (e: unknown) => {
        leave();
        reject(e);
      },
    );
  });
}

/**
 * Sends a server API call to a room, waking it first when it's hibernated, as the router does,
 * and gives its result. Fails as the router does when the room doesn't exist, won't wake, or
 * hasn't woken and answered within the server's timeout, which bounds the wake and the call
 * together.
 */
async function wakeAndCall(parent: LocalParent, api: ServerApi, project: string, id: string, call: unknown): Promise<unknown> {
  if (parent.status(project, id) === undefined) throw new LocalError(404, "not_found", "room not found");
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), api.timeout);
  const signal = AbortSignal.any([deadline.signal, api.closing.signal]);
  try {
    await woken(parent, api, project, id, signal);
    const { ok, result } = await parent.api(project, id, call, signal);
    if (!ok) throw new LocalError(422, "room_error", typeof result === "string" ? result : JSON.stringify(result));
    return result;
  } catch (e) {
    // Which signal aborted decides, not which of the waits rejected first.
    if (api.closing.signal.aborted) throw new LocalError(503, "unavailable", "irt dev is stopping");
    if (deadline.signal.aborted) throw new LocalError(504, "timeout", "the room did not answer in time");
    if (e instanceof LocalError) throw e;
    // The room hibernated or stopped between waking and the call.
    throw new LocalError(503, "unavailable", "the room could not be woken");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A request to the room's fetch, waking the room for it, as the control server passes one on:
 * the method, `path` below `/fetch` as sent, the query, the allowed headers and a body of at
 * most MAX_FETCH_BODY bytes, and back the room's status, allowed headers and body. Everything is
 * checked before the room wakes.
 */
async function roomFetch(parent: LocalParent, api: ServerApi, project: string, id: string, path: string, query: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = req.method ?? "GET";
  if (!FETCH_METHODS.has(method)) throw new LocalError(405, "invalid", "a room's fetch takes GET, HEAD, POST, PUT, PATCH and DELETE");
  const body = await readBytes(req, MAX_FETCH_BODY);
  if (!body) throw new LocalError(413, "too_large", `a request to a room's fetch has a body of at most ${MAX_FETCH_BODY} bytes`);
  const headers: [string, string][] = [];
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value !== "string" || !fetchHeader(name, FETCH_REQUEST_HEADERS)) continue;
    if (headers.length === MAX_FETCH_HEADERS) throw new LocalError(400, "invalid", `a request to a room's fetch has at most ${MAX_FETCH_HEADERS} headers it passes on`);
    headers.push([name, value]);
  }
  const result = await wakeAndCall(parent, api, project, id, {
    type: "fetch",
    method,
    path,
    query,
    headers,
    body: body.length > 0 ? body.toString("base64") : null,
  });
  const bad = () => new LocalError(502, "room_error", "the room's fetch gave a response that can't be passed on");
  const r = result as { status?: unknown; headers?: unknown; body?: unknown };
  // Any status the control server's StatusCode takes, but an informational one.
  if (typeof r?.status !== "number" || !Number.isInteger(r.status) || r.status < 200 || r.status > 999 || !Array.isArray(r.headers) || typeof r.body !== "string") throw bad();
  const out = Buffer.from(r.body, "base64");
  if (out.length > MAX_FETCH_BODY) throw bad();
  for (const [name, value] of (r.headers as [string, string][]).slice(0, MAX_FETCH_HEADERS)) {
    const lower = name.toLowerCase();
    if (!fetchHeader(lower, FETCH_RESPONSE_HEADERS)) continue;
    try {
      res.appendHeader(lower, value);
    } catch {
      // A value HTTP can't carry, which the control server drops too.
    }
  }
  res.writeHead(r.status).end(out);
}

/**
 * A replay as the control server gives it, from its file and the info kept beside it; undefined
 * for a replay the room doesn't have, or whose file doesn't decode, such as one cut short. A
 * replay the room isn't recording ended at its last tick.
 */
function replayJson(parent: LocalParent, storage: RoomStorage, api: ServerApi, project: string, room: string, id: string) {
  const bytes = storage.readReplay(project, room, "replays", id);
  if (!bytes) return undefined;
  const key = `${project}/${room}/${id}`;
  const head = Buffer.from(bytes.subarray(0, REPLAY_HEAD));
  const kept = api.replays.get(key);
  let summary = kept?.bytes === bytes.length && kept.head.equals(head) ? kept.summary : undefined;
  if (!summary) {
    try {
      const { header, chunks } = decodeReplayFile(bytes);
      summary = { tickRate: header.tickRate, startedAt: header.startedAt, firstTick: chunks[0]?.tick ?? null, lastTick: chunks.at(-1)?.tick ?? null };
    } catch {
      return undefined;
    }
    api.replays.delete(key);
    api.replays.set(key, { bytes: bytes.length, head, summary });
    if (api.replays.size > REPLAY_SUMMARIES) api.replays.delete(api.replays.keys().next().value!);
  }
  const { tickRate, startedAt, firstTick, lastTick } = summary;
  const info = storage.replayInfo?.(project, room, id);
  const recording = parent.host.room(project, room)?.recording === id;
  const ended = recording ? null : startedAt + (firstTick === null ? 0 : ((lastTick! - firstTick) * 1000) / tickRate);
  return {
    id,
    room,
    generation: info?.generation ?? 0,
    build: info?.build ?? parent.build,
    tickRate,
    startedAt: new Date(startedAt).toISOString(),
    endedAt: ended === null ? null : new Date(ended).toISOString(),
    firstTick,
    lastTick,
    bytes: bytes.length,
    expiresAt: new Date((ended ?? Date.now()) + REPLAY_RETENTION).toISOString(),
  };
}

/** A request's body, or undefined when it's over `max` bytes; read to its end either way, so the request can still be answered. */
function readBytes(req: IncomingMessage, max: number): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= max) chunks.push(c);
    });
    req.on("end", () => resolve(size > max ? undefined : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * Why a request isn't one `irt dev`'s endpoints for this machine answer, or undefined: it must
 * name a loopback Host, so a web page elsewhere can't reach them through DNS rebinding, and come
 * from this machine, since with IRT_HOSTNAME=0.0.0.0 another machine on the network could name
 * one.
 */
function thisMachineOnly(req: IncomingMessage, what: string): string | undefined {
  const host = (req.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();
  if (!LOOPBACK.has(host)) return `${what} answers only on localhost`;
  const peer = req.socket.remoteAddress ?? "";
  if (!(peer === "::1" || /^(::ffff:)?127\./.test(peer))) return `${what} answers only requests from this machine`;
  return undefined;
}

function isLoopbackOrigin(origin: string): boolean {
  try {
    return LOOPBACK.has(new URL(origin).host.replace(/:\d+$/, ""));
  } catch {
    return false;
  }
}

/** How many saved states `irt dev` keeps for each room, automatic saves aside; saving another drops the oldest. */
export const MAX_SAVED_STATES = 20;

/** How often `irt dev` saves each awake room's state on its own, when the state changed. */
export const AUTOSAVE_INTERVAL = 10_000;

/** How far apart the automatic saves `irt dev` keeps are, by age: the newest per span, and none past an hour. */
const AUTOSAVE_SPANS: readonly { upTo: number; every: number }[] = [
  { upTo: 60_000, every: 10_000 },
  { upTo: 10 * 60_000, every: 60_000 },
  { upTo: 60 * 60_000, every: 10 * 60_000 },
];

/** The most automatic saves `irt dev` keeps for a room, the newest. */
export const MAX_AUTOSAVES = 20;

/** How long after a room's newest automatic save, while it isn't running, `irt dev` keeps its automatic saves. */
export const AUTOSAVES_KEPT_FOR = 24 * 60 * 60_000;

/** How often `irt dev` thins the automatic saves of rooms that aren't running. */
const AUTOSAVE_SWEEP = 60 * 60_000;

interface SavedState {
  id: string;
  /** When it was saved, in milliseconds since the epoch. */
  at: number;
  tick: number;
  bytes: number;
  /** Saved by `irt dev` on its own, rather than by a person or agent. */
  auto: boolean;
}

/**
 * The automatic saves to keep at `now`: the newest, and one for each span of `AUTOSAVE_SPANS` the
 * rest fall in, the oldest in it, so a save that's kept stays kept until its age moves it into a
 * wider span; at most `MAX_AUTOSAVES`, and none once the newest is `AUTOSAVES_KEPT_FOR` old.
 */
export function keptAutosaves<T extends { at: number }>(saves: readonly T[], now: number): T[] {
  const seen = new Set<string>();
  const sorted = [...saves].sort((a, b) => a.at - b.at);
  if (sorted.length === 0 || now - sorted.at(-1)!.at > AUTOSAVES_KEPT_FOR) return [];
  return sorted
    .filter((s, i) => {
      if (i === sorted.length - 1) return true;
      const age = now - s.at;
      const span = AUTOSAVE_SPANS.find((p) => age <= p.upTo);
      if (!span) return false;
      const key = `${span.every}:${Math.floor(s.at / span.every)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(-MAX_AUTOSAVES);
}

/**
 * Drops the automatic saves `keptAutosaves` no longer keeps from every room in `dataDir` that
 * isn't in `running`, whose saves only an `add` would otherwise thin, and the directories of
 * rooms left with none.
 */
function sweepAutosaves(dataDir: string, running: ReadonlySet<string>, now: number): void {
  const root = join(dataDir, "dev", "saves");
  const dirs = (dir: string) => {
    try {
      return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? [d.name] : []));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(JSON.stringify({ level: "error", msg: `the automatic saved states in ${dir} weren't thinned: ${(e as Error).message}` }));
      return [];
    }
  };
  for (const project of dirs(root)) {
    for (const room of dirs(join(root, project))) {
      if (running.has(`${project}/${room}`)) continue;
      try {
        new SavedStates(dataDir, { project, room }).thin(now);
      } catch (e) {
        console.error(JSON.stringify({ level: "error", project, room, msg: `the automatic saved states weren't thinned: ${(e as Error).message}` }));
      }
    }
  }
}

// The saved states' files that weren't JSON, logged once each.
const unreadable = new Set<string>();

// How old a saved state's data must be, with no JSON file listing it, to be one a save left
// behind rather than one being written.
const ORPHAN_AFTER = 60_000;

/** How many input recordings `irt dev` keeps for each room; saving another drops the oldest. */
export const MAX_RECORDINGS = 20;
/** The largest recording `irt dev` takes, as JSON. */
const MAX_RECORDING_BYTES = 16 * 1024 * 1024;
/** The longest recording, in milliseconds. */
export const MAX_RECORDING_MS = 10 * 60 * 1000;

function parseInputRecording(v: unknown): Omit<InputRecording, "id" | "at"> {
  const r = v as Partial<InputRecording>;
  if (typeof r !== "object" || r === null) throw new Error("not an object");
  if (typeof r.player !== "string" || r.player === "") throw new Error("player isn't a string");
  if (typeof r.startTick !== "number" || !(r.startTick >= 0)) throw new Error("startTick isn't a tick");
  if (r.save !== null && typeof r.save !== "string") throw new Error("save isn't a saved state's ID or null");
  if (typeof r.duration !== "number" || !(r.duration >= 0 && r.duration <= MAX_RECORDING_MS)) throw new Error(`duration isn't from 0 to ${MAX_RECORDING_MS} ms`);
  if (!Array.isArray(r.frames)) throw new Error("frames isn't an array");
  const frames = r.frames.map((f, i) => {
    if (typeof f?.t !== "number" || !(f.t >= 0 && f.t <= r.duration!) || typeof f.data !== "string") throw new Error(`frame ${i} isn't { t, data }`);
    const bytes = Buffer.from(f.data, "base64");
    if (bytes.length === 0 || !RECORDED_TYPES.has(bytes[0]!)) throw new Error(`frame ${i} isn't a message, input, write or call`);
    return { t: f.t, data: f.data };
  });
  return { player: r.player, startTick: r.startTick, save: r.save ?? null, duration: r.duration, frames };
}

/** A room's input recordings, as numbered JSON files in the data directory, like its saved states. */
class InputRecordings {
  private readonly dir: string;

  constructor(dataDir: string, room: RoomPath) {
    this.dir = join(dataDir, "dev", "recordings", room.project, room.room);
  }

  /** Each recording without its frames, with their count. */
  list(): (Omit<InputRecording, "frames"> & { frames: number })[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => {
        const { frames, ...rest } = JSON.parse(readFileSync(join(this.dir, f), "utf8")) as InputRecording;
        return { ...rest, frames: frames.length };
      });
  }

  add(recording: Omit<InputRecording, "id" | "at">): Omit<InputRecording, "frames"> & { frames: number } {
    mkdirSync(this.dir, { recursive: true });
    const last = this.list().at(-1);
    const id = String(last ? Number(last.id) + 1 : 1).padStart(6, "0");
    const saved: InputRecording = { id, at: Date.now(), ...recording };
    atomicWrite(join(this.dir, `${id}.json`), JSON.stringify(saved));
    for (const old of this.list().slice(0, -MAX_RECORDINGS)) rmSync(join(this.dir, `${old.id}.json`), { force: true });
    const { frames, ...rest } = saved;
    return { ...rest, frames: frames.length };
  }

  read(id: string): InputRecording | undefined {
    if (!/^\d{6}$/.test(id) || !existsSync(join(this.dir, `${id}.json`))) return undefined;
    return JSON.parse(readFileSync(join(this.dir, `${id}.json`), "utf8")) as InputRecording;
  }
}

/**
 * A room's saved states, in the data directory so they outlast restarts of the room host. Each
 * is a JSON file of its details and a file of length-prefixed parts, the room state's base and
 * then its log.
 */
class SavedStates {
  private readonly dir: string;

  constructor(dataDir: string, room: RoomPath) {
    this.dir = join(dataDir, "dev", "saves", room.project, room.room);
  }

  list(): SavedState[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .flatMap((f) => {
        const path = join(this.dir, f);
        try {
          return [{ auto: false, ...(JSON.parse(readFileSync(path, "utf8")) as Omit<SavedState, "auto">) }];
        } catch (e) {
          if (!unreadable.has(path)) console.error(JSON.stringify({ level: "error", msg: `skipped the saved state ${path}: ${(e as Error).message}` }));
          unreadable.add(path);
          return [];
        }
      });
  }

  add(state: { base: Uint8Array; log: Uint8Array[]; tick: number }, auto = false): SavedState {
    mkdirSync(this.dir, { recursive: true });
    const parts = [state.base, ...state.log];
    const data = Buffer.alloc(parts.reduce((n, p) => n + 4 + p.length, 0));
    let at = 0;
    for (const p of parts) {
      data.writeUInt32LE(p.length, at);
      data.set(p, at + 4);
      at += 4 + p.length;
    }
    // Numbered, so names sort oldest first.
    const last = this.list().at(-1);
    const id = String(last ? Number(last.id) + 1 : 1).padStart(6, "0");
    const saved: SavedState = { id, at: Date.now(), tick: state.tick, bytes: data.length, auto };
    // Listed by its JSON file, written last, so a save the disk cuts short isn't listed.
    try {
      writeFileSync(join(this.dir, `${saved.id}.bin`), data);
      atomicWrite(join(this.dir, `${saved.id}.json`), JSON.stringify(saved));
    } catch (e) {
      rmSync(join(this.dir, `${saved.id}.bin`), { force: true });
      throw e;
    }
    this.thin(saved.at);
    return saved;
  }

  /**
   * Drops the saves past the newest `MAX_SAVED_STATES`, the automatic ones `keptAutosaves`
   * doesn't keep at `now`, and data no save lists.
   */
  thin(now: number): void {
    const all = this.list();
    const autos = all.filter((s) => s.auto);
    const kept = new Set(keptAutosaves(autos, now));
    for (const old of [...all.filter((s) => !s.auto).slice(0, -MAX_SAVED_STATES), ...autos.filter((s) => !kept.has(s))]) {
      rmSync(join(this.dir, `${old.id}.bin`), { force: true });
      rmSync(join(this.dir, `${old.id}.json`), { force: true });
    }
    const listed = new Set(this.list().map((s) => `${s.id}.bin`));
    for (const f of existsSync(this.dir) ? readdirSync(this.dir) : []) {
      if (!f.endsWith(".bin") || listed.has(f)) continue;
      const path = join(this.dir, f);
      if (now - statSync(path).mtimeMs > ORPHAN_AFTER) rmSync(path, { force: true });
    }
    if (existsSync(this.dir) && readdirSync(this.dir).length === 0) rmSync(this.dir, { recursive: true, force: true });
  }

  read(id: string): { base: Uint8Array; log: Uint8Array[] } | undefined {
    if (!/^\d{6}$/.test(id) || !existsSync(join(this.dir, `${id}.bin`))) return undefined;
    const data = readFileSync(join(this.dir, `${id}.bin`));
    const parts: Uint8Array[] = [];
    for (let at = 0; at + 4 <= data.length; ) {
      const len = data.readUInt32LE(at);
      parts.push(new Uint8Array(data.subarray(at + 4, at + 4 + len)));
      at += 4 + len;
    }
    const [base = new Uint8Array(0), ...log] = parts;
    return { base, log };
  }
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function readBody(req: IncomingMessage, max = 64 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) req.destroy(new Error("body too large"));
      else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Where public files are served, as on a deployed site.
const PUBLIC_FILES = "/_irt/files/";

/**
 * Serves a public file as the sites Worker does, with its headers, but uncached, so a file an
 * entry replaced or dropped is gone at once.
 */
function servePublicFile(data: LocalData, req: IncomingMessage, res: ServerResponse, name: string): void {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD" }).end("Method not allowed");
    return;
  }
  const file = data.publicFile(name);
  const headers: Record<string, string> = {
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cross-origin-resource-policy": "cross-origin",
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
  };
  if (!file) {
    res.writeHead(404, { ...headers, "content-type": "text/plain; charset=utf-8" }).end("Not found");
    return;
  }
  headers["content-type"] = file.type;
  headers["content-length"] = String(file.body.length);
  if (file.download) headers["content-disposition"] = "attachment";
  res.writeHead(200, headers).end(req.method === "HEAD" ? undefined : file.body);
}

// The sites Worker's types, in workers/sites/src/worker.ts, so a page behaves here as deployed.
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".bin": "application/octet-stream",
};

/** Serves a staged site the way the sites Worker does, including its 404.html, `spa` and COOP and COEP when asked. */
function siteHandler(site: NonNullable<LocalServerOptions["site"]>): (req: IncomingMessage, res: ServerResponse) => void {
  const root = resolve(site.dir);
  const isFile = (path: string) => existsSync(path) && statSync(path).isFile();
  return (req, res) => {
    let url: URL;
    let path: string;
    try {
      url = new URL(req.url ?? "/", "http://x");
      path = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400).end("Bad path");
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" }).end("Method not allowed");
      return;
    }
    if (path === "/api" || path.startsWith("/api/")) {
      res.writeHead(404, { "content-type": PROBLEM_TYPE }).end(JSON.stringify(problem(404, "not_found", "No backend is deployed for this project")));
      return;
    }
    if (path.endsWith("/")) path += "index.html";
    let file = normalize(join(root, path));
    if (!file.startsWith(root + sep)) {
      res.writeHead(400).end("Bad path");
      return;
    }
    let status = 200;
    if (!isFile(file) && !path.endsWith("/index.html")) {
      if (isFile(join(file, "index.html"))) {
        res.writeHead(301, { location: `${url.pathname}/${url.search}` }).end();
        return;
      }
      if (isFile(`${file}.html`)) file = `${file}.html`;
    }
    if (!isFile(file) && site.spa && !extname(path)) file = join(root, "index.html");
    if (!isFile(file)) {
      file = join(root, "404.html");
      status = 404;
    }
    if (!isFile(file)) {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    const headers: Record<string, string> = {
      "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    };
    if (site.crossOriginIsolated) {
      headers["cross-origin-opener-policy"] = "same-origin";
      headers["cross-origin-embedder-policy"] = site.crossOriginIsolated === "credentialless" ? "credentialless" : "require-corp";
    }
    const body = readFileSync(file);
    headers["content-length"] = String(body.length);
    res.writeHead(status, headers).end(req.method === "HEAD" ? undefined : body);
  };
}

/**
 * The origin of the address the server listens on, as another device reaches it: listening on
 * every interface, this machine's network address, as `irt dev` names its project URL.
 */
function reachableOrigin(addr: AddressInfo): string {
  let host = addr.address.includes(":") ? `[${addr.address}]` : addr.address;
  if (addr.address === "0.0.0.0" || addr.address === "::") {
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((a) => a?.family === "IPv4" && !a.internal);
    host = lan?.address ?? "localhost";
  }
  return `http://${host}:${addr.port}`;
}
