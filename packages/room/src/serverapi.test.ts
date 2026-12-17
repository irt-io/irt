import { copyFileSync, mkdtempSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { request, Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@irtio/client";
import { decodeReplayFile } from "@irtio/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineRoom, defineSchema, entity } from "./index.js";
import { DiskStorage } from "./local.js";
import { type LocalServer, startLocalServer } from "./server.js";

const Piece = entity("piece", { x: "f32" }, { writable: ["x"] });
const Secret = entity("secret", { code: "u16" }, { hidden: true });
const Score = entity("score", { round: "u16", badge: "bytes" });
const Hand = entity("hand", { cards: "u8" });
const schema = defineSchema({ state: Score, private: Hand, entities: [Piece, Secret] });
let fetches = 0;
// How the room wakes, which a test sets: after how long, and whether its code throws.
let wakeDelay = 0;
let wakeFails = false;
let woken = 0;
const game = defineRoom({
  schema,
  async onWake() {
    woken++;
    if (wakeDelay > 0) await new Promise((resolve) => setTimeout(resolve, wakeDelay));
    if (wakeFails) throw new Error("can't load");
  },
  onCreate({ room }) {
    room.entities.create(Secret, { code: 42 });
    room.state.badge = new Uint8Array([1, 2, 3]);
  },
  onJoin(conn, { room }) {
    room.entities.create(Piece, { x: 1 }, { owner: conn.player });
    room.private(conn).cards = 7;
  },
  onMessage(m, { room }) {
    const type = (m as { type?: string }).type;
    if (type === "record") room.record({ id: "match-1" });
    else if (type === "stop") room.stopRecording();
    else room.state.round++;
  },
  async fetch(request, { room }) {
    fetches++;
    const url = new URL(request.url);
    if (url.pathname === "/boom") throw new Error("no such move");
    if (url.pathname === "/hang") await new Promise(() => {});
    return Response.json(
      {
        method: request.method,
        path: url.pathname,
        query: url.search,
        round: room.state.round,
        body: await request.text(),
        auth: request.headers.get("authorization"),
        tag: request.headers.get("x-tag"),
      },
      { status: 201, headers: { "x-room": "yes", "set-cookie": "a=b" } },
    );
  },
});

type Answer = { status: number; type: string; headers: Record<string, string | string[] | undefined>; body: string };

function send(url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: opts.method ?? "GET", headers: opts.headers ?? {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode!, type: String(res.headers["content-type"]), headers: res.headers, body: Buffer.concat(chunks).toString("latin1") }));
    });
    req.on("error", reject).end(opts.body);
  });
}

const json = async (url: string, opts?: Parameters<typeof send>[1]) => {
  const res = await send(url, opts);
  return { status: res.status, body: JSON.parse(res.body) };
};

describe("the server API's room routes under irt dev", () => {
  const servers: LocalServer[] = [];
  afterEach(async () => {
    wakeDelay = 0;
    wakeFails = false;
    vi.restoreAllMocks();
    for (const s of servers.splice(0)) await s.close();
  });

  async function start(opts: { project?: string; dataDir?: string; inspector?: boolean; apiTimeout?: number } = {}) {
    const server = await startLocalServer({
      room: game,
      dataDir: opts.dataDir ?? mkdtempSync(join(tmpdir(), "irt-serverapi-")),
      port: 0,
      inspector: opts.inspector ?? true,
      project: opts.project ?? "demo",
      apiTimeout: opts.apiTimeout,
    });
    servers.push(server);
    return server;
  }

  /** Plays a round in room `id`, then hibernates it, as a room that emptied would. */
  async function playThenHibernate(server: LocalServer, id: string) {
    const client = await connect(`${server.url}/demo/${id}`, { schema });
    client.send({ type: "move" });
    await vi.waitFor(() => expect(client.state?.round).toBe(1));
    expect((await send(`${server.url}/v1/dev/rooms/demo/${id}/hibernate`, { method: "POST" })).status).toBe(200);
    await vi.waitFor(() => expect(server.parent.status("demo", id)).toBe("hibernated"));
    client.close();
    return client.player;
  }

  it("lists active rooms, and hibernated ones too with status=all, as the control server does", async () => {
    const server = await start();
    await playThenHibernate(server, "asleep");
    const client = await connect(`${server.url}/demo/awake`, { schema });
    const active = { id: "awake", type: "default", status: "active", build: "local", size: "standard", public: false, meta: null, maxPlayers: null, players: 1, url: `${server.url}/demo/awake` };

    expect(await json(`${server.url}/v1/projects/demo/rooms`)).toEqual({ status: 200, body: { rooms: [active], cursor: null } });
    expect((await json(`${server.url}/v1/projects/demo/rooms?public`)).body.rooms).toEqual([]);
    expect((await json(`${server.url}/v1/projects/demo/rooms?status=all`)).body).toEqual({
      rooms: [{ id: "asleep", status: "hibernated", players: 0, url: `${server.url}/demo/asleep` }, active],
      cursor: null,
    });
    const both = await json(`${server.url}/v1/projects/demo/rooms?status=all&public`);
    expect(both.status).toBe(400);
    expect(both.body).toMatchObject({ status: 400, code: "invalid" });
    expect((await json(`${server.url}/v1/projects/demo/rooms?status=gone`)).body.code).toBe("invalid");
    client.close();
  });

  it("pages every room 500 at a time, by room ID", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "irt-serverapi-"));
    const storage = new DiskStorage(dataDir);
    const ids = Array.from({ length: 501 }, (_, i) => `r${String(i).padStart(3, "0")}`);
    for (const id of ids) storage.writeRecord("demo", id, { created: 0, generation: 0, public: false, meta: null, joinCode: null });
    const server = await start({ dataDir });
    const first = (await json(`${server.url}/v1/projects/demo/rooms?status=all`)).body;
    expect(first.rooms).toHaveLength(500);
    expect(first.cursor).toBe("r499");
    const second = (await json(`${server.url}/v1/projects/demo/rooms?status=all&cursor=${first.cursor}`)).body;
    expect(second).toEqual({ rooms: [{ id: "r500", status: "hibernated", players: 0, url: `${server.url}/demo/r500` }], cursor: null });
  });

  it("shows a hibernated room with its room state's size, without a key and ignoring one given", async () => {
    const server = await start();
    await playThenHibernate(server, "r1");
    const shown = await json(`${server.url}/v1/projects/demo/rooms/r1`, { headers: { authorization: "Bearer irt_key_not_one" } });
    expect(shown).toEqual({
      status: 200,
      body: {
        id: "r1",
        type: "default",
        status: "hibernated",
        build: "local",
        size: "standard",
        public: false,
        joinCode: null,
        meta: null,
        maxPlayers: null,
        players: 0,
        createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
        stateBytes: expect.any(Number),
        alarm: null,
        alarms: [],
        url: `${server.url}/demo/r1`,
      },
    });
    expect(shown.body.stateBytes).toBeGreaterThan(0);
    // It's still hibernated: reading a room doesn't wake it.
    expect(server.parent.status("demo", "r1")).toBe("hibernated");
  });

  it("answers 404 for a room or project it doesn't have, and 400 for a room ID that can't be one", async () => {
    const server = await start();
    const missing = await json(`${server.url}/v1/projects/demo/rooms/nope`);
    expect(missing).toEqual({ status: 404, body: expect.objectContaining({ code: "not_found", detail: "room not found" }) });
    const other = await json(`${server.url}/v1/projects/other-game/rooms`);
    expect(other).toEqual({ status: 404, body: expect.objectContaining({ code: "not_found", detail: "project not found" }) });
    expect((await json(`${server.url}/v1/projects/demo/rooms/a.b`)).status).toBe(400);
    expect((await json(`${server.url}/v1/projects/demo/rooms/nope/state`)).status).toBe(404);
    expect((await json(`${server.url}/v1/projects/demo/settings`)).status).toBe(404);
  });

  it("serves any project's rooms when the build doesn't name its project", async () => {
    const server = await startLocalServer({ room: game, dataDir: mkdtempSync(join(tmpdir(), "irt-serverapi-")), port: 0, inspector: true });
    servers.push(server);
    const client = await connect(`${server.url}/other-game/r1`, { schema });
    expect((await json(`${server.url}/v1/projects/other-game/rooms`)).body.rooms.map((r: { id: string }) => r.id)).toEqual(["r1"]);
    client.close();
  });

  it("sends a request to the room's fetch, waking the room for it, with the headers the hosted API passes on", async () => {
    const server = await start();
    await playThenHibernate(server, "r1");
    const res = await send(`${server.url}/v1/projects/demo/rooms/r1/fetch/turn%2F2?ms=4000`, {
      method: "POST",
      headers: { authorization: "Bearer x", "x-tag": "t", "content-type": "text/plain" },
      body: "go",
    });
    expect(res.status).toBe(201);
    expect(res.headers["x-room"]).toBe("yes");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(JSON.parse(res.body)).toEqual({ method: "POST", path: "/turn%2F2", query: "?ms=4000", round: 1, body: "go", auth: null, tag: "t" });
    expect(server.parent.status("demo", "r1")).toBe("active");

    const root = await json(`${server.url}/v1/projects/demo/rooms/r1/fetch`);
    expect(root.body.path).toBe("/");
    expect((await json(`${server.url}/v1/projects/demo/rooms/r1/fetch/`)).status).toBe(404);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const thrown = await json(`${server.url}/v1/projects/demo/rooms/r1/fetch/boom`);
    logged.mockRestore();
    expect(thrown).toEqual({ status: 500, body: expect.objectContaining({ code: "room_error", detail: "fetch threw: no such move" }) });
    expect((await send(`${server.url}/v1/projects/demo/rooms/r1/fetch/x`, { method: "TRACE" })).status).toBe(405);
    expect((await send(`${server.url}/v1/projects/demo/rooms/r1/fetch/x`, { method: "POST", body: "x".repeat(1024 * 1024 + 1) })).status).toBe(413);
  });

  it("wakes a hibernated room to read its state, and refuses messages to a room with room code", async () => {
    const server = await start();
    await playThenHibernate(server, "r1");
    expect(await json(`${server.url}/v1/projects/demo/rooms/r1/state`)).toEqual({ status: 200, body: { round: 1, badge: expect.anything() } });
    const meta = await json(`${server.url}/v1/projects/demo/rooms/r1/state?meta=1`);
    expect(meta.body).toMatchObject({ state: { round: 1 }, tick: expect.any(Number) });
    const message = await json(`${server.url}/v1/projects/demo/rooms/r1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: { type: "x" } }),
    });
    expect(message).toEqual({ status: 422, body: expect.objectContaining({ code: "room_error", detail: expect.stringMatching(/fetch/) }) });
    expect((await json(`${server.url}/v1/projects/demo/rooms/r1/messages`, { method: "POST", body: "{}" })).status).toBe(415);
  });

  it("answers 503 once a room it woke stops, without waking it again", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "irt-serverapi-"));
    const first = await start({ dataDir });
    await playThenHibernate(first, "r1");
    await first.close();
    servers.splice(servers.indexOf(first), 1);
    const failing = defineRoom({
      ...game,
      onWake() {
        throw new Error("can't load");
      },
    });
    const server = await startLocalServer({ room: failing, dataDir, port: 0, inspector: true, project: "demo" });
    servers.push(server);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await json(`${server.url}/v1/projects/demo/rooms/r1/state`);
    logged.mockRestore();
    expect(res).toEqual({ status: 503, body: expect.objectContaining({ code: "unavailable", detail: "the room could not be woken" }) });
  });

  it("gives an active room's profile, and doesn't wake a hibernated one for it", async () => {
    const server = await start();
    await playThenHibernate(server, "r1");
    const asleep = await json(`${server.url}/v1/projects/demo/rooms/r1/profile`);
    expect(asleep).toEqual({ status: 409, body: expect.objectContaining({ code: "room_not_active" }) });
    expect(server.parent.status("demo", "r1")).toBe("hibernated");
    const client = await connect(`${server.url}/demo/r1`, { schema });
    const profile = await json(`${server.url}/v1/projects/demo/rooms/r1/profile`);
    expect(profile.status).toBe(200);
    expect(profile.body).toMatchObject({ window: expect.any(Number), profile: expect.any(Object), hooks: { onCreate: expect.any(Number), onWake: expect.any(Number) } });
    client.close();
  });

  it("shows a room's alarms, earliest first, from the running room or else its room state as last saved", async () => {
    const server = await start();
    const client = await connect(`${server.url}/demo/r1`, { schema });
    await vi.waitFor(() => expect(client.state).toBeDefined());
    const soon = Date.now() + 60_000;
    const later = Date.now() + 3_600_000;
    const room = server.parent.host.room("demo", "r1")!;
    room.setAlarm(later, { name: "season-end" });
    room.setAlarm(soon);
    const iso = (ms: number) => new Date(ms).toISOString();
    const alarms = { alarm: iso(soon), alarms: [{ name: "", at: iso(soon) }, { name: "season-end", at: iso(later) }] };
    expect((await json(`${server.url}/v1/projects/demo/rooms/r1`)).body).toMatchObject({ status: "active", ...alarms });
    expect((await json(`${server.url}/v1/dev/rooms/demo/r1`)).body.alarms).toEqual([{ name: "", at: soon }, { name: "season-end", at: later }]);
    expect((await send(`${server.url}/v1/dev/rooms/demo/r1/hibernate`, { method: "POST" })).status).toBe(200);
    await vi.waitFor(() => expect(server.parent.status("demo", "r1")).toBe("hibernated"));
    expect((await json(`${server.url}/v1/projects/demo/rooms/r1`)).body).toMatchObject({ status: "hibernated", ...alarms });
    expect((await json(`${server.url}/v1/dev/rooms/demo/r1/stored`)).body.alarms).toEqual([{ name: "", at: soon }, { name: "season-end", at: later }]);
    client.close();
  });

  it("records a room's profile on the inspector's route until it's stopped, through a hibernation and wake, without waking the room", async () => {
    const server = await start();
    const url = `${server.url}/v1/dev/rooms/demo/r1/profile/recording`;
    expect((await json(url, { method: "POST" })).status).toBe(404);
    await playThenHibernate(server, "r1");
    // The HTTP API's routes behave as deployed, which records nothing.
    expect((await json(`${server.url}/v1/projects/demo/rooms/r1/profile/recording`, { method: "POST" })).status).toBe(404);
    // Pages elsewhere can't start one through your browser.
    expect((await send(url, { method: "POST", headers: { origin: "https://elsewhere.example" } })).status).toBe(403);
    const started = await json(url, { method: "POST" });
    expect(started).toEqual({ status: 200, body: { startedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) } });
    expect(server.parent.status("demo", "r1")).toBe("hibernated");
    expect(await json(url, { method: "POST" })).toEqual({
      status: 409,
      body: expect.objectContaining({ code: "conflict", detail: expect.stringMatching(/has recorded a profile since .*; stop it with `irt rooms profile r1 --stop` or the inspector's Stop recording button$/) }),
    });
    await playThenHibernate(server, "r1");
    const soFar = await json(url);
    expect(soFar).toEqual({
      status: 200,
      body: {
        startedAt: started.body.startedAt,
        duration: expect.any(Number),
        profile: expect.objectContaining({ onWake: expect.objectContaining({ count: 1 }), onJoin: expect.objectContaining({ count: 1 }), onMessage: expect.objectContaining({ count: 1 }) }),
        hooks: { onCreate: expect.any(Number), onWake: expect.any(Number) },
      },
    });
    expect(soFar.body.profile.onCreate).toBeUndefined();
    expect(server.parent.status("demo", "r1")).toBe("hibernated");
    const stopped = await json(url, { method: "DELETE" });
    expect(stopped.body.profile.onMessage.count).toBe(1);
    expect(await json(url, { method: "DELETE" })).toEqual({ status: 409, body: expect.objectContaining({ code: "conflict", detail: "room demo/r1 isn't recording a profile" }) });
    expect((await json(url, { method: "PUT" })).status).toBe(405);
  });

  it("ends every recording, and forgets the hooks' last runs, when the room host restarts", async () => {
    const server = await start();
    await playThenHibernate(server, "r1");
    const url = `${server.url}/v1/dev/rooms/demo/r1/profile/recording`;
    expect((await json(url, { method: "POST" })).status).toBe(200);
    expect((await send(`${server.url}/v1/dev/host/restart`, { method: "POST" })).status).toBe(200);
    expect((await json(url)).status).toBe(409);
    expect((await json(`${server.url}/v1/dev/rooms/demo/r1/stored`)).body.hooks).toEqual({});
  });

  it("gives null alarms for room state that doesn't decode", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "irt-serverapi-"));
    const server = await start({ dataDir });
    await playThenHibernate(server, "r1");
    writeFileSync(join(dataDir, "rooms", "demo", "r1", "base"), Buffer.from([9, 9, 9]));
    expect((await json(`${server.url}/v1/projects/demo/rooms/r1`)).body).toMatchObject({ status: "hibernated", alarm: null, alarms: null });
  });

  it("lists a room's replays with what the control server records of them, and downloads one", async () => {
    const server = await start();
    const client = await connect(`${server.url}/demo/r1`, { schema });
    client.send({ type: "record" });
    client.send({ type: "move" });
    await vi.waitFor(() => expect(client.state?.round).toBe(1));
    const recording = (await json(`${server.url}/v1/projects/demo/rooms/r1/replays`)).body.replays;
    expect(recording).toEqual([
      {
        id: "match-1",
        room: "r1",
        generation: 1,
        build: "local",
        tickRate: expect.any(Number),
        startedAt: expect.any(String),
        endedAt: null,
        firstTick: expect.any(Number),
        lastTick: expect.any(Number),
        bytes: expect.any(Number),
        expiresAt: expect.any(String),
      },
    ]);
    client.send({ type: "stop" });
    await vi.waitFor(async () => expect((await json(`${server.url}/v1/projects/demo/rooms/r1/replays/match-1`)).body.endedAt).toEqual(expect.any(String)));
    const replay = (await json(`${server.url}/v1/projects/demo/rooms/r1/replays/match-1`)).body;
    expect(Date.parse(replay.expiresAt) - Date.parse(replay.endedAt)).toBe(24 * 3600_000);

    const file = await send(`${server.url}/v1/projects/demo/rooms/r1/replays/match-1/file`);
    expect(file.type).toBe("application/octet-stream");
    expect(file.headers["content-disposition"]).toBe('attachment; filename="r1-match-1.irtr"');
    expect(Buffer.byteLength(file.body, "latin1")).toBe(replay.bytes);
    expect(decodeReplayFile(new Uint8Array(Buffer.from(file.body, "latin1"))).chunks.length).toBeGreaterThan(0);
    expect((await json(`${server.url}/v1/projects/demo/rooms/r1/replays/nope`)).status).toBe(404);
    expect((await json(`${server.url}/v1/projects/demo/rooms/r2/replays`)).body).toEqual({ replays: [] });
    client.close();
  });

  it("refuses browsers as the hosted API refuses a request without a key, before waking the room or running its fetch", async () => {
    const server = await start();
    await playThenHibernate(server, "r1");
    const before = fetches;
    const browsers: Record<string, string>[] = [
      { origin: "http://localhost:5173" },
      { origin: server.url },
      { origin: "null" },
      { "sec-fetch-site": "same-origin" },
      { "sec-fetch-dest": "image" },
      // A navigation, such as a link followed or an address typed.
      { "sec-fetch-dest": "document", "sec-fetch-site": "none" },
      // Safari before 16.4, which sends no Sec-Fetch headers.
      { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.3 Safari/605.1.15" },
    ];
    for (const headers of browsers) {
      for (const path of ["/rooms/r1/fetch/turn", "/rooms/r1/state", "/rooms", "/rooms/r1"]) {
        const res = await send(`${server.url}/v1/projects/demo${path}`, { headers });
        expect(res.status).toBe(401);
        expect(JSON.parse(res.body)).toMatchObject({ code: "unauthorized", detail: "missing or invalid credentials" });
        expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      }
    }
    expect(
      (await send(`${server.url}/v1/projects/demo/rooms/r1/messages`, { method: "POST", headers: { origin: "http://localhost:5173", "content-type": "application/json" }, body: "{}" })).status,
    ).toBe(401);
    // A form another site posts, which needs no preflight.
    const form = { origin: "https://elsewhere.example", "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" };
    expect((await send(`${server.url}/v1/projects/demo/rooms/r1/fetch/turn`, { method: "POST", headers: form, body: "a=1" })).status).toBe(401);
    for (const method of ["PUT", "DELETE"]) {
      expect((await send(`${server.url}/v1/projects/demo/rooms/r1/fetch/turn`, { method, headers: { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" } })).status).toBe(401);
    }
    expect(fetches).toBe(before);
    expect(server.parent.status("demo", "r1")).toBe("hibernated");
    // Node's fetch sends Sec-Fetch-Mode on every request, so a script using it isn't a browser.
    const fromNode = await fetch(`${server.url}/v1/projects/demo/rooms/r1`);
    expect(fromNode.status).toBe(200);
    for (const method of ["PUT", "DELETE"]) {
      const preflight = await send(`${server.url}/v1/projects/demo/rooms/r1/fetch/turn`, { method: "OPTIONS", headers: { origin: "http://localhost:5173", "access-control-request-method": method } });
      expect(preflight.status).toBe(405);
      expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();
      expect(preflight.headers["access-control-allow-methods"]).toBeUndefined();
    }
  });

  it("answers only on localhost, and is off without the inspector", async () => {
    const server = await start();
    expect((await send(`${server.url}/v1/projects/demo/rooms`, { headers: { host: "attacker.example:7350" } })).status).toBe(403);
    expect((await send(`${server.url}/v1/projects/demo/rooms`, { headers: { host: "LOCALHOST:7350" } })).status).toBe(200);
    const off = await start({ inspector: false });
    expect((await send(`${off.url}/v1/projects/demo/rooms`)).status).toBe(404);
  });

  it("refuses another machine that names localhost, as one could with IRT_HOSTNAME=0.0.0.0", async () => {
    const server = await start();
    // As a request from another machine on the network would arrive.
    const emit = Server.prototype.emit;
    vi.spyOn(Server.prototype, "emit").mockImplementation(function (this: Server, event: string | symbol, ...args: unknown[]) {
      if (event === "connection") Object.defineProperty(args[0], "remoteAddress", { value: "192.168.1.20" });
      return emit.apply(this, [event, ...args] as Parameters<typeof emit>);
    });
    for (const path of ["/v1/projects/demo/rooms", "/v1/dev/rooms"]) {
      const res = await send(`${server.url}${path}`, { headers: { host: "localhost" } });
      expect(res.status).toBe(403);
      expect(JSON.parse(res.body).detail).toMatch(/only requests from this machine/);
    }
  });

  it("routes as the hosted API, on the path as sent", async () => {
    const server = await start();
    await playThenHibernate(server, "r1");
    const before = fetches;
    expect((await send(`${server.url}/v1/projects//demo/rooms/r1/fetch/x`)).status).toBe(404);
    expect((await send(`${server.url}/v1/projects/demo//rooms/r1`)).status).toBe(404);
    expect((await send(`${server.url}/v1/projects/demo/rooms/r1/%66etch/x`)).status).toBe(404);
    expect(fetches).toBe(before);
    // An encoded room ID is the room's, and the path below /fetch is passed on as sent.
    const encoded = await json(`${server.url}/v1/projects/demo/rooms/r%31/fetch/a%2Fb//c`);
    expect(encoded).toMatchObject({ status: 201, body: { path: "/a%2Fb//c" } });
  });

  it("gives each call its own deadline over the wake and the call, as the router does", async () => {
    const server = await start({ apiTimeout: 400 });
    await playThenHibernate(server, "r1");
    wakeDelay = 600;
    const first = json(`${server.url}/v1/projects/demo/rooms/r1/state`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Waits on the same wake, until its own deadline.
    const later = json(`${server.url}/v1/projects/demo/rooms/r1/state`);
    expect(await first).toEqual({ status: 504, body: expect.objectContaining({ code: "timeout", detail: "the room did not answer in time" }) });
    expect(await later).toMatchObject({ status: 200, body: { round: 1 } });
    expect(woken).toBeGreaterThan(0);

    // A call the room doesn't answer is forgotten at its deadline.
    const calls = (server.parent as unknown as { apiCalls: Map<number, unknown> }).apiCalls;
    expect((await json(`${server.url}/v1/projects/demo/rooms/r1/fetch/hang`)).status).toBe(504);
    expect(calls.size).toBe(0);
  });

  it("ends a wake and the calls waiting on it when the server closes", async () => {
    const server = await start();
    await playThenHibernate(server, "r1");
    wakeDelay = 1000;
    const waiting = send(`${server.url}/v1/projects/demo/rooms/r1/state`).catch(() => undefined);
    await vi.waitFor(() => expect(server.parent.status("demo", "r1")).toBe("waking"));
    const at = Date.now();
    servers.splice(servers.indexOf(server), 1);
    await server.close();
    expect(Date.now() - at).toBeLessThan(900);
    const answered = await waiting;
    if (answered) expect(answered.status).toBe(503);
    const wakes = woken;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(woken).toBe(wakes);
  });

  it("holds a failed wake a moment, but not past the room waking, and wakes it again after", async () => {
    const server = await start();
    await playThenHibernate(server, "r1");
    wakeFails = true;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await json(`${server.url}/v1/projects/demo/rooms/r1/state`)).status).toBe(503);
    expect(server.parent.status("demo", "r1")).toBe("stopped");
    // Woken another way within the hold, the room answers.
    wakeFails = false;
    expect((await send(`${server.url}/v1/dev/rooms/demo/r1/wake`, { method: "POST" })).status).toBe(200);
    await vi.waitFor(() => expect(server.parent.status("demo", "r1")).toBe("active"));
    expect((await json(`${server.url}/v1/projects/demo/rooms/r1/state`)).status).toBe(200);

    // Once the hold is over, a call wakes a room that failed again.
    await playThenHibernate(server, "r2");
    wakeFails = true;
    expect((await json(`${server.url}/v1/projects/demo/rooms/r2/state`)).status).toBe(503);
    wakeFails = false;
    const wakes = woken;
    expect((await json(`${server.url}/v1/projects/demo/rooms/r2/state`)).status).toBe(503);
    expect(woken).toBe(wakes);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect((await json(`${server.url}/v1/projects/demo/rooms/r2/state`)).status).toBe(200);
    expect(woken).toBe(wakes + 1);
    logged.mockRestore();
  });

  it("wakes a room once for calls that come together, and fails them all once when it stops as it wakes", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "irt-serverapi-"));
    const first = await start({ dataDir });
    await playThenHibernate(first, "r1");
    await playThenHibernate(first, "r2");
    await first.close();
    servers.splice(servers.indexOf(first), 1);
    let wakes = 0;
    const failing = defineRoom({
      ...game,
      onWake(_wake, { room }) {
        wakes++;
        if (room.id === "r2") throw new Error("can't load");
      },
    });
    const server = await startLocalServer({ room: failing, dataDir, port: 0, inspector: true, project: "demo" });
    servers.push(server);
    const together = await Promise.all([1, 2, 3, 4].map(() => json(`${server.url}/v1/projects/demo/rooms/r1/state`)));
    expect(together.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(wakes).toBe(1);

    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = await Promise.all([1, 2, 3, 4].map(() => json(`${server.url}/v1/projects/demo/rooms/r2/state`)));
    const again = await json(`${server.url}/v1/projects/demo/rooms/r2/state`);
    logged.mockRestore();
    for (const r of [...failed, again]) expect(r).toEqual({ status: 503, body: expect.objectContaining({ code: "unavailable", detail: "the room could not be woken" }) });
    expect(wakes).toBe(2);

    // A room that stopped is hibernated to the server API, as the router holds no stopped room.
    expect(server.parent.status("demo", "r2")).toBe("stopped");
    expect((await json(`${server.url}/v1/projects/demo/rooms/r2`)).body).toMatchObject({ status: "hibernated", players: 0 });
    expect((await json(`${server.url}/v1/projects/demo/rooms?status=all`)).body.rooms.find((r: { id: string }) => r.id === "r2")).toEqual({
      id: "r2",
      status: "hibernated",
      players: 0,
      url: `${server.url}/demo/r2`,
    });
    expect((await json(`${server.url}/v1/projects/demo/rooms`)).body.rooms.map((r: { id: string }) => r.id)).toEqual(["r1"]);
    expect((await json(`${server.url}/v1/dev/stored`)).body.rooms).toEqual([{ project: "demo", id: "r2", status: "stopped" }]);
  });

  it("refuses a message's body as the hosted API does, before waking the room", async () => {
    const server = await start();
    await playThenHibernate(server, "r1");
    const url = `${server.url}/v1/projects/demo/rooms/r1/messages`;
    expect((await send(url, { method: "POST", body: '{"message":1}' })).status).toBe(415);
    expect((await send(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{" })).status).toBe(400);
    expect((await send(url, { method: "POST", headers: { "content-type": "application/json" }, body: "[1]" })).status).toBe(422);
    expect((await send(url, { method: "POST", headers: { "content-type": "application/json" }, body: `"${"x".repeat(2 * 1024 * 1024)}"` })).status).toBe(413);
    expect(server.parent.status("demo", "r1")).toBe("hibernated");
  });

  it("lists a replay without its info, and leaves out a replay file that doesn't decode", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "irt-serverapi-"));
    const server = await start({ dataDir });
    const client = await connect(`${server.url}/demo/r1`, { schema });
    client.send({ type: "record" });
    client.send({ type: "move" });
    await vi.waitFor(() => expect(client.state?.round).toBe(1));
    client.send({ type: "stop" });
    await vi.waitFor(async () => expect((await json(`${server.url}/v1/projects/demo/rooms/r1/replays/match-1`)).body.endedAt).toEqual(expect.any(String)));
    const replays = join(dataDir, "replays", "demo", "r1");
    // A copy has no info kept beside it, as a replay recorded before irt dev kept it.
    copyFileSync(join(replays, "match-1"), join(replays, "copy"));
    truncateSync(join(replays, "match-1"), statSync(join(replays, "match-1")).size - 3);
    writeFileSync(join(replays, "stray"), "not a replay");
    const listed = await json(`${server.url}/v1/projects/demo/rooms/r1/replays`);
    expect(listed.status).toBe(200);
    expect(listed.body.replays).toEqual([expect.objectContaining({ id: "copy", generation: 0, build: "local", endedAt: expect.any(String) })]);
    expect((await json(`${server.url}/v1/projects/demo/rooms/r1/replays/match-1`)).status).toBe(404);

    // What a file said is kept while it's the same length and starts the same: past its header,
    // a change of the same length isn't read again, and one that changes its length is.
    const copy = join(replays, "copy");
    const bytes = readFileSync(copy);
    writeFileSync(copy, Buffer.concat([bytes.subarray(0, 64), Buffer.alloc(bytes.length - 64, 0xff)]));
    expect((await json(`${server.url}/v1/projects/demo/rooms/r1/replays/copy`)).status).toBe(200);
    truncateSync(copy, bytes.length - 3);
    expect((await json(`${server.url}/v1/projects/demo/rooms/r1/replays/copy`)).status).toBe(404);
    client.close();
  });
});

describe("the inspector's stored room state", () => {
  const servers: LocalServer[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.close();
  });

  it("decodes a hibernated room's state, private state, entities and the kinds it was saved with, read-only, and names the projects to list", async () => {
    const server = await startLocalServer({ room: game, dataDir: mkdtempSync(join(tmpdir(), "irt-stored-")), port: 0, inspector: true, project: "demo" });
    servers.push(server);
    const client = await connect(`${server.url}/demo/r1`, { schema });
    client.send({ type: "move" });
    await vi.waitFor(() => expect(client.state?.round).toBe(1));
    expect((await send(`${server.url}/v1/dev/rooms/demo/r1/hibernate`, { method: "POST" })).status).toBe(200);
    await vi.waitFor(() => expect(server.parent.status("demo", "r1")).toBe("hibernated"));

    expect((await json(`${server.url}/v1/dev/rooms`)).body).toMatchObject({ rooms: [] });
    expect((await json(`${server.url}/v1/dev/stored`)).body).toEqual({ rooms: [{ project: "demo", id: "r1", status: "hibernated" }] });
    const stored = (await json(`${server.url}/v1/dev/rooms/demo/r1/stored`)).body;
    expect(stored).toEqual({
      project: "demo",
      id: "r1",
      type: "default",
      generation: 1,
      status: "hibernated",
      bytes: expect.any(Number),
      maxRoomState: 8 * 1024 * 1024,
      version: 1,
      declared: [
        { name: "score", fields: [{ name: "round", type: "u16" }, { name: "badge", type: "bytes" }] },
        { name: "hand", fields: [{ name: "cards", type: "u8" }] },
        { name: "piece", fields: [{ name: "x", type: "f32" }] },
        { name: "secret", fields: [{ name: "code", type: "u16" }] },
      ],
      tick: expect.any(Number),
      savedAt: expect.any(Number),
      alarms: [],
      hooks: { onCreate: expect.any(Number) },
      recording: null,
      state: { round: 1, badge: "<3 bytes>" },
      private: { [client.player]: { cards: 7 } },
      entities: expect.arrayContaining([
        { id: expect.any(Number), kind: "secret", owner: null, hidden: true, values: { code: 42 } },
        { id: expect.any(Number), kind: "piece", owner: client.player, values: { x: 1 }, hidden: false },
      ]),
    });
    expect((await json(`${server.url}/v1/dev/rooms/demo/r1/stored?bytes=1`)).body.state.badge).toBe("AQID");
    expect(server.parent.status("demo", "r1")).toBe("hibernated");
    expect((await json(`${server.url}/v1/dev/rooms/demo/nope/stored`)).status).toBe(404);
    client.close();
  });

  it("names its data directory and project, for irt dev's CLI to know it", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "irt-stored-"));
    const server = await startLocalServer({ room: game, dataDir, port: 0, inspector: true, project: "demo" });
    servers.push(server);
    expect((await json(`${server.url}/v1/dev/host`)).body).toEqual({ dataDir, project: "demo" });
  });

  it("answers 422 for room state that doesn't decode", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "irt-stored-"));
    const server = await startLocalServer({ room: game, dataDir, port: 0, inspector: true, project: "demo" });
    servers.push(server);
    const client = await connect(`${server.url}/demo/r1`, { schema });
    await vi.waitFor(() => expect(client.state).toBeDefined());
    expect((await send(`${server.url}/v1/dev/rooms/demo/r1/hibernate`, { method: "POST" })).status).toBe(200);
    await vi.waitFor(() => expect(server.parent.status("demo", "r1")).toBe("hibernated"));
    writeFileSync(join(dataDir, "rooms", "demo", "r1", "base"), Buffer.from([9, 9, 9]));
    const stored = await json(`${server.url}/v1/dev/rooms/demo/r1/stored`);
    expect(stored).toEqual({ status: 422, body: expect.objectContaining({ code: "invalid", detail: expect.stringMatching(/^room demo\/r1's state doesn't decode/) }) });
    client.close();
  });

  it("refuses requests from other pages, by Origin or else by Sec-Fetch-Site", async () => {
    const server = await startLocalServer({ room: game, dataDir: mkdtempSync(join(tmpdir(), "irt-stored-")), port: 0, inspector: true, project: "demo" });
    servers.push(server);
    const status = async (headers: Record<string, string>) => (await send(`${server.url}/v1/dev/rooms`, { headers })).status;
    expect(await status({ "sec-fetch-site": "cross-site" })).toBe(403);
    expect(await status({ "sec-fetch-site": "same-site" })).toBe(403);
    expect(await status({ origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" })).toBe(403);
    expect(await status({ origin: "null" })).toBe(403);
    expect(await status({ "sec-fetch-site": "none" })).toBe(200);
    expect(await status({ "sec-fetch-site": "same-origin" })).toBe(200);
    // The dev panel in a page a dev server of its own serves.
    expect(await status({ origin: "http://localhost:5173", "sec-fetch-site": "cross-site" })).toBe(200);
  });
});
