import { encodeClient, PROTOCOL_VERSION } from "@irtio/protocol";
import { TestClock } from "@irtio/testing";
import type { HostFrame } from "./frames.js";
import { RoomHost } from "./host.js";
import { testRoom } from "@irtio/testing";
import { describe, expect, it } from "vitest";
import { defineRoom, defineSchema, entity, grid, type RoomEntity } from "./index.js";

const Avatar = entity("avatar", { owner: "string", x: "f32", y: "f32" });
const schema = defineSchema({ entities: [Avatar] });

function proximity(opts: { maxSpeakers?: number } = {}) {
  return defineRoom({ tickRate: 20,
    schema,
    interest: {
      ...grid({ cellSize: 10, radius: 1, dims: "xy", around: (c) => c.data.avatar }),
      limit: { max: 100, priority: (c, e) => -Math.abs((e as RoomEntity<typeof Avatar>).x - (c.data.avatar as RoomEntity<typeof Avatar>).x) },
    },
    voice: { maxSpeakers: opts.maxSpeakers },
    onJoin(conn, { room }) {
      const at = conn.meta as { x: number };
      conn.data.avatar = room.entities.create(Avatar, { owner: conn.player, x: at.x, y: 0 });
    },
    onMessage(msg, { connection: conn }) {
      (conn.data.avatar as RoomEntity<typeof Avatar>).x = (msg as { x: number }).x;
    },
  });
}

describe("proximity voice", () => {
  it("lets a listener hear the players it can see, and tells each speaker who hears it", async () => {
    const room = testRoom(proximity());
    const alice = await room.connect({ player: "alice", meta: { x: 1 } });
    const bob = await room.connect({ player: "bob", meta: { x: 5 } });
    const carol = await room.connect({ player: "carol", meta: { x: 95 } });
    await room.host.tick(2);
    expect(alice.speakers).toEqual(["bob"]);
    expect(alice.listeners).toEqual(["bob"]);
    expect(carol.speakers).toEqual([]);

    carol.send({ x: 12 });
    await room.host.tick(10);
    expect(alice.speakers).toEqual(["bob", "carol"]);
    expect(carol.listeners).toEqual(["alice", "bob"]);
  });

  it("caps speakers at maxSpeakers by the interest limit's priority", async () => {
    const room = testRoom(proximity({ maxSpeakers: 1 }));
    const alice = await room.connect({ player: "alice", meta: { x: 1 } });
    await room.connect({ player: "bob", meta: { x: 8 } });
    await room.connect({ player: "carol", meta: { x: 3 } });
    await room.host.tick(10);
    expect(alice.speakers).toEqual(["carol"]);
  });

  it("uses the room's own rule when it supplies audible", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema,
        voice: { audible: (listener) => (listener.player === "alice" ? ["bob", "alice", "bob"] : []) },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    await room.host.tick();
    expect(alice.speakers).toEqual(["bob"]);
    expect(bob.listeners).toEqual(["alice"]);
    expect(bob.speakers).toEqual([]);
  });

  it("passes the room to audible, so everyone can hear the whole room", async () => {
    const room = testRoom(defineRoom({ tickRate: 20, schema, voice: { audible: (_listener, { room }) => [...room.connections.values()].map((c) => c.player) } }));
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const carol = await room.connect({ player: "carol" });
    await room.host.tick(10);
    expect(alice.speakers).toEqual(["bob", "carol"]);
    expect(bob.speakers).toEqual(["alice", "carol"]);
    expect(carol.listeners).toEqual(["alice", "bob"]);
  });

  it("doesn't cap audible's list at the default maxSpeakers", async () => {
    const room = testRoom(defineRoom({ tickRate: 20, schema, voice: { audible: (_listener, { room }) => [...room.connections.values()].map((c) => c.player) } }));
    const clients = [];
    for (let i = 0; i < 10; i++) clients.push(await room.connect({ player: `p${i}` }));
    await room.host.tick(10);
    expect(clients.map((c) => c.speakers.length)).toEqual(Array(10).fill(9));
  });

  it("puts the whole room on one call with everyone, uncapped by the default maxSpeakers", async () => {
    const room = testRoom(defineRoom({ tickRate: 20, schema, voice: { everyone: true } }));
    const clients = [];
    for (let i = 0; i < 10; i++) clients.push(await room.connect({ player: `p${i}` }));
    await room.host.tick(10);
    expect(clients[0]!.speakers).toEqual(["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9"]);
    expect(clients.map((c) => c.speakers.length)).toEqual(Array(10).fill(9));
    expect(clients[9]!.listeners).toHaveLength(9);
  });

  it("caps audible's list at maxSpeakers when the room sets it", async () => {
    const room = testRoom(defineRoom({ tickRate: 20, schema, voice: { maxSpeakers: 2, audible: () => ["a", "b", "c", "d"] } }));
    const alice = await room.connect({ player: "alice" });
    await room.host.tick(10);
    expect(alice.speakers).toEqual(["a", "b"]);
  });

  it("caps speakers at the project's voice.maxSpeakers when it is lower than the room's", async () => {
    const everyone = defineRoom({ tickRate: 20, schema, voice: { maxSpeakers: 20, audible: (_listener, { room }) => [...room.connections.values()].map((c) => c.player) } });
    const room = testRoom(everyone, { settings: { voice: { maxSpeakers: 3 } } });
    const clients = [];
    for (let i = 0; i < 6; i++) clients.push(await room.connect({ player: `p${i}` }));
    await room.host.tick(10);
    expect(clients.map((c) => c.speakers.length)).toEqual(Array(6).fill(3));

    const proximityRoom = testRoom(proximity({ maxSpeakers: 1 }), { settings: { voice: { maxSpeakers: 3 } } });
    const alice = await proximityRoom.connect({ player: "alice", meta: { x: 1 } });
    await proximityRoom.connect({ player: "bob", meta: { x: 3 } });
    await proximityRoom.connect({ player: "carol", meta: { x: 5 } });
    await proximityRoom.host.tick(10);
    expect(alice.speakers).toEqual(["bob"]);
  });

  it("sends changes to a connection at most 4 times a second", async () => {
    let flip = false;
    const room = testRoom(defineRoom({ tickRate: 20, schema, voice: { audible: () => ((flip = !flip) ? ["x"] : ["y"]) } }));
    const alice = await room.connect({ player: "alice" });
    let changes = 0;
    alice.client.addEventListener("peers", () => changes++);
    await room.host.advance(1000);
    expect(changes).toBeGreaterThanOrEqual(3);
    expect(changes).toBeLessThanOrEqual(4);
  });
});

describe("voice mutes", () => {
  it("leave a muted player out of every listener's speakers, and last through hibernation", async () => {
    const def = proximity();
    const muting = defineRoom({ tickRate: 20,
      ...def,
      onMessage(msg, context) {
        const { room } = context;
        const m = msg as { mute?: string; unmute?: string };
        if (m.mute) room.muteVoice(m.mute);
        else if (m.unmute) room.unmuteVoice(m.unmute);
        else def.onMessage!(msg, context);
      },
    });
    const room = testRoom(muting);
    const alice = await room.connect({ player: "alice", meta: { x: 1 } });
    const bob = await room.connect({ player: "bob", meta: { x: 5 } });
    await room.host.tick(10);
    expect(alice.speakers).toEqual(["bob"]);
    alice.send({ mute: "bob" });
    await room.host.tick(10);
    expect(alice.speakers).toEqual([]);
    expect(bob.listeners).toEqual([]);
    expect(room.live.voiceMutes()).toEqual([{ player: "bob", expiresAt: null }]);

    await alice.close();
    await bob.close();
    await room.hibernate();
    const alice2 = await room.connect({ player: "alice", meta: { x: 1 } });
    const bob2 = await room.connect({ player: "bob", meta: { x: 5 } });
    await room.host.tick(10);
    expect(alice2.speakers).toEqual([]);
    alice2.send({ unmute: "bob" });
    await room.host.tick(10);
    expect(alice2.speakers).toEqual(["bob"]);
    expect(bob2.listeners).toEqual(["alice"]);
  });

  it("lift at their expiry", async () => {
    const room = testRoom(proximity());
    const alice = await room.connect({ player: "alice", meta: { x: 1 } });
    await room.connect({ player: "bob", meta: { x: 5 } });
    room.live.muteVoice("bob", { expiresAt: room.live.now() + 1000 });
    await room.host.tick(10);
    expect(alice.speakers).toEqual([]);
    await room.host.advance(1000);
    await room.host.tick(10);
    expect(alice.speakers).toEqual(["bob"]);
    expect(() => room.live.muteVoice("bob", { expiresAt: -1 })).toThrow(/expiresAt/);
  });
});

describe("voice mutes for the voice server", () => {
  it("tell the parent each change, each expiry, and the mutes a room wakes with", async () => {
    const clock = new TestClock();
    const frames: HostFrame[] = [];
    const room = { project: "p", id: "talk", generation: 1 };
    const def = defineRoom({ tickRate: 20,
      schema,
      voice: {},
      onMessage(msg, { room: r }) {
        const m = msg as { mute?: string; until?: number; unmute?: string };
        if (m.mute) r.muteVoice(m.mute, m.until ? { expiresAt: r.now() + m.until } : {});
        if (m.unmute) r.unmuteVoice(m.unmute);
      },
    });
    const told = () => frames.flatMap((f) => (f.type === "voice-mutes" ? [f.players] : []));
    const send = (h: RoomHost, at: typeof room, message: unknown) =>
      h.handle({ type: "data", room: at, connection: 1, flags: 0, payload: encodeClient({ type: "message", flags: 1, payload: new TextEncoder().encode(JSON.stringify(message)) }) });
    let host = new RoomHost({ default: def }, (f) => frames.push(f), clock);
    host.handle({ type: "start-room", room, base: new Uint8Array(), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(10);
    expect(frames.find((f) => f.type === "room-started")).not.toHaveProperty("voiceMutes.0");
    host.handle({ type: "open", room, connection: 1, player: "alice", meta: "", schemaHash: schema.hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    send(host, room, { mute: "bob" });
    send(host, room, { mute: "bob" });
    send(host, room, { mute: "carol", until: 500 });
    await clock.advance(1000);
    send(host, room, { mute: "dave" });
    send(host, room, { unmute: "dave" });
    expect(told()).toEqual([["bob"], ["bob", "carol"], ["bob"], ["bob", "dave"], ["bob"]]);

    host.handle({ type: "hibernate-room", room });
    await clock.advance(10);
    const hibernated = frames.find((f) => f.type === "room-hibernated");
    if (hibernated?.type !== "room-hibernated") throw new Error("the room didn't hibernate");
    host.close();
    frames.length = 0;
    const woken = { ...room, generation: 2 };
    host = new RoomHost({ default: def }, (f) => frames.push(f), clock);
    host.handle({ type: "start-room", room: woken, base: hibernated.base, log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(10);
    expect(frames.find((f) => f.type === "room-started")).toMatchObject({ voiceMutes: ["bob"] });
    expect(told()).toEqual([]);
    host.close();
  });
});
