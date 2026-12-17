import { type ClientEntity, defineSchema, entity, type IrtError, type Kind } from "@irtio/client";
import { encodeChanges, encodeClient, NATIVE_CONNECTION_LIMITS } from "@irtio/protocol";
import { defineRoom, PRESENCE_GRACE } from "@irtio/room";
import { nativeManifest } from "@irtio/room/host";
import { afterEach, describe, expect, it } from "vitest";
import { externalTestHost } from "./external.js";
import { createTestHost, nativeTestHost, type TestClient, type TestHost, type TestRoom } from "./index.js";

// The native rooms contract for a type whose schema declares entity
// kinds, at the client: run against the native room core in process, and against a native room
// host binary named by IRT_NATIVE_ROOM_HOST over the room host socket, in real time, serving the
// same types.
const external = process.env.IRT_NATIVE_ROOM_HOST;

const Player = entity(
  "player",
  { x: "f32", y: "f32", stamina: "u8" },
  { writable: ["x", "y", "stamina"], spawn: "self", onOwnerLeave: "delete", position: ["x", "y"], limits: { speed: 10, stamina: [0, 100] } },
);
const Item = entity("item", { x: "f32", type: "u8" }, { writable: ["x"], spawn: "anyone", max: 3, ownership: { mode: "free" }, limits: { type: [1, 5] } });
const Flag = entity("flag", { team: "u8" }, { writable: ["team"], spawn: "leader", onOwnerLeave: "leader" });
const Rock = entity("rock", { x: "f32" }, { spawn: "anyone", ownership: { mode: "unowned" } });
const Note = entity("note", { text: "string" }, { writable: ["text"], spawn: "anyone", limits: { bytes: 40 } });
const World = defineSchema({ entities: [Player, Item, Flag, Rock, Note] });

const TICK_RATE = 20;
const SIZE = "small";
/** The most entities a small native room holds. */
const MAX_ENTITIES = 256;
/** How long a `free` entity keeps its owner before `own` takes it again. */
const FREE_HOLD = 250;
const room = { native: true, schema: World, tickRate: TICK_RATE, size: SIZE } as const;
const manifest = nativeManifest({ default: room });

const targets = [
  { name: "in the native room core", skip: false, host: () => nativeTestHost(room) },
  { name: "in the native room host", skip: !external, host: () => externalTestHost(external!, room, { manifest }) },
];

type Client = TestClient<any, any, any>;
type Settled<T> = { ok: true; value: T } | { ok: false; code: number | undefined; message: string };

for (const target of targets) {
  describe.skipIf(target.skip)(`a native room with entity kinds ${target.name}`, { timeout: 60_000 }, () => {
    let hosts: TestHost<any, any, any, any>[] = [];
    let r: TestRoom<any, any, any, any>;
    const start = () => {
      const host = target.host();
      hosts.push(host);
      r = host.room("room");
      return r;
    };
    afterEach(() => {
      for (const h of hosts) h.parent.close();
      hosts = [];
    });

    /** Ticks the room until `p` settles. */
    const settle = async <T>(p: Promise<T>): Promise<Settled<T>> => {
      let out: Settled<T> | undefined;
      p.then(
        (value) => (out = { ok: true, value }),
        (e: IrtError) => (out = { ok: false, code: e.code, message: e.message }),
      );
      for (let i = 0; i < 100 && !out; i++) await r.host.tick();
      expect(out).toBeDefined();
      return out!;
    };
    const ok = async <T>(p: Promise<T>): Promise<T> => {
      const s = await settle(p);
      if (!s.ok) throw new Error(`expected the call to succeed: ${s.message}`);
      return s.value;
    };
    const refused = async (p: Promise<unknown>, message: string) => {
      const s = await settle(p);
      expect(s).toMatchObject({ ok: false, code: 422 });
      expect((s as { message: string }).message).toContain(message);
    };
    const spawn = <K extends Kind<any>>(c: Client, kind: K, values: Record<string, unknown> = {}) => ok(c.client.entities.spawn(kind, values as never)) as Promise<ClientEntity<K>>;
    const ownerOf = (c: Client, e: { id: number }) => {
      const held = c.client.entities.get(e.id);
      return held ? (c.client.entities.ownerOf(held) ?? "room") : "gone";
    };
    /** Starts the room with these players connected, in order. */
    const players = async (...names: string[]) => {
      start();
      const out: Client[] = [];
      for (const player of names) out.push(await r.connect({ player }));
      await r.host.tick(2);
      return out as [Client, Client, Client];
    };

    it("ticks at its type's tick rate and relays messages with the sender's player ID", async () => {
      const [alice, bob] = await players("alice", "bob");
      expect(alice.client.tickRate).toBe(TICK_RATE);
      alice.send({ hi: 1 });
      await r.host.tick(2);
      expect(bob.messages.map((m) => [m.message, m.from])).toEqual([[{ hi: 1 }, "alice"]]);
    });

    it("spawns one self entity for each player as their presence starts, owned by them, and none on a reconnect", async () => {
      const [alice, bob] = await players("alice", "bob");
      expect(alice.mine(Player)).toHaveLength(1);
      expect(bob.view(Player)).toHaveLength(2);
      alice.drop();
      await alice.reconnected();
      await r.host.tick(2);
      expect(bob.view(Player)).toHaveLength(2);
      expect(alice.mine(Player)).toHaveLength(1);
    });

    it("deletes a self entity when its owner's presence ends, after the grace or at once on a leave", async () => {
      const [alice, bob, carol] = await players("alice", "bob", "carol");
      const id = alice.mine(Player)[0]!.id;
      alice.drop({ reconnect: false });
      await r.host.advance(PRESENCE_GRACE - 1000);
      expect(bob.sees(id)).toBe(true);
      await r.host.advance(1500);
      await r.host.tick(2);
      expect(bob.sees(id)).toBe(false);

      const carols = carol.mine(Player)[0]!.id;
      await carol.close();
      await r.host.tick(2);
      expect(bob.sees(carols)).toBe(false);
    });

    it("lets anyone spawn up to the kind's max, with values clamped into ranges, and resolves with the entity", async () => {
      const [alice, bob] = await players("alice", "bob");
      const item = await spawn(alice, Item, { x: 3, type: 9 });
      expect({ x: item.x, type: item.type, owner: ownerOf(alice, item) }).toEqual({ x: 3, type: 5, owner: "alice" });
      expect(bob.view(Item)).toEqual([{ id: item.id, kind: "item", x: 3, type: 5 }]);
      await spawn(bob, Item);
      expect((await spawn(bob, Item, { type: 0 })).type).toBe(1);
      await refused(alice.client.entities.spawn(Item), "3 item");
    });

    it("lets only the leader spawn a leader kind, and no one a self or room kind or one it doesn't declare", async () => {
      const [alice, bob] = await players("alice", "bob");
      await refused(bob.client.entities.spawn(Flag), "leader");
      expect(ownerOf(bob, await spawn(alice, Flag))).toBe("alice");
      await refused(alice.client.entities.spawn(Player), "player");
      await refused(alice.client.entities.spawn(entity("ghost", {})), "ghost");
      await refused(alice.client.entities.spawn(Item, { colour: 1 } as never), "colour");
    });

    it("grants own of a fixed entity only when the room owns it, and moves it with give and release", async () => {
      const [alice, bob] = await players("alice", "bob");
      const flag = await spawn(alice, Flag);
      await refused(bob.client.entities.own(flag), "");
      await refused(alice.client.entities.give(flag, "dave"), "dave");
      await ok(alice.client.entities.give(flag, "bob"));
      expect(ownerOf(alice, flag)).toBe("bob");
      await refused(alice.client.entities.release(flag), "");
      await ok(bob.client.entities.release(flag));
      expect(ownerOf(alice, flag)).toBe("room");
      await ok(alice.client.entities.own(flag));
      expect(ownerOf(bob, flag)).toBe("alice");
    });

    it("drops a write sent before the update that moved its entity", async () => {
      const [alice, bob] = await players("alice", "bob");
      const flag = await spawn(alice, Flag);
      const before = alice.client.update;
      await ok(alice.client.entities.give(flag, "bob"));
      await ok(bob.client.entities.give(flag, "alice"));
      await r.host.tick(2);
      const stale = encodeClient({ type: "write", writes: [{ id: flag.id, changes: encodeChanges(Flag, [{ field: 0, value: 9 }]) }], seq: 100, update: before });
      alice.client.sendRaw(stale, false);
      await r.host.tick(2);
      expect(bob.view(Flag)[0]!.team).toBe(0);
      const current = encodeClient({ type: "write", writes: [{ id: flag.id, changes: encodeChanges(Flag, [{ field: 0, value: 9 }]) }], seq: 101, update: alice.client.update });
      alice.client.sendRaw(current, false);
      await r.host.tick(2);
      expect(bob.view(Flag)[0]!.team).toBe(9);
    });

    it(`grants own of a free entity except within ${FREE_HOLD} ms of its last change of owner`, async () => {
      const [alice, bob] = await players("alice", "bob");
      const item = await spawn(alice, Item);
      await refused(bob.client.entities.own(item), `${FREE_HOLD} ms`);
      await r.host.advance(FREE_HOLD + 50);
      await ok(bob.client.entities.own(item));
      await refused(alice.client.entities.own(item), `${FREE_HOLD} ms`);
      await r.host.advance(FREE_HOLD + 50);
      await ok(alice.client.entities.own(item));
      expect(ownerOf(bob, item)).toBe("alice");
    });

    it("keeps an unowned kind's entities the room's, spawned ones included", async () => {
      const [alice] = await players("alice");
      const rock = await spawn(alice, Rock, { x: 1 });
      expect(ownerOf(alice, rock)).toBe("room");
      await refused(alice.client.entities.own(rock), "");
      await refused(alice.client.entities.delete(rock), "");
    });

    it("deletes an entity only for its owner", async () => {
      const [alice, bob] = await players("alice", "bob");
      const item = await spawn(alice, Item);
      await refused(bob.client.entities.delete(item), "");
      await ok(alice.client.entities.delete(item));
      await r.host.tick(2);
      expect(bob.sees(item.id)).toBe(false);
    });

    it("clamps a write into the field's range and corrects the writer", async () => {
      const [alice, bob] = await players("alice", "bob");
      const me = alice.mine(Player)[0]!;
      me.stamina = 150;
      await r.host.tick(3);
      expect(me.stamina).toBe(100);
      alice.expectCorrected(me.id, "stamina");
      expect(bob.view(Player).find((p) => p.id === me.id)?.stamina).toBe(100);
    });

    it("sends the former owner a write clamped in the tick that gives its entity away", async () => {
      const [alice, bob, carol] = await players("alice", "bob", "carol");
      const me = alice.mine(Player)[0]!;
      me.stamina = 150;
      await ok(alice.client.entities.give(me, "bob"));
      await r.host.tick(2);
      for (const c of [alice, bob, carol]) expect(c.view(Player).find((p) => p.id === me.id)?.stamina).toBe(100);
      expect(ownerOf(alice, me)).toBe("bob");
    });

    it("sends the former owner the room's values over a write refused in the tick that gives its entity away", async () => {
      const [alice, bob, carol] = await players("alice", "bob", "carol");
      const note = await spawn(alice, Note, { text: "hi" });
      const mine = alice.mine(Note)[0]!;
      mine.text = "x".repeat(50);
      await ok(alice.client.entities.give(note, "bob"));
      await r.host.tick(2);
      for (const c of [alice, bob, carol]) expect(c.view(Note)).toEqual([{ id: note.id, kind: "note", text: "hi" }]);
    });

    it("corrects an owner its entity left and came back to in one tick", async () => {
      const [alice, bob] = await players("alice", "bob");
      const me = alice.mine(Player)[0]!;
      me.stamina = 150;
      const there = alice.client.entities.give(me, "bob");
      const back = bob.client.entities.give(me, "alice");
      await ok(there);
      await ok(back);
      await r.host.tick(2);
      for (const c of [alice, bob]) expect(c.view(Player).find((p) => p.id === me.id)?.stamina).toBe(100);
      expect(ownerOf(alice, me)).toBe("alice");
      alice.expectCorrected(me.id, "stamina");
    });

    it("clamps a move faster than the speed limit along the move, after a first write it lets through", async () => {
      const [alice, bob] = await players("alice", "bob");
      const me = alice.mine(Player)[0]!;
      me.x = 100;
      await r.host.tick(3);
      expect(bob.view(Player).find((p) => p.id === me.id)?.x).toBe(100);
      expect(alice.corrections).toEqual([]);
      await r.host.advance(1000);
      me.x = 200;
      me.y = 0;
      await r.host.tick(3);
      const seen = bob.view(Player).find((p) => p.id === me.id)!;
      // 10 units a second for the 1.15 s or so since the first write was applied, more in real time.
      expect(seen.x).toBeGreaterThan(110);
      expect(seen.x).toBeLessThan(116);
      expect(me.x).toBe(seen.x);
      alice.expectCorrected(me.id, "x");
    });

    it("moves an entity written many times in one message at most one tick's distance", async () => {
      const [alice, bob] = await players("alice", "bob");
      const me = alice.mine(Player)[0]!;
      me.x = 100;
      await r.host.tick(3);
      const x = Player.fieldIndex.get("x")!;
      const writes = Array.from({ length: 100 }, (_, i) => ({ id: me.id, changes: encodeChanges(Player, [{ field: x, value: 101 + i }]) }));
      alice.client.sendRaw(encodeClient({ type: "write", writes }), false);
      await r.host.tick(3);
      const seen = bob.view(Player).find((p) => p.id === me.id)!.x as number;
      // 10 units a second for the 150 ms or so since the first write; one tick each would be 150.
      expect(seen).toBeGreaterThan(100);
      expect(seen).toBeLessThan(104);
    });

    it("refuses a write past the kind's bytes, with a correction, and a spawn past them", async () => {
      const [alice, bob] = await players("alice", "bob");
      const note = (await spawn(alice, Note, { text: "hi" })) as unknown as { id: number; text: string };
      const mine = alice.mine(Note)[0]!;
      mine.text = "x".repeat(50);
      await r.host.tick(3);
      expect(mine.text).toBe("hi");
      alice.expectCorrected(note.id, "text");
      expect(bob.view(Note)).toEqual([{ id: note.id, kind: "note", text: "hi" }]);
      await refused(alice.client.entities.spawn(Note, { text: "x".repeat(50) }), "40");
    });

    it("gives a room kind's entity to the room, and a leader kind's to the new leader, when the owner's presence ends", async () => {
      const [alice, bob] = await players("alice", "bob");
      const item = await spawn(alice, Item);
      const flag = await spawn(alice, Flag);
      await alice.close();
      await r.host.advance(PRESENCE_GRACE + 500);
      await r.host.tick(2);
      expect(bob.client.presence.leader).toBe("bob");
      expect([ownerOf(bob, item), ownerOf(bob, flag)]).toEqual(["room", "bob"]);
    });

    it(`refuses a spawn past the ${SIZE} size's ${MAX_ENTITIES} entities`, async () => {
      const [alice] = await players("alice");
      const limit = MAX_ENTITIES;
      // One entity is alice's player; spawns go in batches under the message rate.
      for (let made = 1; made < limit; ) {
        const batch = Math.min(100, limit - made);
        const ids = await ok(Promise.all(Array.from({ length: batch }, () => alice.client.entities.spawn(Rock))));
        expect(ids).toHaveLength(batch);
        made += batch;
        await r.host.advance(1100);
      }
      await refused(alice.client.entities.spawn(Rock), `${limit} entities`);
    });

    it(`kicks connection ${NATIVE_CONNECTION_LIMITS[SIZE] + 1} of a ${SIZE} room with 4003`, async () => {
      start();
      for (let i = 0; i < NATIVE_CONNECTION_LIMITS[SIZE]; i++) await r.connect({ player: `p${i}` });
      await expect(r.connect({ player: "late" })).rejects.toMatchObject({ code: 4003 });
    });

    it("names the leader through the server API", async () => {
      const [, bob] = await players("alice", "bob");
      expect(await r.host.parent.api(r.host.project, r.id, { type: "lead", player: "bob" })).toEqual({ ok: true, result: null });
      expect(await r.host.parent.api(r.host.project, r.id, { type: "lead", player: "dave" })).toMatchObject({ ok: false });
      await r.host.tick(2);
      expect(bob.client.presence.leader).toBe("bob");
    });

    it("keeps entities and owners through a hibernation, and treats an owner who doesn't come back within the grace as having left", async () => {
      const [alice, bob] = await players("alice", "bob");
      const flag = await spawn(alice, Flag);
      const item = await spawn(bob, Item);
      const mine = alice.mine(Player)[0]!.id;
      await r.hibernate();
      expect(
        r
          .stored()
          .entities.map((e) => [e.kind, e.owner])
          .sort(),
      ).toEqual([
        ["flag", "alice"],
        ["item", "bob"],
        ["player", "alice"],
        ["player", "bob"],
      ]);
      const back = await r.connect({ player: "alice" });
      await r.host.tick(2);
      expect(back.mine(Player).map((p) => p.id)).toEqual([mine]);
      expect([ownerOf(back, flag), ownerOf(back, item), back.view(Player).length]).toEqual(["alice", "bob", 2]);
      await r.host.advance(PRESENCE_GRACE + 500);
      await r.host.tick(2);
      expect([ownerOf(back, flag), ownerOf(back, item), back.view(Player).length]).toEqual(["alice", "room", 1]);
      expect(bob.closedWith).toBe(4011);
    });
  });
}

describe("entity rules outside a native room", () => {
  it("make a call to spawn in a room with room code fail with the room's error", async () => {
    const host = createTestHost(defineRoom({ tickRate: 20, schema: defineSchema({ entities: [entity("thing", { x: "f32" })] }) }));
    const alice = await host.room("room").connect({ player: "alice" });
    const out = alice.client.entities.spawn(entity("thing", { x: "f32" })).catch((e: IrtError) => e);
    await host.tick(2);
    expect(await out).toMatchObject({ code: 422, message: expect.stringContaining('no call "spawn"') });
  });

  it("are refused by defineRoom, and a native type refuses what a native room's schema can't have", () => {
    expect(() => defineRoom({ tickRate: 20, schema: World })).toThrow("only native rooms read");
    const host = (schema: ReturnType<typeof defineSchema>, tickRate?: number) => nativeTestHost({ native: true, schema, tickRate });
    expect(() => host(defineSchema({ state: entity("state", { round: "u8" }) }))).toThrow("state and private kinds have no fields");
    expect(() => host(defineSchema({ entities: [entity("secret", { a: "u8" }, { hidden: true })] }))).toThrow("hidden");
    expect(() => host(defineSchema({ entities: [entity("note", { a: "u8" }, { restricted: ["a"] })] }))).toThrow("restricted");
    expect(() => host(defineSchema({ entities: [entity("bad", { a: "u8" }, { spawn: "self" })] }))).toThrow('needs onOwnerLeave "delete"');
    expect(() => host(World, 61)).toThrow("1 to 60");
  });
});
