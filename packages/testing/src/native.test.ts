import { type BuildManifest, decodeServer, defineSchema, encodeClient, FLAG_JSON, NATIVE_CONNECTION_LIMITS, PART_RESET, PART_RESUME, type ProjectSettings, PROTOCOL_VERSION, type ServerMessage } from "@irtio/protocol";
import { PRESENCE_GRACE } from "@irtio/room";
import { type ClientHello, type HostFrame, NativeHost, nativeManifest, type ParentedHost, type ParentFrame } from "@irtio/room/host";
import { afterEach, describe, expect, it } from "vitest";
import { externalTestHost, RealClock, SocketHost } from "./external.js";
import { nativeTestHost, type TestClient, TestClock, type TestHost } from "./index.js";

// The native rooms contract for a type without a schema, at the client:
// run against the native room core in process, and against a native room host binary named by
// IRT_NATIVE_ROOM_HOST over the room host socket, in real time, serving the same types.
// native-entities.test.ts has what entity kinds add.
const external = process.env.IRT_NATIVE_ROOM_HOST;

const SIZE = "small";
const native = { native: true, size: SIZE } as const;
const manifest: BuildManifest = nativeManifest({ default: native });
// `frames` gives the room host alone, for what only frames show, such as a player with two
// connections, which the router never lets reach a room.
const targets = [
  {
    name: "in the native room core",
    skip: false,
    host: (settings?: ProjectSettings) => nativeTestHost(native, { settings }),
    frames: (out: (f: HostFrame) => void) => {
      const clock = new TestClock();
      return { clock, host: new NativeHost({ default: native }, out, clock) as ParentedHost };
    },
  },
  {
    name: "in the native room host",
    skip: !external,
    host: (settings?: ProjectSettings) => externalTestHost(external!, native, { settings, manifest }),
    frames: (out: (f: HostFrame) => void) => ({ clock: new RealClock() as TestClock, host: new SocketHost(external!, "test", "test", out, manifest) as ParentedHost }),
  },
];

const ROOM = { project: "test", id: "raw", generation: 1 };

/** A native room in a room host driven frame by frame, as the host daemon would. */
async function rawRoom(target: (typeof targets)[number]) {
  const got: HostFrame[] = [];
  const { clock, host } = target.frames((f) => got.push(f));
  const until = async (test: () => boolean) => {
    for (let waited = 0; waited < 5000 && !test(); waited += 5) await clock.advance(5);
    expect(test()).toBe(true);
  };
  const send = (f: ParentFrame) => host.handle(f);
  send({ type: "start-room", room: ROOM, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
  await until(() => got.some((f) => f.type === "room-started"));
  /** The server messages sent to a connection, broadcasts included. */
  const to = (connection: number): ServerMessage[] =>
    got.flatMap((f) => ((f.type === "send" && f.connection === connection) || (f.type === "broadcast" && f.except !== connection) ? [decodeServer(f.payload)] : []));
  /** The flags of each state update part sent to a connection alone, as its first update is. */
  const parts = (connection: number) =>
    got.flatMap((f) => (f.type === "send" && f.connection === connection ? [decodeServer(f.payload)] : [])).flatMap((m) => (m.type === "state" ? [m.part[0]!] : []));
  return {
    clock,
    until,
    to,
    parts,
    open: (connection: number, player: string, client?: ClientHello) =>
      send({ type: "open", room: ROOM, connection, player, meta: "", schemaHash: defineSchema({}).hash, client: client ?? { protocol: PROTOCOL_VERSION, resume: 0 } }),
    data: (connection: number, payload: Uint8Array) => send({ type: "data", room: ROOM, connection, flags: 0, payload }),
    /** The connection dropped, as the router reports any close but the client's leave(). */
    close: (connection: number) => send({ type: "close", room: ROOM, connection, code: 1006 }),
    stop: () => host.close(),
  };
}

type Host = TestHost<any, any, any, any>;

const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const players = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);
const presence = (c: TestClient<any, any, any>) =>
  [...c.client.presence].map((p) => ({ player: p.player, name: p.name, status: p.status, connected: p.connected })).sort((a, b) => a.player.localeCompare(b.player));

for (const target of targets) {
  describe.skipIf(target.skip)(`a native room without a schema ${target.name}`, { timeout: 60_000 }, () => {
    let hosts: Host[] = [];
    const start = (settings?: ProjectSettings) => {
      const host = target.host(settings);
      hosts.push(host);
      return host.room("room");
    };
    let raws: { stop(): void }[] = [];
    const raw = async () => {
      const r = await rawRoom(target);
      raws.push(r);
      return r;
    };
    afterEach(() => {
      for (const h of hosts) h.parent.close();
      for (const r of raws) r.stop();
      hosts = [];
      raws = [];
    });

    it("sends a message to its sender's other connection when it lists the sender", async () => {
      const r = await raw();
      r.open(1, "alice");
      r.open(2, "alice");
      r.open(3, "bob");
      await r.until(() => [1, 2, 3].every((c) => r.parts(c).length > 0));
      r.data(1, encodeClient({ type: "message", flags: FLAG_JSON, to: ["alice"], payload: json("me") }));
      await r.until(() => r.to(2).some((m) => m.type === "message"));
      await r.clock.advance(100);
      const messages = (c: number) => r.to(c).filter((m) => m.type === "message");
      expect(messages(2)).toEqual([{ type: "message", flags: FLAG_JSON, from: "alice", payload: json("me") }]);
      expect([messages(1), messages(3)]).toEqual([[], []]);
    });

    it("resumes a player back inside the grace, and sends one back after it everything", async () => {
      const r = await raw();
      const resumed = (c: number) => r.parts(c)[0]! & (PART_RESET | PART_RESUME);
      r.open(1, "alice", { protocol: PROTOCOL_VERSION, resume: 0 });
      await r.until(() => r.parts(1).length > 0);
      r.close(1);
      await r.clock.advance(1000);
      r.open(2, "alice", { protocol: PROTOCOL_VERSION, resume: ROOM.generation });
      r.data(2, encodeClient({ type: "resume", update: 0, ids: [] }));
      await r.until(() => r.parts(2).length > 0);
      expect(resumed(2)).toBe(PART_RESUME);
      r.close(2);
      await r.clock.advance(PRESENCE_GRACE + 1000);
      r.open(3, "alice", { protocol: PROTOCOL_VERSION, resume: ROOM.generation });
      r.data(3, encodeClient({ type: "resume", update: 0, ids: [] }));
      await r.until(() => r.parts(3).length > 0);
      expect(resumed(3)).toBe(PART_RESET);
    });

    it("sends a message to every other connection with the sender's player ID", async () => {
      const room = start();
      const [alice, bob, carol] = [await room.connect({ player: "alice" }), await room.connect({ player: "bob" }), await room.connect({ player: "carol" })];
      expect(alice.client.tickRate).toBe(20);
      alice.send({ hi: 1 });
      bob.send(new Uint8Array([7]), { unreliable: true });
      await room.host.tick(2);
      expect(alice.messages).toEqual([{ message: new Uint8Array([7]), unreliable: true, from: "bob", tick: expect.any(Number) }]);
      expect(bob.messages).toEqual([{ message: { hi: 1 }, unreliable: false, from: "alice", tick: expect.any(Number) }]);
      expect(carol.messages.map((m) => [m.message, m.from])).toEqual([
        [{ hi: 1 }, "alice"],
        [new Uint8Array([7]), "bob"],
      ]);
    });

    it("sends a message with to only to the listed players who are connected", async () => {
      const room = start();
      const [alice, bob, carol] = [await room.connect({ player: "alice" }), await room.connect({ player: "bob" }), await room.connect({ player: "carol" })];
      alice.client.sendRaw(encodeClient({ type: "message", flags: FLAG_JSON, to: ["bob", "dave", "alice"], payload: json("psst") }), false);
      await room.host.tick(2);
      expect(bob.messages.map((m) => [m.message, m.from])).toEqual([["psst", "alice"]]);
      expect(alice.messages).toEqual([]);
      expect(carol.messages).toEqual([]);
    });

    it("closes a sender listing 17 players with 4006", async () => {
      const room = start();
      const alice = await room.connect({ player: "alice" });
      const bob = await room.connect({ player: "bob" });
      alice.client.sendRaw(encodeClient({ type: "message", flags: FLAG_JSON, to: players(17), payload: json("hi") }), false);
      await room.host.tick(2);
      expect(alice.closedWith).toBe(4006);
      expect(bob.messages).toEqual([]);
    });

    it("shows a player in presence until 10 seconds after its connection drops, and not after it leaves", async () => {
      const room = start();
      const alice = await room.connect({ player: "alice", meta: { name: "Alice" } });
      const joined: string[] = [];
      alice.client.presence.addEventListener("join", (e) => joined.push(e.entry.player));
      const bob = await room.connect({ player: "bob" });
      await room.host.tick(2);
      expect(joined).toEqual(["bob"]);
      expect(presence(bob)).toEqual([
        { player: "alice", name: "Alice", status: null, connected: true },
        { player: "bob", name: "", status: null, connected: true },
      ]);
      bob.drop({ reconnect: false });
      await room.host.tick(2);
      expect(alice.client.presence.get("bob")?.connected).toBe(false);
      await room.host.advance(PRESENCE_GRACE - 500);
      expect(alice.client.presence.get("bob")).toBeDefined();
      await room.host.advance(1000);
      expect(alice.client.presence.get("bob")).toBeUndefined();

      const carol = await room.connect({ player: "carol" });
      await room.host.tick(2);
      expect(alice.client.presence.get("carol")).toBeDefined();
      await carol.close();
      await room.host.tick(2);
      expect(alice.client.presence.get("carol")).toBeUndefined();
    });

    it("shows a status of up to 64 bytes of JSON and closes a sender of a longer one with 4006", async () => {
      const room = start();
      const alice = await room.connect({ player: "alice" });
      const bob = await room.connect({ player: "bob" });
      alice.client.presence.setStatus("x".repeat(62));
      await room.host.tick(3);
      expect(bob.client.presence.get("alice")?.status).toBe("x".repeat(62));
      alice.client.presence.setStatus("x".repeat(63));
      await room.host.tick(3);
      expect(alice.closedWith).toBe(4006);
      expect(bob.client.presence.get("alice")?.status).toBe("x".repeat(62));
    });

    it("keeps the leader through a reconnect inside the grace, moves it once after, and doesn't give it back", async () => {
      const room = start();
      const alice = await room.connect({ player: "alice" });
      const bob = await room.connect({ player: "bob" });
      const carol = await room.connect({ player: "carol" });
      await room.host.tick();
      const seen: (string | undefined)[] = [bob.client.presence.leader];
      bob.client.presence.addEventListener("leader", () => seen.push(bob.client.presence.leader));
      expect([alice, carol].map((c) => c.client.presence.leader)).toEqual(["alice", "alice"]);
      alice.drop();
      await alice.reconnected();
      await room.host.tick();
      expect(alice.client.presence.leader).toBe("alice");
      await alice.close();
      await room.host.advance(PRESENCE_GRACE + 500);
      expect(carol.client.presence.leader).toBe("bob");
      const back = await room.connect({ player: "alice" });
      await room.host.tick(2);
      expect(back.client.presence.leader).toBe("bob");
      expect(seen).toEqual(["alice", "bob"]);
    });

    it("passes the lead only from the leader to a connected player, and refuses other calls", async () => {
      const room = start();
      const alice = await room.connect({ player: "alice" });
      const bob = await room.connect({ player: "bob" });
      const settled = async <T>(p: Promise<T>) => {
        const out = p.then(
          (value) => ({ ok: true, value }),
          (error: Error & { code?: number }) => ({ ok: false, code: error.code }),
        );
        await room.host.tick(2);
        return out;
      };
      expect(await settled(bob.client.lead("bob"))).toEqual({ ok: false, code: 422 });
      expect(await settled(alice.client.lead("dave"))).toEqual({ ok: false, code: 422 });
      expect(await settled((alice.client.calls as unknown as { ping(): Promise<unknown> }).ping())).toEqual({ ok: false, code: 422 });
      expect(bob.client.presence.leader).toBe("alice");
      expect(await settled(alice.client.lead("bob"))).toEqual({ ok: true, value: undefined });
      await room.host.tick(2);
      expect([alice, bob].map((c) => c.client.presence.leader)).toEqual(["bob", "bob"]);
    });

    it("gives a client that resumes what a fresh join gets", async () => {
      const room = start();
      const alice = await room.connect({ player: "alice" });
      const bob = await room.connect({ player: "bob" });
      bob.client.presence.setStatus({ away: true });
      await room.host.tick(3);
      alice.drop();
      await alice.reconnected();
      await room.host.tick(3);
      const carol = await room.connect({ player: "carol" });
      await room.host.tick(3);
      const others = (c: TestClient<any, any, any>) => presence(c).filter((p) => p.player !== "carol");
      expect(others(alice)).toEqual(others(carol));
      expect(others(alice)).toContainEqual({ player: "bob", name: "", status: { away: true }, connected: true });
      expect(alice.client.presence.leader).toBe(carol.client.presence.leader);
      expect(alice.client.state.toJSON()).toEqual(carol.client.state.toJSON());
    });

    it(`refuses connection ${NATIVE_CONNECTION_LIMITS[SIZE] + 1} of a ${SIZE} room with 4003`, async () => {
      const room = start();
      const clients = [];
      for (const p of players(NATIVE_CONNECTION_LIMITS[SIZE])) clients.push(await room.connect({ player: p }));
      await expect(room.connect({ player: "late" })).rejects.toMatchObject({ code: 4003 });
      await room.host.tick(2);
      expect(clients[0]!.client.presence.size).toBe(NATIVE_CONNECTION_LIMITS[SIZE]);
      expect(clients[0]!.client.presence.get("late")).toBeUndefined();
    });

    it("sends a server API message to everyone with an empty sender, and answers state empty", async () => {
      const room = start();
      const alice = await room.connect({ player: "alice" });
      const bob = await room.connect({ player: "bob" });
      expect(await room.host.parent.api(room.host.project, room.id, { type: "message", message: { news: 1 } })).toEqual({ ok: true, result: null });
      await room.host.tick(2);
      for (const c of [alice, bob]) expect(c.messages.map((m) => [m.message, m.from])).toEqual([[{ news: 1 }, ""]]);
      expect(await room.host.parent.api(room.host.project, room.id, { type: "state" })).toEqual({ ok: true, result: {} });
      expect(await room.host.parent.api(room.host.project, room.id, { type: "state-meta" })).toMatchObject({ ok: true, result: { state: {} } });
      expect(await room.host.parent.api(room.host.project, room.id, { type: "profile" })).toMatchObject({ ok: false });
    });

    it("lets everyone hear everyone, the earliest connected first up to maxSpeakers", async () => {
      const room = start({ voice: { maxSpeakers: 1 } });
      const alice = await room.connect({ player: "alice" });
      const bob = await room.connect({ player: "bob" });
      const carol = await room.connect({ player: "carol" });
      await room.host.tick(10);
      expect([alice, bob, carol].map((c) => c.speakers)).toEqual([["bob"], ["alice"], ["alice"]]);
      expect(alice.listeners).toEqual(["bob", "carol"]);
    });

    it("saves nothing, and picks the leader again when it wakes", async () => {
      const room = start();
      await room.connect({ player: "alice" });
      await room.hibernate();
      expect(room.host.storage.load(room.host.project, room.id)).toEqual({ base: new Uint8Array(0), log: [] });
      const bob = await room.connect({ player: "bob" });
      await room.host.tick(2);
      expect(bob.client.presence.leader).toBe("bob");
    });
  });
}

describe("the native room core's timers", () => {
  it("are never set for a time already past, which Node warns of", async () => {
    const delays: number[] = [];
    let reads = 0;
    // Time passes while the core works, as it does on a real clock; here two presence
    // graces, so the deadline a close sets is past once the room host schedules it.
    const clock = new (class extends TestClock {
      override now(): number {
        return super.now() + PRESENCE_GRACE * 2 * reads++;
      }
      override setTimeout(fn: () => void, ms: number): unknown {
        delays.push(ms);
        return super.setTimeout(fn, ms);
      }
    })();
    const host = new NativeHost({ default: native }, () => {}, clock);
    host.handle({ type: "start-room", room: ROOM, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    host.handle({ type: "open", room: ROOM, connection: 1, player: "alice", meta: "", schemaHash: defineSchema({}).hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    host.handle({ type: "close", room: ROOM, connection: 1, code: 1006 });
    host.close();
    expect(delays.filter((ms) => ms < 0)).toEqual([]);
  });
});
