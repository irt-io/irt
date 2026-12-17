import { defineRoom, type RoomEntity } from "@irtio/room";
import { nativeTestRoom, testRoom } from "@irtio/testing";
import { describe, expect, it } from "vitest";
import { defineSchema, entity } from "./index.js";

const Player = entity("player", { owner: "string", team: "u8", score: "u16" }, { key: "owner" });
const schema = defineSchema({ entities: [Player] });

/** A player entity per player, which `"leave"` deletes and a number moves to that team. */
function game(opts: { teams?: boolean; record?: boolean } = {}) {
  return defineRoom({ tickRate: 20,
    schema,
    ...(opts.teams && {
      interest: {
        keysOf: (e) => [`team ${(e as RoomEntity<typeof Player>).team}`],
        subscriptionsOf: (conn, { room }) => [`team ${room.entities.get(Player, conn.player)?.team ?? 0}`],
      },
    }),
    onCreate({ room }) {
      if (opts.record) room.record({});
    },
    onJoin(conn, { room }) {
      if (!room.entities.get(Player, conn.player)) room.entities.create(Player, { owner: conn.player });
    },
    onMessage(msg, { room, connection: conn }) {
      const p = room.entities.get(Player, conn.player);
      if (msg === "leave") p && room.entities.delete(p);
      else if (msg === "join") room.entities.create(Player, { owner: conn.player });
      else p!.team = msg as number;
    },
  });
}

describe("entity keys on the client", () => {
  it("find an entity by its key while it's in view", async () => {
    const room = testRoom(game());
    const ana = await room.connect({ player: "ana" });
    const bo = await room.connect({ player: "bo" });
    await room.host.tick();
    const seen = ana.client.entities.get(Player, "bo")!;
    expect(seen.owner).toBe("bo");
    expect(ana.client.entities.get(Player, "nobody")).toBeUndefined();
    bo.send("leave");
    await room.host.tick();
    expect(ana.client.entities.get(Player, "bo")).toBeUndefined();
    bo.send("join");
    await room.host.tick();
    expect(ana.client.entities.get(Player, "bo")!.id).not.toBe(seen.id);
  });

  it("keep finding entities across a resume and the full update after a room restarts", async () => {
    const room = testRoom(game());
    const ana = await room.connect({ player: "ana" });
    await room.connect({ player: "bo" });
    await room.host.tick();
    ana.drop();
    await ana.reconnected();
    expect(ana.client.entities.get(Player, "bo")?.owner).toBe("bo");
    const before = ana.client.entities.get(Player, "bo");
    await room.host.crash();
    await ana.reconnected();
    await room.host.tick();
    const after = ana.client.entities.get(Player, "bo");
    expect(after?.owner).toBe("bo");
    expect(after).not.toBe(before);
  });

  it("don't find an entity out of the client's view", async () => {
    const room = testRoom(game({ teams: true }));
    const ana = await room.connect({ player: "ana" });
    const bo = await room.connect({ player: "bo" });
    await room.host.tick();
    expect(ana.client.entities.get(Player, "bo")).toBeDefined();
    bo.send(1);
    await room.host.tick(2);
    expect(ana.client.entities.get(Player, "bo")).toBeUndefined();
    ana.send(1);
    await room.host.tick(2);
    expect(ana.client.entities.get(Player, "bo")?.team).toBe(1);
  });

  it("find entities by key in a replay", async () => {
    const room = testRoom(game({ record: true }));
    await room.connect({ player: "ana" });
    await room.host.tick(5);
    const replay = room.replay(room.live.recording!);
    replay.seek(replay.lastTick);
    expect(replay.entities.get(Player, "ana")?.owner).toBe("ana");
  });

  it("refuse a lookup by key on a kind that declares none", async () => {
    const room = testRoom(game());
    const ana = await room.connect({ player: "ana" });
    expect(() => ana.client.entities.get(schema.presence, "ana")).toThrow("irt_presence declares no key; look its entities up by ID");
  });

  it("find the entity that entered last when a native room lets two share a key, and none once it leaves", async () => {
    const Flag = entity("flag", { name: "string" }, { key: "name", spawn: "anyone" });
    const room = nativeTestRoom({ native: true, schema: defineSchema({ entities: [Flag] }) });
    const ana = await room.connect({ player: "ana" });
    await room.host.tick();
    const spawn = (name: string) => {
      const p = ana.client.entities.spawn(Flag, { name });
      return room.host.tick(2).then(() => p);
    };
    const first = await spawn("red");
    const second = await spawn("red");
    expect(ana.view(Flag)).toHaveLength(2);
    expect(ana.client.entities.get(Flag, "red")).toBe(second);
    const gone = ana.client.entities.delete(second);
    await room.host.tick(2);
    await gone;
    expect(ana.client.entities.get(Flag, "red")).toBeUndefined();
    expect(ana.client.entities.get(first.id)).toBe(first);
  });
});
