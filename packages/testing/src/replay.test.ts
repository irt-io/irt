import type { Replay } from "@irtio/client/replay";
import { CLIP_INTERVAL, defineRoom, defineSchema, entity, MAX_SHARED_CLIP_LABEL, RECORD_INTERVAL, type RecordOptions } from "@irtio/room";
import { describe, expect, it } from "vitest";
import { createTestHost, type TestClient, testRoom } from "./index.js";

const Score = entity("score", { round: "u16", leader: "string" });
const Hand = entity("hand", { cards: "string" });
const Ball = entity("ball", { x: "f32", y: "f32", color: "u8" });

const schema = defineSchema({ state: Score, private: Hand, entities: [Ball] });

/** A room that records as `record` says, moves its balls each tick and keeps a ball per player. */
function game(record: RecordOptions | undefined = {}) {
  return defineRoom({
    schema,
    tickRate: 10,
    onCreate({ room }) {
      if (record) room.record(record);
      for (let i = 0; i < 3; i++) room.entities.create(Ball, { x: i, y: 0, color: i });
    },
    onJoin(conn, { room }) {
      room.private(conn).cards = `${conn.player}'s secret cards`;
      conn.data.ball = room.entities.create(Ball, { x: 100, y: 100, color: 9 });
    },
    onLeave(conn, { room }) {
      room.entities.delete(conn.data.ball);
    },
    onMessage(msg, { room, connection: conn }) {
      if (msg === "shout") room.broadcast({ shout: conn.player });
      if (msg === "whisper") room.send(conn, { whisper: true });
      if (msg === "clip") room.clip({ seconds: 2 });
    },
    onTick({ room }) {
      room.state.round = room.tick;
      for (const b of room.entities.all(Ball)) b.y += 1;
      if (room.tick % 7 === 0) room.entities.create(Ball, { x: room.tick, y: 0, color: 5 });
      if (room.tick % 11 === 0) {
        const first = room.entities.all(Ball).next().value;
        if (first) room.entities.delete(first);
      }
    },
  });
}

type View = { state: unknown; balls: Record<string, unknown>[]; players: string[] };

function viewOf(state: unknown, balls: Record<string, unknown>[], players: Iterable<{ player: string }>): View {
  return { state, balls, players: [...players].map((p) => p.player).sort() };
}

function clientView(c: TestClient<any, any>): View {
  return viewOf(c.client.state.toJSON(), c.view(Ball), c.client.presence);
}

function replayView(r: Replay): View {
  const balls = [...r.entities.all(Ball)].map((e) => (e as unknown as { toJSON(): Record<string, unknown> }).toJSON()).sort((a, b) => (a.id as number) - (b.id as number));
  return viewOf((r.state as unknown as { toJSON(): unknown }).toJSON(), balls, r.presence);
}

/** Records what `watcher` sees at each tick while `ticks` ticks run. */
async function watch(host: { tick(n?: number): Promise<void> }, watcher: TestClient<any, any>, ticks: number): Promise<Map<number, View>> {
  const seen = new Map<number, View>();
  const listening = new AbortController();
  watcher.client.addEventListener("update", (e) => seen.set(e.detail.tick!, clientView(watcher)), { signal: listening.signal });
  await host.tick(ticks);
  listening.abort();
  return seen;
}

describe("replays", () => {
  it("play back tick by tick what a client that sees everything saw", async () => {
    const room = testRoom(game());
    const watcher = await room.connect({ player: "watcher" });
    const alice = await room.connect({ player: "alice" });
    const seen = await watch(room.host, watcher, 25);
    await alice.close();
    for (const [t, v] of await watch(room.host, watcher, 15)) seen.set(t, v);

    expect(room.replays()).toHaveLength(1);
    const replay = room.replay(room.replays()[0]!);
    expect(replay.tickRate).toBe(10);
    let compared = 0;
    for (let t = replay.firstTick; t <= replay.lastTick; t++) {
      if (t > replay.firstTick) expect(replay.step()).toBe(true);
      const want = seen.get(t);
      if (!want) continue;
      expect(replayView(replay), `tick ${t}`).toEqual(want);
      compared++;
    }
    expect(compared).toBeGreaterThan(30);
    expect(replay.step()).toBe(false);
  });

  it("seek to any tick from the full state before it, forwards and back", async () => {
    const room = testRoom(game());
    const watcher = await room.connect({ player: "watcher" });
    const seen = await watch(room.host, watcher, 250);
    const replay = room.replay(room.live.recording!);
    for (const t of [240, 13, 101, 100, 99, 230, replay.firstTick + 1]) {
      replay.seek(t);
      expect(replay.tick).toBe(t);
      expect(replayView(replay), `tick ${t}`).toEqual(seen.get(t));
    }
  });

  it("fire entity events while playing and on seek", async () => {
    const room = testRoom(game());
    await room.connect({ player: "watcher" });
    await room.host.tick(20);
    const replay = room.replay(room.live.recording!);
    const events: string[] = [];
    replay.entities.onEnter(Ball, (b) => events.push(`enter ${b.id}`));
    replay.entities.onLeave(Ball, (b) => events.push(`leave ${b.id}`));
    events.length = 0;
    replay.seek(6);
    expect(events.filter((e) => e.startsWith("enter"))).toHaveLength(replay.entities.count - replay.presence.size - 1);
    events.length = 0;
    replay.step();
    expect(events).toEqual([`enter ${[...replay.entities.all(Ball)].at(-1)!.id}`]);
  });

  it("leave private state out unless the room records it", async () => {
    const host = createTestHost(game({}));
    const room = host.room("r");
    await room.connect({ player: "alice" });
    await host.tick(5);
    const id = room.replays()[0]!;
    const bytes = host.storage.readReplay("test", "r", "replays", id)!;
    expect(Buffer.from(bytes).includes("secret cards")).toBe(false);
    const replay = room.replay(id);
    expect(replay.recordedPrivate).toBe(false);
    expect(replay.privateOf("alice")).toBeUndefined();

    const withPrivate = testRoom(game({ private: true }));
    await withPrivate.connect({ player: "alice" });
    await withPrivate.host.tick(5);
    const recorded = withPrivate.replay(withPrivate.replays()[0]!);
    recorded.seek(recorded.lastTick);
    expect(recorded.recordedPrivate).toBe(true);
    expect(recorded.privateOf("alice")).toEqual({ cards: "alice's secret cards" });
  });

  it("record broadcasts when asked, never messages to one connection", async () => {
    const room = testRoom(game({ messages: true }));
    const alice = await room.connect({ player: "alice" });
    alice.send("whisper");
    alice.send("shout");
    await room.host.tick(3);
    const replay = room.replay(room.replays()[0]!);
    const got: unknown[] = [];
    replay.addEventListener("message", (e) => got.push(e.data));
    while (replay.step());
    expect(got).toEqual([{ shout: "alice" }]);

    const silent = testRoom(game({}));
    const bob = await silent.connect({ player: "bob" });
    bob.send("shout");
    await silent.host.tick(3);
    const none: unknown[] = [];
    const quiet = silent.replay(silent.replays()[0]!);
    quiet.addEventListener("message", (e) => none.push(e.data));
    while (quiet.step());
    expect(none).toEqual([]);
  });

  it("keep the last seconds as a clip that starts where they start", async () => {
    const room = testRoom(game());
    const watcher = await room.connect({ player: "watcher" });
    const seen = await watch(room.host, watcher, 150);
    const now = room.live.tick;
    const id = room.live.clip({ seconds: 3, id: "ace" });
    expect(id).toBe("ace");
    await room.host.tick();
    expect(room.clips()).toEqual(["ace"]);
    const clip = room.clip("ace");
    expect(clip.firstTick).toBe(now - 30);
    expect(clip.lastTick).toBe(now);
    expect(replayView(clip)).toEqual(seen.get(now - 30));
    while (clip.step());
    expect(replayView(clip)).toEqual(seen.get(now));
  });

  it("share a clip that players download through the router", async () => {
    const room = testRoom(game());
    await room.connect({ player: "watcher" });
    await room.host.tick(50);
    const ace = room.live.clip({ seconds: 2, id: "ace", share: true });
    await room.host.advance(CLIP_INTERVAL);
    room.live.clip({ seconds: 2, id: "kept" });
    await room.host.tick();
    expect(room.clips()).toEqual([ace, "kept"]);
    const owned = room.clip(ace);
    for (const clip of [await room.loadClip(ace), await room.loadClip(ace, { player: "alice" })]) {
      expect([clip.firstTick, clip.lastTick]).toEqual([owned.firstTick, owned.lastTick]);
      expect(replayView(clip)).toEqual(replayView(owned));
    }
    await expect(room.loadClip("ace")).rejects.toMatchObject({ code: 404 });
    await expect(room.loadClip("kept")).rejects.toMatchObject({ code: 404 });
    await expect(room.loadClip("nope")).rejects.toMatchObject({ code: 404 });
  });

  it("give a shared clip's ID a random suffix after its label", async () => {
    const room = testRoom(game());
    await room.wake();
    await room.host.tick(20);
    const first = room.live.clip({ seconds: 1, id: "final", share: true });
    await room.host.advance(CLIP_INTERVAL);
    const second = room.live.clip({ seconds: 1, id: "final", share: true });
    await room.host.tick();
    expect(first).toMatch(/^final-[A-Za-z0-9_-]{12}$/);
    expect(second).toMatch(/^final-[A-Za-z0-9_-]{12}$/);
    expect(second).not.toBe(first);
    await expect(room.loadClip(second)).resolves.toBeDefined();
    await room.host.advance(CLIP_INTERVAL);
    expect(() => room.live.clip({ seconds: 1, id: "x".repeat(MAX_SHARED_CLIP_LABEL + 1), share: true })).toThrow(RangeError);
    expect(room.live.clip({ seconds: 1, id: "x".repeat(MAX_SHARED_CLIP_LABEL), share: true })).toHaveLength(64);
  });

  it("refuse to share a clip of private state, and a share that isn't a boolean", async () => {
    const room = testRoom(game({ private: true }));
    await room.wake();
    await room.host.tick(20);
    expect(() => room.live.clip({ seconds: 1, share: true })).toThrow(/private state/);
    expect(() => room.live.clip({ seconds: 1, share: "yes" as unknown as boolean })).toThrow(TypeError);
    expect(room.live.clip({ seconds: 1, id: "hand" })).toBe("hand");
  });

  it("refuse a second recording, a quick restart, and clips outside the limits", async () => {
    const room = testRoom(game());
    await room.wake();
    const live = room.live;
    expect(() => live.record()).toThrow(/already/);
    expect(() => live.clip({ seconds: 0 })).toThrow(RangeError);
    expect(() => live.clip({ seconds: 61 })).toThrow(RangeError);
    live.clip({ seconds: 5 });
    expect(() => live.clip({ seconds: 5 })).toThrow(/clip less than/);
    await room.host.advance(CLIP_INTERVAL);
    live.clip({ seconds: 5 });
    live.stopRecording();
    expect(live.recording).toBeUndefined();
    expect(() => live.clip({ seconds: 5 })).toThrow(/isn't recording/);
    expect(() => live.record({ id: "no spaces" })).toThrow(RangeError);
    expect(live.record({ id: "second" })).toBe("second");
    live.stopRecording();
    await room.host.advance(RECORD_INTERVAL / 2);
    expect(() => live.record()).toThrow(/less than 10 s ago/);
    await room.host.advance(RECORD_INTERVAL / 2);
    expect(live.record()).toMatch(/^[A-Za-z0-9_-]{12}$/);
  });

  it("stop at hibernation and record again only when the room asks on wake", async () => {
    const room = testRoom(game());
    const alice = await room.connect({ player: "alice" });
    await room.host.tick(5);
    await room.hibernate();
    expect(alice.closedWith).toBe(4011);
    await room.wake();
    expect(room.live.recording).toBeUndefined();
    expect(room.replays()).toHaveLength(1);
  });

  it("refuse an ID the room has recorded under before", async () => {
    const host = createTestHost(game({ id: "match-1" }));
    const room = host.room("r");
    await room.wake();
    await host.tick(2);
    room.live.stopRecording();
    await host.advance(RECORD_INTERVAL);
    room.live.record({ id: "match-1" });
    await host.tick(2);
    const replay = room.replay("match-1");
    expect(replay.lastTick).toBeLessThan(5);
  });

  it("stay readable after the room's kinds change", async () => {
    const room = testRoom(game());
    await room.wake();
    await room.host.tick(5);
    const bytes = room.host.storage.readReplay("test", "room", "replays", room.live.recording!)!;
    const NewBall = entity("ball", { x: "f32", y: "f32", z: "f32", color: "u8" });
    const { loadReplay } = await import("@irtio/client/replay");
    const replay = loadReplay(bytes, { schema: defineSchema({ state: Score, private: Hand, entities: [NewBall] }) });
    expect([...replay.entities.all(NewBall)]).toEqual([]);
    const recorded = replay.kind("ball")!;
    expect(recorded.fields.map((f) => f.name)).toEqual(["x", "y", "color"]);
    expect([...replay.entities.all(recorded)]).toHaveLength(3);
    expect((replay.state as unknown as { round: number }).round).toBe(replay.firstTick);
  });

  it("play at the room's tick rate on the clock, and end", async () => {
    const room = testRoom(game());
    await room.wake();
    await room.host.tick(20);
    const replay = room.replay(room.live.recording!);
    let ended = false;
    replay.addEventListener("ended", () => (ended = true));
    replay.play();
    await room.host.clock.advance(1000);
    expect(replay.tick).toBe(replay.firstTick + 10);
    replay.pause();
    await room.host.clock.advance(1000);
    expect(replay.tick).toBe(replay.firstTick + 10);
    replay.speed = 4;
    replay.play();
    await room.host.clock.advance(1000);
    expect(ended).toBe(true);
    expect(replay.tick).toBe(replay.lastTick);
    expect(replay.playing).toBe(false);
  });
});
