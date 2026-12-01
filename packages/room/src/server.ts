import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, resolve, sep } from "node:path";
import { WebSocketServer } from "ws";
import { DATA_STATUS, type DataReply, MAX_DATA_REQUEST, PROBLEM_TYPE, type ProjectSettings, problem } from "@irtio/protocol";
import { LocalData } from "./data.js";
import { Playbacks, RECORDED_TYPES, type InputRecording } from "./playback.js";
import { DiskStorage, type LiveKit, LocalError, LocalParent, type LocalParentOptions, localKey, type RoomPath } from "./local.js";

const INSPECTOR_PAGE = new URL("../inspector.html", import.meta.url);
/** A room URL's path: a project slug as the control server allows one, and a room ID. */
const ROOM_PATH = /^\/([a-z](?:[a-z0-9]|-(?=[a-z0-9])){2,39})\/([A-Za-z0-9_-]{1,64})$/;

/** The room a room URL's path names, or undefined for any other path. */
export function roomPath(pathname: string): RoomPath | undefined {
  const m = ROOM_PATH.exec(pathname);
  return m ? { project: m[1]!, room: m[2]! } : undefined;
}

export interface LocalServer {
  /** The router address for client config, such as `http://127.0.0.1:7350`. */
  readonly url: string;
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
  /** Verify player tokens. Without them, the key in `dataDir` verifies them as well. */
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
  /** How often, in milliseconds, the inspector saves each awake room's changed state on its own; `AUTOSAVE_INTERVAL` by default. */
  autosaveInterval?: number;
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
  const data = new LocalData({ path: join(opts.dataDir, "data.sqlite") });
  const parent = new LocalParent({
    data,
    room: opts.room,
    rooms: opts.rooms,
    storage: new DiskStorage(opts.dataDir),
    signingKeys: opts.signingKeys ?? [guestKey],
    guestKey,
    settings: opts.settings,
    livekit: opts.livekit,
    trace: opts.inspector === true,
  });
  const playbacks = new Playbacks(parent);
  // The hash of each room's state when it was last saved on its own, so an unchanged room isn't saved again.
  const autosaved = new Map<string, string>();
  const autosave = opts.inspector
    ? setInterval(() => {
        for (const r of parent.runningRooms()) {
          if (r.status !== "active") continue;
          const state = parent.roomState(r.project, r.id);
          if (!state) continue;
          const hash = createHash("sha256").update(state.base);
          for (const batch of state.log) hash.update(batch);
          const digest = hash.digest("hex");
          if (autosaved.get(`${r.project}/${r.id}`) === digest) continue;
          autosaved.set(`${r.project}/${r.id}`, digest);
          new SavedStates(opts.dataDir, { project: r.project, room: r.id }).add(state, true);
        }
      }, opts.autosaveInterval ?? AUTOSAVE_INTERVAL)
    : undefined;
  autosave?.unref();
  let draining = false;
  const http = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0]!;
    if (path === "/healthz") {
      res.writeHead(draining ? 503 : 200, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end(draining ? "draining" : "ok");
    } else if (req.method === "GET" && roomPath(path) && req.headers.accept?.includes("json")) {
      // A client resolving the room URL first, as it does with the room resolver: there's
      // nothing to resolve, so it dials here.
      res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" }).end();
    } else if (opts.inspector && path.startsWith("/v1/dev/")) serveInspector(parent, playbacks, opts.dataDir, req, res);
    else if (site && !path.startsWith("/v1/")) site(req, res);
    else void serveHttp(parent, req, res);
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  http.on("upgrade", (req, socket, head) => {
    const pathname = new URL(req.url ?? "/", "http://x").pathname;
    const room = roomPath(pathname);
    if (!room) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const handle = parent.accept(
        {
          send: (data) => ws.send(data),
          close: (code, reason) => ws.close(code, reason),
        },
        room,
      );
      ws.on("message", (data, isBinary) => {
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
  const close = async () => {
    clearInterval(autosave);
    playbacks.close();
    parent.close();
    data.close();
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  };
  return {
    url: `http://${addr.address.includes(":") ? `[${addr.address}]` : addr.address}:${addr.port}`,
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
      let body: { project?: unknown; id?: unknown; type?: unknown; public?: unknown; joinCode?: unknown; meta?: unknown; maxPlayers?: unknown };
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
      return reply(
        200,
        parent.createRoom(body.project, {
          id: body.id as string | undefined,
          type: (body.type ?? undefined) as string | undefined,
          public: body.public === true,
          joinCode: body.joinCode === true,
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
      if (typeof sub !== "string" && (auth || !parent.settings.players.readLeaderboardsWithoutToken)) return unauthorized();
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
 * The inspector's page and JSON. Without CORS headers, and only for a loopback Host, so a web
 * page elsewhere can't read private state through the browser, by DNS rebinding included.
 */
function serveInspector(parent: LocalParent, playbacks: Playbacks, dataDir: string, req: IncomingMessage, res: ServerResponse): void {
  // The dev panel runs in the game's page, which a dev server of its own may serve on another
  // port, so loopback origins may read and post; other origins get no CORS headers.
  const origin = req.headers.origin;
  const loopbackOrigin = origin !== undefined && isLoopbackOrigin(origin);
  if (loopbackOrigin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Vary", "Origin");
  }
  const reply = (status: number, body: unknown): void => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body));
  };
  const fail = (status: number, code: string, message: string): void => {
    res.writeHead(status, { "Content-Type": PROBLEM_TYPE, "Cache-Control": "no-store" }).end(JSON.stringify(problem(status, code, message)));
  };
  const host = (req.headers.host ?? "").replace(/:\d+$/, "");
  if (!LOOPBACK.has(host)) return fail(403, "forbidden", "the inspector answers only on localhost");
  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }
  let parts: string[];
  try {
    parts = new URL(req.url ?? "/", "http://x").pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return fail(400, "invalid", "bad path");
  }
  // A cross-origin form can post without a preflight, so a post must come from a loopback page or a script with no Origin.
  if (req.method === "POST" && origin !== undefined && !loopbackOrigin) return fail(403, "forbidden", "the dev endpoints take posts only from localhost pages");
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
            reply(201, recordings.add(recording));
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
      return parent.sleep(project, id) ? reply(200, { sleeping: true }) : fail(409, "conflict", `room ${project}/${id} is ${status ?? "not created"}, not active, or its alarm is near`);
    }
    if (action === "wake" && parts.length === 6 && req.method === "POST") {
      if (status !== "hibernated") return fail(409, "conflict", `room ${project}/${id} is ${status ?? "not created"}, not hibernated`);
      parent.wake(project, id);
      return reply(200, { waking: true });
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
  if (parts.length === 5 && parts[2] === "rooms") {
    const room = parent.inspectRoom(parts[3]!, parts[4]!);
    return room ? reply(200, room) : fail(404, "not_found", `room ${parts[3]}/${parts[4]} isn't running`);
  }
  fail(404, "not_found", "no such endpoint");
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
  { upTo: 2 * 60_000, every: 10_000 },
  { upTo: 10 * 60_000, every: 30_000 },
  { upTo: 60 * 60_000, every: 2 * 60_000 },
];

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
 * wider span.
 */
export function keptAutosaves<T extends { at: number }>(saves: readonly T[], now: number): T[] {
  const seen = new Set<string>();
  const sorted = [...saves].sort((a, b) => a.at - b.at);
  return sorted.filter((s, i) => {
    if (i === sorted.length - 1) return true;
    const age = now - s.at;
    const span = AUTOSAVE_SPANS.find((p) => age <= p.upTo);
    if (!span) return false;
    const key = `${span.every}:${Math.floor(s.at / span.every)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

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
    writeFileSync(join(this.dir, `${id}.json`), JSON.stringify(saved));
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
      .map((f) => ({ auto: false, ...(JSON.parse(readFileSync(join(this.dir, f), "utf8")) as Omit<SavedState, "auto">) }));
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
    writeFileSync(join(this.dir, `${saved.id}.bin`), data);
    writeFileSync(join(this.dir, `${saved.id}.json`), JSON.stringify(saved));
    const all = this.list();
    const autos = all.filter((s) => s.auto);
    const kept = new Set(keptAutosaves(autos, saved.at));
    for (const old of [...all.filter((s) => !s.auto).slice(0, -MAX_SAVED_STATES), ...autos.filter((s) => !kept.has(s))]) {
      rmSync(join(this.dir, `${old.id}.bin`), { force: true });
      rmSync(join(this.dir, `${old.id}.json`), { force: true });
    }
    return saved;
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

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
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
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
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
