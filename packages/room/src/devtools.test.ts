import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@irtio/client";
import { TestClock, testRoom } from "@irtio/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostFrame } from "./frames.js";
import { type HostStats, RoomHost, STATS_INTERVAL } from "./host.js";
import { decodeServer, encodeChanges, encodeClient, FLAG_JSON, PROTOCOL_VERSION } from "@irtio/protocol";
import { defineCalls, defineRoom, defineSchema, defineStepper, entity } from "./index.js";
import { KeptProfiles, PHASES, ProfileRecording, TickProfile } from "./profile.js";
import type { RoomRuntime } from "./room.js";
import { AUTOSAVES_KEPT_FOR, keptAutosaves, type LocalServer, MAX_AUTOSAVES, MAX_RECORDINGS, MAX_SAVED_STATES, startLocalServer } from "./server.js";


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

describe("profile recording", () => {
  it("gives count, total and max exactly over any number of runs, and percentiles within 4.4% from its histogram", () => {
    const r = new ProfileRecording(Date.parse("2026-12-10T12:00:00Z"));
    const onTick = PHASES.indexOf("onTick");
    for (let round = 0; round < 50; round++) for (let ms = 1; ms <= 1000; ms++) r.add(onTick, ms / 100, ms / 200);
    const summary = r.summary(Date.parse("2026-12-10T12:01:00Z"));
    expect(summary).toMatchObject({ startedAt: "2026-12-10T12:00:00.000Z", duration: 60_000 });
    const s = summary.profile.onTick!;
    expect(s).toMatchObject({ count: 50_000, total: 250_250, self: 125_125, max: 10 });
    expect(s.p50).toBeGreaterThanOrEqual(5);
    expect(s.p50).toBeLessThanOrEqual(5 * 2 ** (1 / 16));
    expect(s.p95).toBeGreaterThanOrEqual(9.5);
    expect(s.p95).toBeLessThanOrEqual(9.5 * 2 ** (1 / 16));
    expect(Object.keys(summary.profile)).toEqual(["onTick"]);
  });

  it("never gives a percentile over the phase's max, nor loses runs under a microsecond or over its last bucket", () => {
    const r = new ProfileRecording(0);
    r.add(0, 0.0001, 0.0001);
    r.add(1, 300_000, 300_000);
    r.add(2, 3.01, 3.01);
    const { profile } = r.summary(0);
    expect(profile.tick).toMatchObject({ count: 1, p50: 0, max: 0 });
    expect(profile.writes).toMatchObject({ count: 1, p95: 300_000, max: 300_000 });
    expect(profile.stepper).toMatchObject({ p50: 3.01, p95: 3.01, max: 3.01 });
  });

  it("gives percentiles of a skewed recording from where its runs fall, not its average", () => {
    const r = new ProfileRecording(0);
    // 90 quick runs and 10 slow ones, as a tick that now and then does a round's scoring.
    for (let i = 0; i < 90; i++) r.add(0, 0.2, 0.2);
    for (let i = 0; i < 10; i++) r.add(0, 40, 40);
    const tick = r.summary(0).profile.tick!;
    expect(tick).toMatchObject({ count: 100, total: 418, max: 40 });
    expect(tick.p50).toBeGreaterThanOrEqual(0.2);
    expect(tick.p50).toBeLessThanOrEqual(0.2 * 2 ** (1 / 16));
    expect(tick.p95).toBe(40);
  });

  it("takes what the room's profile adds while it's kept, and lifecycle hooks with their last duration apart from the window", () => {
    const p = new TickProfile();
    const onTick = PHASES.indexOf("onTick");
    p.add(onTick, 0, 2);
    p.kept.recording = new ProfileRecording(0);
    p.add(onTick, 2, 5);
    p.addHook("onWake", 5, 9);
    p.addHook("onWake", 9, 10);
    expect(p.take()).toEqual({ onTick: expect.objectContaining({ count: 2 }) });
    expect(p.kept.hooks).toEqual({ onWake: 1 });
    expect(p.kept.recording.summary(0).profile).toEqual({
      onTick: { count: 1, total: 3, self: 3, p50: 3, p95: 3, max: 3 },
      onWake: { count: 2, total: 5, self: 5, p50: 1.024, p95: 4, max: 4 },
    });
  });
});

describe("the flush's parts", () => {
  it("count interest inside assemble, and store, assemble, pack and send inside the flush", async () => {
    const Thing = entity("thing", { x: "f32" });
    let jump = (_ms: number) => {};
    const room = testRoom(
      defineRoom({
        tickRate: 20,
        schema: defineSchema({ entities: [Thing] }),
        interest: {
          keysOf: () => ["all"],
          subscriptionsOf: () => {
            jump(2);
            return ["all"];
          },
        },
        onTick({ room }) {
          for (const t of room.entities.all(Thing)) t.x++;
        },
      }),
    );
    jump = (ms) => room.host.clock.jump(ms);
    await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    room.live.entities.create(Thing, {});
    const profile = (room.live as unknown as RoomRuntime).profile;
    profile.take();
    await room.host.tick(3);
    const s = profile.take();
    expect(s.interest).toMatchObject({ count: 3, total: 12 });
    expect(s.assemble!.count).toBe(3);
    expect(s.assemble!.total).toBeGreaterThanOrEqual(12);
    expect(s.assemble!.self).toBeCloseTo(s.assemble!.total - 12, 3);
    expect(s.pack!.count).toBe(3);
    expect(s.send!.count).toBe(3);
    expect(s.flush!.self).toBeCloseTo(s.flush!.total - s.store!.total - s.assemble!.total - s.pack!.total - s.send!.total, 3);
  });

  it("count appending a hidden kind's writes to the store as store, not as the flush's own time", async () => {
    const clock = new TestClock();
    const Scratch = entity("scratch", { x: "f32" }, { hidden: true });
    const room = defineRoom({
      tickRate: 20,
      schema: defineSchema({ entities: [Scratch] }),
      onCreate({ room }) {
        room.entities.create(Scratch, {});
      },
      onTick({ room }) {
        for (const s of room.entities.all(Scratch)) s.x++;
      },
    });
    // A store-append that takes 3 ms, as a slow disk under irt dev can.
    const frames: HostFrame[] = [];
    const host = new RoomHost({ default: room }, (f) => (f.type === "store-append" ? clock.jump(3) : frames.push(f)), clock);
    host.handle({ type: "start-room", room: { project: "demo", id: "r1", generation: 1 }, base: new Uint8Array(), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(STATS_INTERVAL + 100);
    const s = frames.filter((f) => f.type === "stats").map((f) => (JSON.parse(f.json) as HostStats).rooms[0]!.profile)[0]!;
    expect(s.store!.count).toBe(s.flush!.count);
    expect(s.store!.total).toBeGreaterThanOrEqual(3 * s.flush!.count);
    expect(s.store!.self).toBe(s.store!.total);
    expect(s.flush!.self).toBeLessThan(3);
    expect(s.assemble!.total + s.pack!.total + s.send!.total).toBeLessThan(3);
    host.close();
  });

  it("count a room without ticks' store-append as store", async () => {
    const clock = new TestClock();
    const Scratch = entity("scratch", { x: "f32" }, { hidden: true });
    const room = defineRoom({
      schema: defineSchema({ entities: [Scratch] }),
      fetch(_request, { room }) {
        room.entities.create(Scratch, {});
        return new Response("made");
      },
    });
    const frames: HostFrame[] = [];
    const host = new RoomHost({ default: room }, (f) => (f.type === "store-append" ? clock.jump(3) : frames.push(f)), clock);
    const address = { project: "demo", id: "r1", generation: 1 };
    host.handle({ type: "start-room", room: address, base: new Uint8Array(), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(100);
    host.handle({ type: "api", room: address, request: 1, call: JSON.stringify({ type: "fetch", method: "POST", path: "/", query: "", headers: [], body: null }) });
    await clock.advance(STATS_INTERVAL);
    expect(frames.some((f) => f.type === "api-reply")).toBe(true);
    const s = frames.filter((f) => f.type === "stats").map((f) => (JSON.parse(f.json) as HostStats).rooms[0]!.profile)[0]!;
    expect(s.tick).toBeUndefined();
    expect(s.store!.count).toBe(s.flush!.count);
    expect(s.store!.total).toBe(3 * s.flush!.count);
    expect(s.flush!.self).toBe(0);
    host.close();
  });

  it("count working out audience keys as assemble, not store", async () => {
    const Unit = entity("unit", { x: "f32", hp: "u8" }, { restricted: ["hp"] });
    let jump = (_ms: number) => {};
    const room = testRoom(
      defineRoom({
        tickRate: 20,
        schema: defineSchema({ entities: [Unit] }),
        audiences: {
          keysOf: () => {
            jump(2);
            return ["all"];
          },
          subscriptionsOf: () => ["all"],
        },
        onTick({ room }) {
          for (const u of room.entities.all(Unit)) u.x++;
        },
      }),
    );
    jump = (ms) => room.host.clock.jump(ms);
    await room.connect({ player: "alice" });
    room.live.entities.create(Unit, {});
    const profile = (room.live as unknown as RoomRuntime).profile;
    profile.take();
    await room.host.tick(3);
    const s = profile.take();
    expect(s.store!.count).toBe(3);
    expect(s.store!.total).toBe(0);
    expect(s.assemble!.total).toBeGreaterThanOrEqual(6);
    expect(s.flush!.self).toBe(0);
  });

  it("count telling a client which of its writes the room applied as send", async () => {
    const clock = new TestClock();
    const Cursor = entity("cursor", { x: "f32" }, { writable: ["x"] });
    const schema = defineSchema({ entities: [Cursor] });
    let cursor = 0;
    const room = defineRoom({
      tickRate: 20,
      schema,
      onJoin(conn, { room }) {
        cursor = room.entities.create(Cursor, {}, { owner: conn.player }).id;
      },
    });
    const frames: HostFrame[] = [];
    // Each wrote takes 3 ms to hand to the socket.
    const out = (f: HostFrame) => (f.type === "send" && decodeServer(f.payload).type === "wrote" ? clock.jump(3) : frames.push(f));
    const host = new RoomHost({ default: room }, out, clock);
    const address = { project: "demo", id: "r1", generation: 1 };
    host.handle({ type: "start-room", room: address, base: new Uint8Array(), log: [], joinCode: null, maxSpeakers: null });
    host.handle({ type: "open", room: address, connection: 1, player: "alice", meta: "", schemaHash: schema.hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    await clock.advance(100);
    for (let seq = 1; seq <= 3; seq++) {
      const payload = encodeClient({ type: "write", writes: [{ id: cursor, changes: encodeChanges(Cursor, [{ field: 0, value: seq }]) }], seq });
      host.handle({ type: "data", room: address, connection: 1, flags: 0, payload });
      await clock.advance(100);
    }
    await clock.advance(STATS_INTERVAL);
    const s = frames.filter((f) => f.type === "stats").map((f) => (JSON.parse(f.json) as HostStats).rooms[0]!.profile)[0]!;
    expect(s.send!.total).toBeGreaterThanOrEqual(9);
    expect(s.assemble!.total).toBe(0);
    expect(s.flush!.self).toBe(0);
    host.close();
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

  it("times onCreate, onWake and onHibernate into the profile its parent keeps through a hibernation", async () => {
    const clock = new TestClock();
    const frames: HostFrame[] = [];
    const room = defineRoom({
      onCreate() {
        clock.jump(3);
      },
      async onHibernate() {
        clock.jump(4);
      },
      async onWake() {
        await Promise.resolve();
        clock.jump(2);
      },
    });
    const host = new RoomHost({ default: room }, (f) => frames.push(f), clock);
    const profiles = new KeptProfiles();
    host.keptProfile = (project, id) => profiles.of(project, id);
    profiles.of("demo", "r1").recording = new ProfileRecording(clock.wall());
    const address = { project: "demo", id: "r1", generation: 1 };
    host.handle({ type: "start-room", room: address, base: new Uint8Array(), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(10);
    host.handle({ type: "hibernate-room", room: address });
    await clock.advance(10);
    const hibernated = frames.find((f) => f.type === "room-hibernated");
    expect(host.room("demo", "r1")).toBeUndefined();
    expect(profiles.of("demo", "r1").hooks).toEqual({ onCreate: 3, onHibernate: 4 });
    host.handle({ type: "start-room", room: { ...address, generation: 2 }, base: hibernated!.type === "room-hibernated" ? hibernated!.base : new Uint8Array(), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(10);
    expect(profiles.of("demo", "r1").hooks).toEqual({ onCreate: 3, onHibernate: 4, onWake: 2 });
    const { profile } = profiles.of("demo", "r1").recording!.summary(clock.wall());
    expect([profile.onCreate?.count, profile.onHibernate?.count, profile.onWake?.count]).toEqual([1, 1, 1]);
    // The window's profile leaves them out, so the stats frame's phases are as before.
    await clock.advance(STATS_INTERVAL);
    const stats = frames.filter((f) => f.type === "stats").map((f) => JSON.parse(f.json) as HostStats);
    expect(stats.length).toBeGreaterThan(0);
    for (const s of stats) for (const r of s.rooms) for (const hook of ["onCreate", "onWake", "onHibernate"]) expect(Object.keys(r.profile)).not.toContain(hook);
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

  it("splits the room host's CPU time across its rooms by the time each one's code took", async () => {
    const clock = new TestClock();
    const frames: HostFrame[] = [];
    let cpu = 1000;
    const busy = (ms: number) => defineRoom({ tickRate: 10, onTick() { clock.jump(ms); cpu += ms * 2; } });
    const host = new RoomHost({ default: busy(1), hot: busy(3) }, (f) => frames.push(f), clock, "b1", false, undefined, undefined, undefined, () => cpu);
    host.handle({ type: "start-room", room: { project: "demo", id: "calm", generation: 1 }, base: new Uint8Array(), log: [], joinCode: null, maxSpeakers: null });
    host.handle({ type: "start-room", room: { project: "demo", id: "hot", generation: 1 }, base: new Uint8Array(), log: [], joinCode: null, maxSpeakers: null, roomType: "hot" });
    await clock.advance(STATS_INTERVAL + 100);
    const [stats] = frames.filter((f) => f.type === "stats").map((f) => JSON.parse(f.json) as HostStats);
    const ticks = stats!.rooms[0]!.profile.tick!.count;
    expect(stats!.cpu).toBe(ticks * 8);
    expect(stats!.rooms.map((r) => r.cpu)).toEqual([ticks * 2, ticks * 6]);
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

  it("sums each kind's entities and their bytes against the room size's limit", async () => {
    const server = await start(true);
    const client = await connect(`${server.url}/demo/r1`, { schema });
    const room = JSON.parse((await get(`${server.url}/v1/dev/rooms/demo/r1`)).body);
    expect(room.kinds).toEqual([{ kind: "piece", count: 1, bytes: expect.any(Number) }]);
    expect(room.maxRoomState).toBe(8 * 1024 * 1024);
    client.close();
  });

  it("lists the projects with data, and shows a project's player data and entries", async () => {
    const server = await start(true);
    expect(server.parent.query("demo", { kind: "server" }, { op: "player.set", player: "ada", key: "coins", value: 3 })).toMatchObject({ ok: true });
    expect(JSON.parse((await get(`${server.url}/v1/dev/data`)).body)).toEqual({ projects: ["demo"] });
    const data = JSON.parse((await get(`${server.url}/v1/dev/data/demo`)).body);
    expect(data).toEqual({ players: [{ player: "ada", key: "coins", value: 3, version: 1, updated: expect.any(Number) }], entries: [] });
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

  it("records a room's profile from its Record toggle, and shows the recording, the hooks' last runs and the alarms", async () => {
    const server = await start(true);
    const client = await connect(`${server.url}/demo/r1`, { schema });
    const recording = `${server.url}/v1/dev/rooms/demo/r1/profile/recording`;
    const shown = async () => JSON.parse((await get(`${server.url}/v1/dev/rooms/demo/r1`)).body);
    // The room has none of onCreate, onWake and onHibernate, so none has a last run.
    expect(await shown()).toMatchObject({ hooks: {}, recording: null, alarms: [] });
    const started = await post(recording);
    expect(started.status).toBe(200);
    expect(JSON.parse(started.body)).toEqual({ startedAt: expect.any(String) });
    client.send({ type: "move" });
    await vi.waitFor(() => expect(client.state?.round).toBe(1));
    await vi.waitFor(async () => expect((await shown()).recording.profile.onMessage).toMatchObject({ count: 1 }));
    const stopped = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      request(recording, { method: "DELETE" }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode!, body }));
      })
        .on("error", reject)
        .end();
    });
    expect(stopped.status).toBe(200);
    expect(JSON.parse(stopped.body)).toMatchObject({ duration: expect.any(Number), profile: { onMessage: { count: 1 } }, hooks: {} });
    expect((await shown()).recording).toBeNull();
    expect((await get(recording)).status).toBe(409);
    expect((await post(`${server.url}/v1/dev/rooms/demo/nope/profile/recording`)).status).toBe(404);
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

  it("keeps automatic saves 10 seconds apart for a minute, a minute apart for 10 and 10 minutes apart for an hour, 20 at most", () => {
    const now = 10_000_000;
    // One every 10 seconds for the last 70 minutes, the newest 5 seconds ago.
    const saves = Array.from({ length: 420 }, (_, i) => ({ at: now - 5_000 - i * 10_000 }));
    const ages = keptAutosaves(saves, now).map((s) => now - s.at);
    expect(ages.length).toBeLessThanOrEqual(MAX_AUTOSAVES);
    expect(ages[0]).toBeLessThanOrEqual(60 * 60_000);
    expect(ages.at(-1)).toBe(5_000);
    expect(ages.filter((a) => a <= 60_000)).toHaveLength(6);
    expect(ages.filter((a) => a > 60_000 && a <= 10 * 60_000).length).toBeGreaterThanOrEqual(8);
    expect(ages.filter((a) => a > 10 * 60_000).length).toBeGreaterThanOrEqual(4);
    expect(keptAutosaves([{ at: now - 2 * 60 * 60_000 }], now)).toHaveLength(1);
  });

  it("drops a room's automatic saves a day after its newest", () => {
    const now = 100 * 24 * 60 * 60_000;
    expect(keptAutosaves([{ at: now - AUTOSAVES_KEPT_FOR + 1000 }], now)).toHaveLength(1);
    expect(keptAutosaves([{ at: now - AUTOSAVES_KEPT_FOR - 1000 }, { at: now - AUTOSAVES_KEPT_FOR - 2000 }], now)).toEqual([]);
  });

  it("thins the automatic saves of rooms that aren't running when it starts, leaving saves people made", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "irt-autosaves-"));
    const now = Date.now();
    const write = (room: string, id: number, at: number, auto: boolean) => {
      const dir = join(dataDir, "dev", "saves", "demo", room);
      mkdirSync(dir, { recursive: true });
      const name = String(id).padStart(6, "0");
      writeFileSync(join(dir, `${name}.bin`), new Uint8Array(4));
      writeFileSync(join(dir, `${name}.json`), JSON.stringify({ id: name, at, tick: 0, bytes: 4, auto }));
    };
    // A room last seen two days ago, with an automatic save and one made by hand.
    write("old", 1, now - 2 * AUTOSAVES_KEPT_FOR, false);
    write("old", 2, now - 2 * AUTOSAVES_KEPT_FOR, true);
    // A room whose only saves are automatic, from two days ago.
    write("gone", 1, now - 2 * AUTOSAVES_KEPT_FOR, true);
    // A room seen 20 minutes ago, with more automatic saves than it keeps.
    for (let i = 1; i <= 30; i++) write("recent", i, now - 20 * 60_000 - (30 - i) * 1000, true);
    const server = await startLocalServer({ room: game, dataDir, port: 0, inspector: true });
    servers.push(server);
    const saves = async (room: string) => JSON.parse((await get(`${server.url}/v1/dev/rooms/demo/${room}/saves`)).body).saves as { id: string; auto: boolean }[];
    expect(await saves("old")).toEqual([expect.objectContaining({ id: "000001", auto: false })]);
    expect(existsSync(join(dataDir, "dev", "saves", "demo", "gone"))).toBe(false);
    const recent = await saves("recent");
    expect(recent.length).toBeGreaterThan(0);
    expect(recent.length).toBeLessThan(30);
    expect(recent.at(-1)!.id).toBe("000030");
  });

  it("thins past a saved state it can't read, which it skips and logs, and removes data no saved state lists", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "irt-autosaves-"));
    const dir = join(dataDir, "dev", "saves", "demo", "broken");
    mkdirSync(dir, { recursive: true });
    const old = new Date(Date.now() - 2 * AUTOSAVES_KEPT_FOR);
    writeFileSync(join(dir, "000001.json"), "{ cut short");
    writeFileSync(join(dir, "000002.bin"), new Uint8Array(4));
    writeFileSync(join(dir, "000002.json"), JSON.stringify({ id: "000002", at: old.getTime(), tick: 0, bytes: 4, auto: true }));
    // Data whose save was cut short before its JSON file, and data a save is still writing.
    writeFileSync(join(dir, "000003.bin"), new Uint8Array(4));
    utimesSync(join(dir, "000003.bin"), old, old);
    writeFileSync(join(dir, "000004.bin"), new Uint8Array(4));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const server = await startLocalServer({ room: game, dataDir, port: 0, inspector: true });
      servers.push(server);
      expect(readdirSync(dir).sort()).toEqual(["000001.json", "000004.bin"]);
      expect(errors.mock.calls.map((c) => JSON.parse(String(c[0])).msg)).toEqual([expect.stringMatching(/^skipped the saved state .*000001\.json: /)]);
    } finally {
      errors.mockRestore();
    }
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

  it("deletes a running room, whose clients reconnect to a new one", async () => {
    const server = await start(true);
    const client = await connect(`${server.url}/demo/r1`, { schema });
    client.send({ type: "move" });
    await vi.waitFor(() => expect(client.state?.round).toBe(1));
    const moved = new Promise<number>((resolve) => client.addEventListener("reconnecting", (e) => resolve((e as unknown as { code: number }).code), { once: true }));
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/delete`)).status).toBe(200);
    expect(await moved).toBe(4008);
    await vi.waitFor(() => expect(client.readyState).toBe("open"));
    await vi.waitFor(() => expect(client.state?.round).toBe(0));
    const room = JSON.parse((await get(`${server.url}/v1/dev/rooms/demo/r1`)).body);
    expect(room).toMatchObject({ generation: 2, state: { round: 0 }, connections: [{ player: client.player }] });
    expect(room.entities).toHaveLength(1);
    client.close();
  });

  it("deletes a hibernated room and a sleeping one, and answers 404 for a room that doesn't exist", async () => {
    const server = await start(true);
    const client = await connect(`${server.url}/demo/r1`, { schema });
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/hibernate`)).status).toBe(200);
    await vi.waitFor(() => expect(server.parent.status("demo", "r1")).toBe("hibernated"));
    expect(JSON.parse((await get(`${server.url}/v1/dev/stored`)).body).rooms).toEqual([{ project: "demo", id: "r1", status: "hibernated" }]);
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/delete`)).status).toBe(200);
    expect(server.parent.status("demo", "r1")).toBeUndefined();
    expect(JSON.parse((await get(`${server.url}/v1/dev/stored`)).body).rooms).toEqual([]);
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/delete`)).status).toBe(404);
    client.close();
    const again = await connect(`${server.url}/demo/r1`, { schema });
    expect(JSON.parse((await get(`${server.url}/v1/dev/rooms/demo/r1`)).body).generation, "a late frame of the deleted room can't pass for this one's").toBe(2);
    again.close();

    const sleeper = await connect(`${server.url}/demo/r2`, { schema });
    expect((await post(`${server.url}/v1/dev/rooms/demo/r2/sleep`)).status).toBe(200);
    await vi.waitFor(() => expect(server.parent.heldConnections("demo", "r2")).toBe(1));
    const moved = new Promise<number>((resolve) => sleeper.addEventListener("reconnecting", (e) => resolve((e as unknown as { code: number }).code), { once: true }));
    expect((await post(`${server.url}/v1/dev/rooms/demo/r2/delete`)).status).toBe(200);
    expect(await moved).toBe(4008);
    await vi.waitFor(() => expect(sleeper.readyState).toBe("open"));
    expect(server.parent.status("demo", "r2")).toBe("active");
    sleeper.close();
  });

  it("deletes a room that stopped as it woke, as one whose room state no longer fits does, so the next connection opens a new one", async () => {
    let failWake = false;
    const fragile = defineRoom({
      schema,
      onWake() {
        if (failWake) throw new Error("room state doesn't fit");
      },
    });
    const server = await startLocalServer({ room: fragile, dataDir: mkdtempSync(join(tmpdir(), "irt-stuck-")), port: 0, inspector: true });
    servers.push(server);
    const client = await connect(`${server.url}/demo/r1`, { schema });
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/hibernate`)).status).toBe(200);
    await vi.waitFor(() => expect(server.parent.status("demo", "r1")).toBe("hibernated"));
    client.close();
    failWake = true;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/wake`)).status).toBe(200);
    await vi.waitFor(() => expect(server.parent.status("demo", "r1")).toBe("stopped"));
    logged.mockRestore();

    expect((await post(`${server.url}/v1/dev/rooms/demo/r1/delete`)).status).toBe(200);
    expect(server.parent.status("demo", "r1")).toBeUndefined();
    expect(JSON.parse((await get(`${server.url}/v1/dev/stored`)).body).rooms).toEqual([]);
    const fresh = await connect(`${server.url}/demo/r1`, { schema });
    expect(fresh.readyState).toBe("open");
    expect(server.parent.status("demo", "r1")).toBe("active");
    fresh.close();
  });

  it("deletes a room's room-scoped entries, fences and once keys with it, and keeps global entries", async () => {
    const writer = defineRoom({
      schema,
      async onJoin(_conn, { room }) {
        await room.collection("chunks").put({ id: "c1", value: 1, once: "k1" });
        await room.collection("levels").put({ id: "castle", value: 1 });
        room.state.round = 1;
      },
    });
    const dataDir = mkdtempSync(join(tmpdir(), "irt-delete-data-"));
    const settings = { data: { collections: { chunks: { scope: "room" as const }, levels: {} } } };
    const server = await startLocalServer({ room: writer, dataDir, port: 0, inspector: true, settings });
    servers.push(server);
    const client = await connect(`${server.url}/demo/r1`, { schema });
    await vi.waitFor(() => expect(client.state?.round).toBe(1));
    const db = new DatabaseSync(join(dataDir, "data.sqlite"), { readOnly: true });
    const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table} WHERE project = 'demo'`).get() as { n: number }).n;
    client.close();
    try {
      expect([count("scoped_entries"), count("fences"), count("once_keys"), count("entries")]).toEqual([1, 1, 1, 1]);
      expect((await post(`${server.url}/v1/dev/rooms/demo/r1/delete`)).status).toBe(200);
      expect([count("scoped_entries"), count("fences"), count("once_keys"), count("entries")]).toEqual([0, 0, 0, 1]);
    } finally {
      db.close();
    }
  });

  it("deletes every room as it starts with reset, keeping player data", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "irt-reset-"));
    const first = await startLocalServer({ room: game, dataDir, port: 0, inspector: true });
    servers.push(first);
    const client = await connect(`${first.url}/demo/r1`, { schema });
    client.send({ type: "move" });
    await vi.waitFor(() => expect(client.state?.round).toBe(1));
    expect(first.parent.query("demo", { kind: "server" }, { op: "player.set", player: "ada", key: "coins", value: 3 })).toMatchObject({ ok: true });
    client.close();
    await first.close();
    servers.splice(servers.indexOf(first), 1);
    // As a crash can leave a room's directory before its record is written.
    const orphan = join(dataDir, "rooms", "demo", "orphan");
    mkdirSync(orphan, { recursive: true });
    writeFileSync(join(orphan, "base"), new Uint8Array(4));

    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    const second = await startLocalServer({ room: game, dataDir, port: 0, inspector: true, reset: true });
    servers.push(second);
    expect(logged.mock.calls.map((c) => JSON.parse(String(c[0])).msg)).toEqual(["deleted 1 room and its room state and room-scoped entries; player data, global and player collections, replays and clips are kept"]);
    logged.mockRestore();
    expect(second.parent.status("demo", "r1")).toBeUndefined();
    expect(existsSync(orphan)).toBe(false);
    expect(JSON.parse((await get(`${second.url}/v1/dev/stored`)).body).rooms).toEqual([]);
    expect(second.parent.data.inspect("demo").players).toEqual([expect.objectContaining({ player: "ada", key: "coins", value: 3 })]);
    const again = await connect(`${second.url}/demo/r1`, { schema });
    await vi.waitFor(() => expect(again.state?.round).toBe(0));
    again.close();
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
