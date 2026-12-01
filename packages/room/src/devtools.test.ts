import { mkdtempSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@irtio/client";
import { TestClock } from "@irtio/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostFrame } from "./frames.js";
import { type HostStats, RoomHost, STATS_INTERVAL } from "./host.js";
import { encodeClient, FLAG_JSON, PROTOCOL_VERSION } from "@irtio/protocol";
import { defineCalls, defineRoom, defineSchema, defineStepper, entity } from "./index.js";
import { PHASES, TickProfile } from "./profile.js";
import { keptAutosaves, type LocalServer, MAX_RECORDINGS, MAX_SAVED_STATES, startLocalServer } from "./server.js";


describe("tick profile", () => {
  it("summarizes a window's samples as count, total, p50, p95 and max, then starts over", () => {
    const p = new TickProfile();
    const onTick = PHASES.indexOf("onTick");
    let at = 0;
    for (let ms = 100; ms >= 1; ms--) {
      p.add(onTick, at, at + ms);
      at += ms;
    }
    p.add(PHASES.indexOf("call"), at, at + 0.25);
    expect(p.take()).toEqual({
      onTick: { count: 100, total: 5050, self: 5050, p50: 50, p95: 95, max: 100 },
      call: { count: 1, total: 0.25, self: 0.25, p50: 0.25, p95: 0.25, max: 0.25 },
    });
    expect(p.take()).toEqual({});
  });

  it("keeps count, total and max exact past the samples it keeps, with percentiles from the latest", () => {
    const p = new TickProfile();
    p.add(0, 0, 1000);
    for (let i = 0; i < 1000; i++) p.add(0, 1000 + i, 1001 + i);
    expect(p.take()).toEqual({ tick: { count: 1001, total: 2000, self: 2000, p50: 1, p95: 1, max: 1000 } });
  });

  it("leaves the phases that ran inside a phase out of its own time, so own times add up to the room's", () => {
    const p = new TickProfile();
    const [tick, bots, flush, interest, timers, onAlarm] = ["tick", "bots", "flush", "interest", "timers", "onAlarm"].map((n) => PHASES.indexOf(n as never));
    p.add(bots!, 0, 3);
    p.add(interest!, 6, 8);
    p.add(flush!, 4, 9);
    p.add(tick!, 0, 10);
    p.add(onAlarm!, 12, 13);
    p.add(timers!, 11, 15);
    const summary = p.take();
    expect(summary.tick).toMatchObject({ total: 10, self: 2 });
    expect(summary.bots).toMatchObject({ total: 3, self: 3 });
    expect(summary.flush).toMatchObject({ total: 5, self: 3 });
    expect(summary.interest).toMatchObject({ total: 2, self: 2 });
    expect(summary.timers).toMatchObject({ total: 4, self: 3 });
    expect(summary.onAlarm).toMatchObject({ total: 1, self: 1 });
    const own = Object.values(summary).reduce((sum, phase) => sum + phase.self, 0);
    expect(own).toBe(14);
  });
});

describe("room host stats", () => {
  it("sends each room's tick profile about once a second", async () => {
    const clock = new TestClock();
    const frames: HostFrame[] = [];
    const room = defineRoom({ tickRate: 20,
      onTick() {
        clock.jump(2);
      },
      onMessage() {
        clock.jump(5);
      },
    });
    const host = new RoomHost({ default: room }, (f) => frames.push(f), clock);
    host.handle({ type: "start-room", room: { project: "demo", id: "r1", generation: 1 }, base: new Uint8Array(), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(STATS_INTERVAL + 100);
    const stats = frames.filter((f) => f.type === "stats").map((f) => JSON.parse(f.json) as HostStats);
    expect(stats).toHaveLength(1);
    expect(stats[0]!.window).toBeGreaterThanOrEqual(STATS_INTERVAL);
    const [r] = stats[0]!.rooms;
    expect(r).toMatchObject({ project: "demo", id: "r1", generation: 1 });
    expect(r!.profile.onTick).toMatchObject({ p50: 2, p95: 2, max: 2 });
    expect(r!.profile.tick!.count).toBe(r!.profile.onTick!.count);
    expect(r!.profile.tick!.p50).toBe(2);
    expect(r!.profile.stepper).toBeUndefined();
    expect(r!.tickRate).toBe(20);
    expect(r!.profile.onTick!.self).toBe(r!.profile.onTick!.total);
    expect(r!.profile.tick!.self).toBe(0);
    host.close();
  });

  it("adds the room host's heap when its runtime gives it", async () => {
    const clock = new TestClock();
    const frames: HostFrame[] = [];
    const host = new RoomHost({ default: defineRoom({}) }, (f) => frames.push(f), clock, "b1", false, undefined, () => ({ used: 5, limit: 100 }));
    host.handle({ type: "start-room", room: { project: "demo", id: "r1", generation: 1 }, base: new Uint8Array(), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(STATS_INTERVAL + 100);
    const stats = frames.filter((f) => f.type === "stats").map((f) => JSON.parse(f.json) as HostStats);
    expect(stats[0]!.heap).toEqual({ used: 5, limit: 100 });
    host.close();
  });

  it("gives no tick rate for a room without ticks", async () => {
    const clock = new TestClock();
    const frames: HostFrame[] = [];
    const room = defineRoom({ onMessage() {} });
    const host = new RoomHost({ default: room }, (f) => frames.push(f), clock);
    host.handle({ type: "start-room", room: { project: "demo", id: "r1", generation: 1 }, base: new Uint8Array(), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(STATS_INTERVAL + 100);
    const stats = frames.filter((f) => f.type === "stats").map((f) => JSON.parse(f.json) as HostStats);
    expect(stats[0]!.rooms[0]).not.toHaveProperty("tickRate");
    host.close();
  });
});

const Piece = entity("piece", { x: "f32" }, { writable: ["x"] });
const Score = entity("score", { round: "u16" });
const Hand = entity("hand", { cards: "u8" });
const schema = defineSchema({
  state: Score,
  private: Hand,
  entities: [Piece],
  calls: defineCalls<{ roll(): number; refuse(): void }>({}),
});
const game = defineRoom({
  schema,
  onJoin(conn, { room }) {
    room.entities.create(Piece, { x: 1 }, { owner: conn.player });
    room.private(conn).cards = 7;
  },
  onMessage(m, { room }) {
    if ((m as { type?: string }).type === "boom") throw new Error("bad move");
    room.state.round++;
  },
  calls: {
    roll: () => 4,
    refuse() {
      throw new Error("not your turn");
    },
  },
});

function get(url: string, host?: string): Promise<{ status: number; type: string; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { headers: host ? { host } : {} }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, type: String(res.headers["content-type"]), body }));
    });
    req.on("error", reject).end();
  });
}

function post(url: string, origin?: string, body?: unknown): Promise<{ status: number; allowOrigin: string | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", headers: { ...(origin && { origin }), ...(body !== undefined && { "content-type": "application/json" }) } }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode!, allowOrigin: res.headers["access-control-allow-origin"] as string | undefined, body: text }));
    });
    req.on("error", reject).end(body === undefined ? undefined : JSON.stringify(body));
  });
}

describe("inspector", () => {
  const servers: LocalServer[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.close();
  });

  async function start(inspector: boolean) {
    const server = await startLocalServer({ room: game, dataDir: mkdtempSync(join(tmpdir(), "irt-inspect-")), port: 0, inspector });
    servers.push(server);
    return server;
  }

  it("shows rooms, connections, state, private state, entities with owners and recent messages and calls", async () => {
    const server = await start(true);
    const client = await connect(`${server.url}/demo/r1`, { schema });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    client.send({ type: "move" });
    client.send({ type: "boom" });
    expect(await client.calls.roll()).toBe(4);
    await expect(client.calls.refuse()).rejects.toThrow(/not your turn/);
    logged.mockRestore();

    const list = JSON.parse((await get(`${server.url}/v1/dev/rooms`)).body);
    expect(list.rooms).toEqual([{ project: "demo", id: "r1", generation: 1, status: "active", tick: expect.any(Number), connections: 1 }]);

    const res = await get(`${server.url}/v1/dev/rooms/demo/r1`);
    expect(res.type).toBe("application/json");
    const room = JSON.parse(res.body);
    expect(room).toMatchObject({
      project: "demo",
      id: "r1",
      status: "active",
      tickRate: 0,
      connections: [{ id: client.connection, player: client.player, meta: null }],
      state: { round: 1 },
      private: { [client.player]: { cards: 7 } },
      entities: [{ kind: "piece", owner: client.player, values: { x: 1 } }],
    });
    expect(room.trace.map((t: { kind: string; name: string; result?: string; error?: string }) => [t.kind, t.name, t.result ?? t.error])).toEqual([
      ["message", "move", "ok"],
      ["message", "boom", "bad move"],
      ["call", "roll", "1 bytes"],
      ["call", "refuse", "not your turn"],
    ]);
    expect(room.trace[0]).toMatchObject({ connection: client.connection, player: client.player, size: '{"type":"move"}'.length });
    client.close();
  });

  it("includes the profile from the room host's last stats frame", async () => {
    const server = await start(true);
    const client = await connect(`${server.url}/demo/r1`, { schema });
    await new Promise((r) => setTimeout(r, STATS_INTERVAL + 200));
    const room = JSON.parse((await get(`${server.url}/v1/dev/rooms/demo/r1`)).body);
    // The room has no ticks, so its flushes follow what changed: the join's.
    expect(room.profile.tick).toBeUndefined();
    expect(room.profile.flush.count).toBeGreaterThan(0);
    expect(room.profile.onJoin.count).toBe(1);
    expect(room.profile.flush.max).toBeGreaterThanOrEqual(room.profile.flush.p50);
    client.close();
  });

  it("serves its page, and refuses other Hosts and rooms that aren't running", async () => {
    const server = await start(true);
    const page = await get(`${server.url}/v1/dev/`);
    expect(page.status).toBe(200);
    expect(page.body).toContain("<title>IRT inspector</title>");
    expect((await get(`${server.url}/v1/dev/rooms`, "attacker.example:7350")).status).toBe(403);
    expect((await get(`${server.url}/v1/dev/rooms/demo/nope`)).status).toBe(404);
  });

  it("is off unless asked for", async () => {
    const server = await start(false);
    expect((await get(`${server.url}/v1/dev/rooms`)).status).toBe(404);
  });

  it("saves a room's state and restores it, reconnecting its clients", async () => {
    const server = await start(true);
    const client = await connect(`${server.url}/demo/r1`, { schema });
    client.send({ type: "move" });
    await vi.waitFor(() => expect(client.state?.round).toBe(1));
    const saved = await post(`${server.url}/v1/dev/rooms/demo/r1/saves`);
    expect(saved.status).toBe(201);
    const { id } = JSON.parse(saved.body);
    client.send({ type: "move" });
    client.send({ type: "move" });
    await vi.waitFor(() => expect(client.state?.round).toBe(3));

    const reconnected = new Promise((resolve) => client.addEventListener("reconnecting", resolve, { once: true }));
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/saves/${id}/restore`)).status).toBe(200);
    await reconnected;
    await vi.waitFor(() => expect(client.readyState).toBe("open"));
    await vi.waitFor(() => expect(client.state?.round).toBe(1));
    expect(JSON.parse((await get(`${server.url}/v1/dev/rooms/demo/r1`)).body).state).toEqual({ round: 1 });
    expect(JSON.parse((await get(`${server.url}/v1/dev/rooms/demo/r1/saves`)).body).saves).toEqual([{ id, at: expect.any(Number), tick: 0, bytes: expect.any(Number), auto: false }]);
    client.close();
  });

  it("saves an awake room's state on its own when it changed, apart from saves people make", async () => {
    const server = await startLocalServer({ room: game, dataDir: mkdtempSync(join(tmpdir(), "irt-autosaves-")), port: 0, inspector: true, autosaveInterval: 50 });
    servers.push(server);
    const saves = async () => JSON.parse((await get(`${server.url}/v1/dev/rooms/demo/r1/saves`)).body).saves as { id: string; auto: boolean }[];
    const newestAuto = async () => (await saves()).filter((s) => s.auto).at(-1)?.id;
    const client = await connect(`${server.url}/demo/r1`, { schema });
    client.send({ type: "move" });
    await vi.waitFor(() => expect(client.state?.round).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const settled = await newestAuto();
    expect(settled).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await newestAuto()).toBe(settled);

    for (let i = 0; i < MAX_SAVED_STATES; i++) await post(`${server.url}/v1/dev/rooms/demo/r1/saves`);
    client.send({ type: "move" });
    await vi.waitFor(async () => expect(Number(await newestAuto())).toBeGreaterThan(Number(settled)));
    expect((await saves()).filter((s) => !s.auto)).toHaveLength(MAX_SAVED_STATES);
    client.close();
  });

  it("keeps automatic saves 10 seconds apart for 2 minutes, 30 for 10 and 2 minutes for an hour", () => {
    const now = 10_000_000;
    // One every 10 seconds for the last 70 minutes, the newest 5 seconds ago.
    const saves = Array.from({ length: 420 }, (_, i) => ({ at: now - 5_000 - i * 10_000 }));
    const ages = keptAutosaves(saves, now).map((s) => now - s.at);
    expect(ages[0]).toBeLessThanOrEqual(60 * 60_000);
    expect(ages.at(-1)).toBe(5_000);
    expect(ages.filter((a) => a <= 2 * 60_000)).toHaveLength(12);
    expect(ages.filter((a) => a > 2 * 60_000 && a <= 10 * 60_000).length).toBeGreaterThanOrEqual(15);
    expect(ages.filter((a) => a > 2 * 60_000 && a <= 10 * 60_000).length).toBeLessThanOrEqual(17);
    expect(ages.filter((a) => a > 10 * 60_000).length).toBeGreaterThanOrEqual(24);
    expect(ages.filter((a) => a > 10 * 60_000).length).toBeLessThanOrEqual(26);
    expect(keptAutosaves([{ at: now - 2 * 60 * 60_000 }], now)).toHaveLength(1);
  });

  it("keeps saved states in the data directory, the newest twenty of each room", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "irt-saves-"));
    const first = await startLocalServer({ room: game, dataDir, port: 0, inspector: true });
    servers.push(first);
    const client = await connect(`${first.url}/demo/r1`, { schema });
    const ids: string[] = [];
    for (let i = 0; i < MAX_SAVED_STATES + 2; i++) ids.push(JSON.parse((await post(`${first.url}/v1/dev/rooms/demo/r1/saves`)).body).id);
    client.close();
    await first.close();
    servers.splice(servers.indexOf(first), 1);

    const second = await startLocalServer({ room: game, dataDir, port: 0, inspector: true });
    servers.push(second);
    const listed = JSON.parse((await get(`${second.url}/v1/dev/rooms/demo/r1/saves`)).body).saves.map((s: { id: string }) => s.id);
    expect(listed).toEqual(ids.slice(2));
  });

  it("takes posts only from localhost pages, and lets them read the answer", async () => {
    const server = await start(true);
    const client = await connect(`${server.url}/demo/r1`, { schema });
    const fromGame = await post(`${server.url}/v1/dev/rooms/demo/r1/saves`, "http://localhost:5173");
    expect(fromGame.status).toBe(201);
    expect(fromGame.allowOrigin).toBe("http://localhost:5173");
    const fromElsewhere = await post(`${server.url}/v1/dev/rooms/demo/r1/saves`, "https://attacker.example");
    expect(fromElsewhere.status).toBe(403);
    expect(fromElsewhere.allowOrigin).toBeUndefined();
    expect((await post(`${server.url}/v1/dev/rooms/demo/nope/saves`)).status).toBe(404);
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/saves/999999/restore`)).status).toBe(404);
    client.close();
  });

  it("sleeps, hibernates and wakes a room, and restarts the room host, for the dev panel", async () => {
    const server = await start(true);
    const client = await connect(`${server.url}/demo/r1`, { schema });
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/wake`)).status).toBe(409);
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/sleep`)).status).toBe(200);
    await vi.waitFor(() => expect(server.parent.status("demo", "r1")).toBe("hibernated"));
    expect(client.readyState).toBe("open");
    client.send({ type: "move" });
    await vi.waitFor(() => expect(server.parent.status("demo", "r1")).toBe("active"));
    await vi.waitFor(() => expect(client.state?.round).toBe(1));
    const closed = new Promise<number>((resolve) => client.addEventListener("close", (e) => resolve((e as unknown as { code: number }).code), { once: true }));
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/hibernate`)).status).toBe(200);
    expect(await closed).toBe(4011);
    await vi.waitFor(() => expect(server.parent.status("demo", "r1")).toBe("hibernated"));
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/wake`)).status).toBe(200);
    await vi.waitFor(() => expect(server.parent.status("demo", "r1")).toBe("active"));
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/sleep`)).status).toBe(200);
    await vi.waitFor(() => expect(server.parent.status("demo", "r1")).toBe("hibernated"));
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/wake`)).status).toBe(200);
    await vi.waitFor(() => expect(server.parent.status("demo", "r1")).toBe("active"));

    const again = await connect(`${server.url}/demo/r1`, { schema });
    const moved = new Promise<number>((resolve) => again.addEventListener("reconnecting", (e) => resolve((e as unknown as { code: number }).code), { once: true }));
    expect((await post(`${server.url}/v1/dev/host/restart`)).status).toBe(200);
    expect(await moved).toBe(4008);
    await vi.waitFor(() => expect(again.readyState).toBe("open"));
    again.close();
  });

  it("lists, adds and removes a room's bots", async () => {
    const withBots = defineRoom({ schema, bots: { wander: {}, guard: {} } });
    const server = await startLocalServer({ room: withBots, dataDir: mkdtempSync(join(tmpdir(), "irt-bots-")), port: 0, inspector: true });
    servers.push(server);
    const client = await connect(`${server.url}/demo/r1`, { schema });
    const bots = async () => JSON.parse((await get(`${server.url}/v1/dev/rooms/demo/r1/bots`)).body);
    expect(await bots()).toEqual({ behaviours: ["wander", "guard"], bots: [] });
    const added = await post(`${server.url}/v1/dev/rooms/demo/r1/bots?behaviour=guard`);
    expect(added.status).toBe(200);
    const { player } = JSON.parse(added.body);
    await vi.waitFor(() => expect([...client.presence].map((p) => p.player)).toContain(player));
    expect((await bots()).bots).toEqual([{ player, behaviour: "guard", name: expect.any(String) }]);
    const refused = await post(`${server.url}/v1/dev/rooms/demo/r1/bots?behaviour=dance`);
    expect(refused.status).toBe(422);
    expect(JSON.parse(refused.body).detail).toMatch(/dance/);
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/bots/${encodeURIComponent(player)}/remove`)).status).toBe(200);
    expect((await bots()).bots).toEqual([]);
    expect((await get(`${server.url}/v1/dev/rooms/demo/r2/bots`)).status).toBe(409);
    client.close();
  });

  it("keeps a recording and plays it as the recorded player, from now or from its saved state", async () => {
    const server = await start(true);
    const recorder = await connect(`${server.url}/demo/r1`, { schema });
    const watcher = await connect(`${server.url}/demo/r1`, { schema });
    recorder.send({ type: "move" });
    await vi.waitFor(() => expect(watcher.state?.round).toBe(1));
    const save = JSON.parse((await post(`${server.url}/v1/dev/rooms/demo/r1/saves`)).body);
    const move = Buffer.from(encodeClient({ type: "message", flags: FLAG_JSON, payload: new TextEncoder().encode('{"type":"move"}') })).toString("base64");
    const recording = { player: recorder.player, startTick: save.tick, save: save.id, duration: 200, frames: [0, 100, 200].map((t) => ({ t, data: move })) };
    const kept = await post(`${server.url}/v1/dev/rooms/demo/r1/recordings`, undefined, recording);
    expect(kept.status).toBe(201);
    const { id } = JSON.parse(kept.body);
    expect(JSON.parse((await get(`${server.url}/v1/dev/rooms/demo/r1/recordings`)).body).recordings).toEqual([{ id, at: expect.any(Number), player: recorder.player, startTick: save.tick, save: save.id, duration: 200, frames: 3 }]);
    for (let i = 0; i < 5; i++) watcher.send({ type: "move" });
    await vi.waitFor(() => expect(watcher.state?.round).toBe(6));

    const superseded = new Promise<number>((resolve) => recorder.addEventListener("close", (e) => resolve((e as unknown as { code: number }).code), { once: true }));
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/recordings/${id}/play`)).status).toBe(200);
    expect(await superseded).toBe(4012);
    expect(JSON.parse((await get(`${server.url}/v1/dev/rooms/demo/r1/playback`)).body)).toMatchObject({ recording: id, duration: 200 });
    await vi.waitFor(() => expect(watcher.state?.round).toBe(9));
    await vi.waitFor(async () => expect(JSON.parse((await get(`${server.url}/v1/dev/rooms/demo/r1/playback`)).body)).toEqual({ ended: null }));

    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/recordings/${id}/play?from=start`)).status).toBe(200);
    await vi.waitFor(() => expect(watcher.readyState).toBe("open"));
    await vi.waitFor(() => expect(watcher.state?.round).toBe(4));
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/playback/stop`)).status).toBe(200);
    watcher.close();
  });

  it("moves a recording's inputs to the room's tick, so a ticked room steps them", async () => {
    const Car = entity("car", { owner: "string", x: "f32" });
    const carSchema = defineSchema({ entities: [Car] });
    const racing = defineRoom({
      tickRate: 20,
      schema: carSchema,
      stepper: defineStepper<number>({
        step(world, inputs) {
          for (const car of world.all(Car)) car.x += inputs.get(car.owner) ?? 0;
        },
      }),
      onJoin(conn, { room }) {
        if (![...room.entities.all(Car)].some((c) => c.owner === conn.player)) room.entities.create(Car, { owner: conn.player, x: 0 });
      },
    });
    const server = await startLocalServer({ room: racing, dataDir: mkdtempSync(join(tmpdir(), "irt-play-")), port: 0, inspector: true });
    servers.push(server);
    const watcher = await connect(`${server.url}/demo/race`, { schema: carSchema });
    const player = "guest:recorded";
    // Recorded long ago: at tick 10, each input three ticks ahead, as a client sends them.
    const frames = Array.from({ length: 10 }, (_, i) => ({
      t: i * 50,
      data: Buffer.from(encodeClient({ type: "input", inputs: [{ seq: i + 1, tick: 13 + i, view: 10 + i, reckon: 0, payload: new TextEncoder().encode("1") }] })).toString("base64"),
    }));
    await new Promise((r) => setTimeout(r, 1500));
    const { id } = JSON.parse((await post(`${server.url}/v1/dev/rooms/demo/race/recordings`, undefined, { player, startTick: 10, save: null, duration: 450, frames })).body);
    expect((await post(`${server.url}/v1/dev/rooms/demo/race/recordings/${id}/play`)).status).toBe(200);
    const car = () => [...watcher.entities.all(Car)].find((c) => c.owner === player);
    await vi.waitFor(() => expect(car()?.x).toBeGreaterThanOrEqual(8), { timeout: 3000 });
    expect((await post(`${server.url}/v1/dev/rooms/demo/race/recordings/${id}/play?from=start`)).status).toBe(409);
    watcher.close();
  });

  it("refuses a recording that isn't one, and keeps the newest twenty", async () => {
    const server = await start(true);
    const move = Buffer.from(encodeClient({ type: "message", flags: FLAG_JSON, payload: new TextEncoder().encode("{}") })).toString("base64");
    const ping = Buffer.from(encodeClient({ type: "ping", clientTime: 0, rtt: 0 })).toString("base64");
    const bad = await post(`${server.url}/v1/dev/rooms/demo/r1/recordings`, undefined, { player: "p", startTick: 0, save: null, duration: 10, frames: [{ t: 0, data: ping }] });
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body).detail).toMatch(/frame 0 isn't a message/);
    for (let i = 0; i < MAX_RECORDINGS + 1; i++) await post(`${server.url}/v1/dev/rooms/demo/r1/recordings`, undefined, { player: "p", startTick: 0, save: null, duration: 0, frames: [{ t: 0, data: move }] });
    const ids = JSON.parse((await get(`${server.url}/v1/dev/rooms/demo/r1/recordings`)).body).recordings.map((r: { id: string }) => r.id);
    expect(ids).toHaveLength(MAX_RECORDINGS);
    expect(ids[0]).toBe("000002");
  });
});
