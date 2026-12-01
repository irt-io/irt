import { createTestHost, testRoom } from "@irtio/testing";
import { describe, expect, it } from "vitest";
import { defineRoom, defineSchema, entity } from "./index.js";

const Player = entity("player", { owner: "string", score: "u16" }, { key: "owner" });
const Spawn = entity("spawn", { tag: "string", x: "f32" }, { key: "tag", hidden: true });
const Rock = entity("rock", { x: "f32" });

const schema = defineSchema({ entities: [Player, Spawn, Rock] });

const game = defineRoom({ tickRate: 20,
  schema,
  onCreate({ room }) {
    room.entities.create(Spawn, { tag: "north", x: 1 });
  },
  onJoin(conn, { room }) {
    if (!room.entities.get(Player, conn.player)) room.entities.create(Player, { owner: conn.player });
  },
  onMessage(msg, { room, connection: conn }) {
    room.entities.get(Player, conn.player)!.score = msg as number;
  },
});

describe("entity keys", () => {
  it("find an entity by its key until it's deleted, then let another take the key", async () => {
    const room = testRoom(game);
    await room.wake();
    const entities = room.live.entities;
    const ana = entities.create(Player, { owner: "ana", score: 3 });
    expect(entities.get(Player, "ana")).toBe(ana);
    expect(entities.get(Player, "bo")).toBeUndefined();
    expect(entities.get(Spawn, "north")!.x).toBe(1);
    entities.delete(ana);
    expect(entities.get(Player, "ana")).toBeUndefined();
    const again = entities.create(Player, { owner: "ana" });
    expect(again.id).not.toBe(ana.id);
    expect(entities.get(Player, "ana")).toBe(again);
  });

  it("refuse a new entity whose key is missing, empty or taken", async () => {
    const room = testRoom(game);
    await room.wake();
    const entities = room.live.entities;
    const ana = entities.create(Player, { owner: "ana" });
    expect(() => entities.create(Player, {})).toThrow("new player: owner is its key, so it must be set to a non-empty string");
    expect(() => entities.create(Player, { owner: "" })).toThrow("must be set to a non-empty string");
    expect(() => entities.create(Player, { owner: "ana" })).toThrow(`new player: key "ana" is taken by live player ${ana.id}; delete it first or pick another key`);
    expect(() => entities.create(Spawn, { tag: "north" })).toThrow(/key "north" is taken by live spawn \d+/);
    expect(entities.count).toBe(2);
  });

  it("keep the key fixed for the entity's life", async () => {
    const room = testRoom(game);
    await room.wake();
    const ana = room.live.entities.create(Player, { owner: "ana" });
    expect(() => (ana.owner = "bo")).toThrow(TypeError);
    expect(() => (ana.owner = "ana")).toThrow("player.owner is the kind's key, which is fixed for the entity's life");
    ana.score = 2;
    expect(room.live.entities.get(Player, "ana")!.score).toBe(2);
  });

  it("refuse a lookup by key on a kind that declares none", async () => {
    const room = testRoom(game);
    await room.wake();
    expect(() => room.live.entities.get(Rock, "x")).toThrow("rock declares no key; look its entities up by ID");
  });

  it("find entities by key after the room hibernates and wakes", async () => {
    const room = testRoom(game);
    const ana = await room.connect({ player: "ana" });
    ana.send(7);
    await room.host.tick();
    await room.hibernate();
    await room.wake();
    expect(room.live.entities.get(Player, "ana")!.score).toBe(7);
    expect(room.live.entities.get(Spawn, "north")).toBeDefined();
    expect(() => room.live.entities.create(Player, { owner: "ana" })).toThrow(/key "ana" is taken/);
  });

  it("find entities by key after the room host crashes", async () => {
    const room = testRoom(game);
    const ana = await room.connect({ player: "ana" });
    ana.send(4);
    await room.host.tick();
    await room.host.crash();
    await ana.reconnected();
    expect(room.live.entities.get(Player, "ana")!.score).toBe(4);
    expect([...room.live.entities.all(Player)]).toHaveLength(1);
  });

  // Room state written by a build whose kind had no key, as a build could before declaring one.
  async function wakeKeyed(values: readonly string[]) {
    const Unkeyed = entity("player", { owner: "string", score: "u16" });
    const old = createTestHost(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Unkeyed] }),
        onCreate({ room }) {
          for (const owner of values) room.entities.create(Unkeyed, { owner });
        },
      }),
    );
    await old.room("r").wake();
    await old.room("r").hibernate();
    const next = createTestHost(game);
    const { base, log } = old.storage.load("test", "r");
    next.storage.writeRecord("test", "r", old.storage.record("test", "r")!);
    next.storage.writeBase("test", "r", base);
    for (const b of log) next.storage.append("test", "r", b);
    return next.room("r");
  }

  it("stop a room whose state holds two live entities of a kind with one key", async () => {
    const room = await wakeKeyed(["ana", "bo", "ana"]);
    await expect(room.wake()).rejects.toThrow(/room state doesn't fit this build's declarations; add a migration: player 2 and 4 both have the key "ana"/);
  });

  it("stop a room whose state holds an entity of a keyed kind with an empty key", async () => {
    const room = await wakeKeyed(["ana", ""]);
    await expect(room.wake()).rejects.toThrow(/add a migration: player 3 has an empty key; player\.owner must be a non-empty string/);
  });

  it("index keys as a migration leaves them", async () => {
    const Unkeyed = entity("player", { owner: "string", score: "u16" });
    const old = createTestHost(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Unkeyed] }),
        onCreate({ room }) {
          room.entities.create(Unkeyed, { owner: "ana", score: 1 });
          room.entities.create(Unkeyed, { owner: "ana", score: 2 });
        },
      }),
    );
    await old.room("r").wake();
    await old.room("r").hibernate();
    const next = createTestHost(
      defineRoom({ tickRate: 20,
        ...game,
        version: 2,
        migrations: { 2: (data) => ({ ...data, entities: data.entities.map((e) => ({ ...e, values: { ...e.values, owner: `${e.values.owner}${e.values.score}` } })) }) },
      }),
    );
    const { base, log } = old.storage.load("test", "r");
    next.storage.writeRecord("test", "r", old.storage.record("test", "r")!);
    next.storage.writeBase("test", "r", base);
    for (const b of log) next.storage.append("test", "r", b);
    await next.room("r").wake();
    expect(next.room("r").live.entities.get(Player, "ana2")!.score).toBe(2);
  });
});
