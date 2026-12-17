import { defineRoom, grid, type RoomEntity } from "@irtio/room";
import { CloseCode, decodeServer, encodeClient, PART_DEFLATE, PROTOCOL_VERSION } from "@irtio/protocol";
import { testRoom, type TestClient } from "@irtio/testing";
import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLocalServer } from "@irtio/room/host";
import { defineSchema, entity, json } from "./index.js";

const Chunk = entity("chunk", { cx: "i32", blocks: "bytes" });
const Walker = entity("walker", { owner: "string", x: "f32", y: "f32" });
const World = entity("world", { day: "u32", notes: json<string[]>() });
const schema = defineSchema({ state: World, entities: [Chunk, Walker] });

// Terrain-like blocks: runs of a few values, which DEFLATE shrinks well; or noise, which it doesn't.
const blocks = (cx: number) => Uint8Array.from({ length: 16_000 }, (_, i) => ((i >> 6) + cx) % 4);
const noise = (cx: number) => {
  let seed = cx + 1;
  return Uint8Array.from({ length: 16_000 }, () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 24);
};

const world = (interest: boolean, fill = blocks) =>
  defineRoom({ tickRate: 20,
    schema,
    ...(interest && { interest: grid({ cellSize: 10, radius: 1, dims: "xy", position: (e) => (e.kind === Chunk ? [(e as RoomEntity<typeof Chunk>).cx * 10 + 5, 5] : undefined), around: (c) => (c.data.walker ? [c.data.walker.x, c.data.walker.y] : undefined) }) }),
    onCreate({ room }) {
      for (let cx = 0; cx < 6; cx++) room.entities.create(Chunk, { cx, blocks: fill(cx) }, { id: 100 + cx });
    },
    onJoin(conn, { room }) {
      conn.data.walker = [...room.entities.all(Walker)].find((w) => w.owner === conn.player) ?? room.entities.create(Walker, { owner: conn.player, x: 5, y: 5 });
    },
    onMessage(m, { room, connection: conn }) {
      const msg = m as { walk?: number; dig?: number; note?: string };
      if (msg.walk !== undefined) (conn.data.walker as RoomEntity<typeof Walker>).x = msg.walk;
      if (msg.dig !== undefined) (room.entities.get(100 + msg.dig) as RoomEntity<typeof Chunk>).patch("blocks", 7, new Uint8Array([9]));
      if (msg.note) room.state.notes = [...(room.state.notes ?? []), msg.note];
    },
    onTick({ room }) {
      room.state.day = room.tick;
    },
  });

/** Everything a client holds, as a fresh connection would compare it. */
function store(c: TestClient<any, any, any>): unknown {
  const all: Record<string, unknown>[] = [];
  for (const kind of [Chunk, Walker]) for (const e of c.view(kind)) all.push({ ...e, blocks: "blocks" in e ? [...e.blocks].join() : undefined });
  all.sort((a, b) => (a.id as number) - (b.id as number));
  return { state: c.client.state?.toJSON(), all, presence: [...c.client.presence].map((p) => p.player).sort() };
}

describe("client protocol 3", () => {
  it("compresses large state update parts, and the client inflates them", async () => {
    const room = testRoom(world(false));
    const alice = await room.connect({ player: "alice" });
    expect(alice.client.protocol).toBe(PROTOCOL_VERSION);
    const join = alice.lastUpdate!;
    expect(join.full).toBe(true);
    // Six 16 KB chunks.
    expect(join.bytes).toBeLessThan(20_000);
    expect(alice.view(Chunk).map((c) => (c.blocks as Uint8Array)[100])).toEqual([0, 1, 2, 3, 0, 1].map((cx) => blocks(cx)[100]));
    alice.send({ dig: 2 });
    await room.host.tick();
    expect((alice.view(Chunk)[2]!.blocks as Uint8Array)[7]).toBe(9);
  });

  for (const interest of [false, true]) {
    it(`resumes a reconnect within a generation to the store a fresh join gets, ${interest ? "with" : "without"} interest`, async () => {
      const room = testRoom(world(interest, noise));
      const alice = await room.connect({ player: "alice" });
      const full = alice.lastUpdate!.bytes;
      const bob = await room.connect({ player: "bob" });
      await room.host.tick(3);
      alice.drop();
      bob.send({ dig: 1 });
      bob.send({ walk: 25 });
      bob.send({ note: "while you were away" });
      await room.host.tick(2);
      await alice.reconnected();
      const resumed = alice.lastUpdate!;
      expect(resumed.full).toBe(false);
      expect(resumed.bytes).toBeLessThan(full);
      await room.host.tick();
      const fresh = await room.connect({ player: "carol" });
      await room.host.tick();
      expect(store(alice)).toEqual({ ...(store(fresh) as object), presence: (store(alice) as { presence: unknown }).presence });
      expect(alice.events).toContain("open");
    });
  }

  it("sends everything after a room host restart, whose ticks may repeat", async () => {
    const room = testRoom(world(false));
    const alice = await room.connect({ player: "alice" });
    await room.host.tick(3);
    await room.host.crash();
    await alice.reconnected();
    expect(alice.lastUpdate!.full).toBe(true);
    expect(alice.view(Chunk)).toHaveLength(6);
  });

  it("tells the room the client's round trip, and the client the room's wall clock", async () => {
    let rtt: number | undefined;
    const room = testRoom(
      defineRoom({ tickRate: 20,
        onMessage(_message, { connection: conn }) {
          rtt = conn.rtt;
        },
      }),
    );
    const alice = await room.connect({ player: "alice", network: { rttMs: 80 } });
    await room.host.advance(1500);
    alice.send("how far");
    await room.host.advance(100);
    expect(rtt).toBeGreaterThanOrEqual(80);
    expect(rtt).toBeLessThan(120);
    const at = alice.client.serverTime()!;
    expect(Math.abs(at - room.live.now())).toBeLessThan(5);
  });
});

describe("client protocol negotiation", () => {
  it("refuses a client older than protocol 10", async () => {
    const server = await startLocalServer({ room: world(false), dataDir: mkdtempSync(join(tmpdir(), "irt-v5-")), port: 0 });
    try {
      const ws = new WebSocket(`${server.url.replace("http://", "ws://")}/demo/r1`);
      const closed = new Promise<{ code: number; reason: string }>((resolve) => ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason })));
      await new Promise((r) => ws.addEventListener("open", r));
      ws.send(encodeClient({ type: "hello", version: 9, project: "demo", room: "r1", token: "", schemaHash: schema.hash }));
      expect(await closed).toEqual({ code: CloseCode.VersionUnsupported, reason: "protocol version 9 isn't supported" });
    } finally {
      await server.close();
    }
  });
});
