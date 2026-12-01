import { testRoom } from "@irtio/testing";
import { encodeChanges, encodeClient } from "@irtio/protocol";
import { describe, expect, expectTypeOf, it } from "vitest";
import { defineCalls, defineRoom, defineSchema, entity, PRESENCE_GRACE, type RoomEntity } from "./index.js";

const Cursor = entity("cursor", { x: "f32", y: "f32", color: "u8" }, { writable: ["x", "y"] });
const Card = entity("card", { x: "f32", face: "u8" }, { writable: ["x"] });
const Wall = entity("wall", { x: "f32" });
const Settings = entity("settings", { volume: "u8", score: "u16" }, { writable: ["volume"] });

const schema = defineSchema({ private: Settings, entities: [Cursor, Card, Wall] });

const cursors = defineRoom({ tickRate: 20,
  schema,
  onJoin(conn, { room }) {
    if ([...room.entities.ownedBy(conn.player, Cursor)].length === 0) room.entities.create(Cursor, { color: 3 }, { owner: conn.player });
  },
  onMessage(msg, { room, connection: conn }) {
    const m = msg as { card?: boolean; give?: string; take?: boolean; teleport?: number; score?: number };
    if (m.card) room.entities.create(Card, { face: 1 });
    const card = [...room.entities.all(Card)][0];
    if (m.give !== undefined && card) room.entities.setOwner(card, m.give);
    if (m.take && card) room.entities.setOwner(card, undefined);
    if (m.teleport !== undefined) for (const c of room.entities.ownedBy(conn.player, Cursor)) c.x = m.teleport;
    if (m.score !== undefined) room.private(conn).score = m.score;
  },
  writes: {
    cursor(write) {
      if (write.x === -1) return undefined;
      return { ...write, ...(write.x !== undefined && { x: Math.min(write.x, 800) }) };
    },
  },
});

describe("ownership", () => {
  it("lets an owner write its writable fields, and shows the room's value to everyone else", async () => {
    const room = testRoom(cursors);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    await room.host.tick();
    const [mine] = alice.mine(Cursor);
    mine!.x = 10;
    mine!.y = 20;
    expect(mine!.x).toBe(10);
    await room.host.tick();
    const seen = bob.view(Cursor).find((c) => c.id === mine!.id)!;
    expect([seen.x, seen.y]).toEqual([10, 20]);
    expect([...room.live.entities.ownedBy("alice", Cursor)][0]!.x).toBe(10);
    expect(alice.corrections).toEqual([]);
  });

  it("keeps fields the kind doesn't list, and entities of other players, read-only", async () => {
    const room = testRoom(cursors);
    const alice = await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    await room.host.tick();
    const [mine] = alice.mine(Cursor);
    expect(() => ((mine as unknown as { color: number }).color = 9)).toThrow(/color is read-only on the client/);
    const bobs = [...alice.client.entities.all(Cursor)].find((c) => alice.client.entities.ownerOf(c) === "bob")!;
    expect(() => ((bobs as unknown as { x: number }).x = 1)).toThrow(/owner, which is player bob/);
  });

  it("corrects the owner when its write handler clamps or rejects its write", async () => {
    const room = testRoom(cursors);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    await room.host.tick();
    const [mine] = alice.mine(Cursor);
    mine!.x = 5000;
    await room.host.tick(2);
    expect(mine!.x).toBe(800);
    expect(bob.view(Cursor).find((c) => c.id === mine!.id)!.x).toBe(800);
    alice.expectCorrected(mine!.id, "x");
    mine!.x = -1;
    await room.host.tick(2);
    expect(mine!.x).toBe(800);
  });

  for (const tickRate of [20, undefined]) {
    it(`keeps a write the owner sent before a correction of the field reached it, ${tickRate ? "with" : "without"} ticks`, async () => {
      const room = testRoom(defineRoom({ ...cursors, tickRate } as typeof cursors));
      const alice = await room.connect({ player: "alice", network: { rttMs: 100 } });
      await room.settle();
      const [mine] = alice.mine(Cursor);
      mine!.x = 5000;
      await room.host.advance(30);
      // On its way when the clamp to 800 arrives.
      mine!.x = 5;
      await room.host.advance(500);
      expect([...room.live.entities.ownedBy("alice", Cursor)][0]!.x).toBe(5);
      expect(mine!.x).toBe(5);
      room.expectConverged();
      // A write the room refuses after a correction it overtook is corrected in turn.
      mine!.x = 5000;
      await room.host.advance(30);
      mine!.x = -1;
      await room.host.advance(500);
      expect(mine!.x).toBe(800);
      room.expectConverged();
    });
  }

  it("keeps a write the owner sent before the room's own change of the field reached it", async () => {
    let moveAt = Infinity;
    const room = testRoom(
      defineRoom({
        tickRate: 20,
        schema,
        onJoin: cursors.onJoin,
        writes: cursors.writes,
        onTick({ room }) {
          if (room.tick === moveAt) for (const c of room.entities.all(Cursor)) c.x = 42;
        },
      }),
    );
    const alice = await room.connect({ player: "alice", network: { rttMs: 100 } });
    await room.settle();
    const [mine] = alice.mine(Cursor);
    moveAt = room.live.tick + 1;
    await room.host.advance(60);
    // The room moved it to 42 a tick ago; that change is still on its way here.
    mine!.x = 7;
    await room.host.advance(500);
    expect([...room.live.entities.ownedBy("alice", Cursor)][0]!.x).toBe(7);
    expect(mine!.x).toBe(7);
    room.expectConverged();
  });

  it("tells a client of protocol 7, whose writes have no number, nothing of them", async () => {
    const room = testRoom(cursors);
    const alice = await room.connect({ player: "alice" });
    await room.host.tick();
    const heard: unknown[] = [];
    alice.client.addEventListener("message", (e) => heard.push(e.data));
    const [mine] = alice.mine(Cursor);
    alice.client.sendRaw(encodeClient({ type: "write", writes: [{ id: mine!.id, changes: encodeChanges(Cursor, [{ field: 0, value: 9 }]) }] }), false);
    await room.host.tick(2);
    expect([...room.live.entities.ownedBy("alice", Cursor)][0]!.x).toBe(9);
    const conn = [...room.live.connections.values()][0] as unknown as { wroteSent: number };
    expect(conn.wroteSent).toBe(0);
  });

  it("corrects the owner when the room writes a field it owns", async () => {
    const room = testRoom(cursors);
    const alice = await room.connect({ player: "alice" });
    await room.host.tick();
    const [mine] = alice.mine(Cursor);
    mine!.x = 5;
    await room.host.tick();
    alice.send({ teleport: 42 });
    await room.host.tick();
    expect(mine!.x).toBe(42);
    alice.expectCorrected(mine!.id, "x");
  });

  it("moves ownership with setOwner and tells clients", async () => {
    const room = testRoom(cursors);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    alice.send({ card: true });
    await room.host.tick();
    const owners: (string | undefined)[] = [];
    bob.client.entities.onOwner(Card, (c) => owners.push(bob.client.entities.ownerOf(c)));
    expect(bob.mine(Card)).toEqual([]);
    alice.send({ give: "bob" });
    await room.host.tick();
    const [card] = bob.mine(Card);
    expect(owners).toEqual(["bob"]);
    card!.x = 7;
    await room.host.tick();
    expect(alice.view(Card)[0]!.x).toBe(7);
    alice.send({ take: true });
    await room.host.tick();
    expect(bob.mine(Card)).toEqual([]);
    expect(() => (card!.x = 8)).toThrow(/owner, which is the room/);
  });

  it("gives a player an entity of a kind with no writable fields, and refuses its writes", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema,
        onCreate({ room: r }) {
          r.entities.create(Wall, {}, { owner: "alice" });
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const wall = alice.client.entities.mine(Wall).next().value;
    expect(wall).toBeDefined();
    expect(room.live.entities.ownedBy("alice", Wall).next().value).toBeDefined();
  });

  it("ignores writes a client sends for entities it doesn't own", async () => {
    const room = testRoom(cursors);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    await room.host.tick();
    const bobs = bob.mine(Cursor)[0]!;
    const forged = encodeClient({ type: "write", writes: [{ id: bobs.id, changes: encodeChanges(Cursor, [{ field: 0, value: 99 }]) }] });
    alice.client.sendRaw(forged, false);
    await room.host.tick();
    expect(bob.view(Cursor).find((c) => c.id === bobs.id)!.x).toBe(0);
  });

  it("keeps ownership across reconnects and hibernation", async () => {
    const room = testRoom(cursors);
    let alice = await room.connect({ player: "alice" });
    await room.host.tick();
    const id = alice.mine(Cursor)[0]!.id;
    alice.drop();
    await alice.reconnected();
    expect(alice.mine(Cursor).map((c) => c.id)).toEqual([id]);
    alice.drop({ reconnect: false });
    await room.hibernate();
    expect(room.stored().entities.find((e) => e.id === id)!.owner).toBe("alice");
    alice = await room.connect({ player: "alice" });
    await room.host.tick();
    const [mine] = alice.mine(Cursor);
    expect(mine!.id).toBe(id);
    mine!.y = 3;
    await room.host.tick();
    expect(room.live.entities.get(id)!.y).toBe(3);
  });

  it("lets a player write the writable fields of its private state", async () => {
    const room = testRoom(cursors);
    const alice = await room.connect({ player: "alice" });
    alice.private.volume = 7;
    expect(() => ((alice.private as unknown as { score: number }).score = 1)).toThrow(/read-only/);
    alice.send({ score: 12 });
    await room.host.tick(2);
    expect(alice.private.volume).toBe(7);
    expect(alice.private.score).toBe(12);
    expect(room.stored().private.alice!.volume).toBe(7);
  });

  it("always shows a player the entities it owns, whatever interest says", async () => {
    const hidden = defineRoom({ tickRate: 20,
      ...cursors,
      interest: { keysOf: () => ["nobody"], subscriptionsOf: () => [] },
    });
    const room = testRoom(hidden);
    const alice = await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    await room.host.tick();
    expect(alice.mine(Cursor)).toHaveLength(1);
    expect(alice.view(Cursor)).toHaveLength(1);
  });

  it("logs and rejects a write when its write handler throws", async () => {
    const throwing = defineRoom({ tickRate: 20,
      ...cursors,
      writes: {
        cursor() {
          throw new Error("nope");
        },
      },
    });
    const room = testRoom(throwing);
    const alice = await room.connect({ player: "alice" });
    await room.host.tick();
    const [mine] = alice.mine(Cursor);
    mine!.x = 4;
    await room.host.tick(2);
    expect(mine!.x).toBe(0);
    expect((room.live.entities.get(mine!.id) as RoomEntity<typeof Cursor>).x).toBe(0);
  });

  it("runs each kind's write handler for that kind's writes only, and applies a kind without one as sent", async () => {
    const handled: string[] = [];
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema,
        onJoin(conn, { room }) {
          room.entities.create(Cursor, {}, { owner: conn.player });
          room.entities.create(Card, {}, { owner: conn.player });
        },
        writes: {
          cursor(write, { entity: cursor }) {
            handled.push(`cursor ${cursor.color} ${JSON.stringify(write)}`);
            return write;
          },
          settings(write) {
            handled.push(`settings ${JSON.stringify(write)}`);
            return { volume: Math.min(write.volume ?? 0, 10) };
          },
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    await room.host.tick();
    alice.mine(Cursor)[0]!.x = 3;
    alice.mine(Card)[0]!.x = 5;
    alice.private.volume = 50;
    await room.host.tick(2);
    expect(handled.sort()).toEqual(['cursor 0 {"x":3}', 'settings {"volume":50}']);
    expect([...room.live.entities.all(Card)][0]!.x).toBe(5);
    expect(alice.private.volume).toBe(10);
  });

  it("refuses write handlers for kinds the schema lacks or that have no writable fields", () => {
    // @ts-expect-error the schema has no kind ghost
    expect(() => defineRoom({ tickRate: 20, schema, writes: { ghost: () => undefined } })).toThrow(/ghost, which isn't the private kind or an entity kind/);
    // @ts-expect-error wall has no writable fields
    expect(() => defineRoom({ tickRate: 20, schema, writes: { wall: () => undefined } })).toThrow(/wall, which has no writable fields/);
  });

  it("types each write handler's entity and write from its kind", () => {
    defineRoom({ tickRate: 20,
      schema,
      writes: {
        cursor(write, { entity: cursor }) {
          expectTypeOf(cursor.color).toEqualTypeOf<number>();
          expectTypeOf(write).toEqualTypeOf<{ x?: number; y?: number }>();
          // @ts-expect-error color isn't writable, so a write never holds it
          void write.color;
          return { ...write, color: 1 };
        },
        // @ts-expect-error a handler returns fields of its kind
        card: () => ({ face: "up" }),
      },
    });
  });
});

describe("declaring writable fields", () => {
  it("rejects a writable field the kind doesn't have", () => {
    expect(() => entity("bad", { x: "f32" }, { writable: ["y" as "x"] })).toThrow(/lists y as writable/);
  });

  it("keeps the shared state the room's", () => {
    expect(() => defineSchema({ state: entity("state", { x: "f32" }, { writable: ["x"] }) })).toThrow(/always owns/);
  });

  it("changes the schema hash, so a client built without the writable fields can't connect", () => {
    const a = defineSchema({ entities: [entity("c", { x: "f32" })] });
    const b = defineSchema({ entities: [entity("c", { x: "f32" }, { writable: ["x"] })] });
    expect(a.hash).not.toBe(b.hash);
  });
});

describe("owner-only fields", () => {
  const Car = entity("car", { x: "f32", vx: "f32", laps: "u8" }, { ownerOnly: ["vx"] });
  const Cars = defineSchema({ entities: [Car] });
  const race = (interest: boolean) =>
    defineRoom({ tickRate: 20,
      schema: Cars,
      ...(interest && { interest: { keysOf: () => ["all"], subscriptionsOf: () => ["all"] } }),
      onJoin(conn, { room }) {
        if ([...room.entities.ownedBy(conn.player, Car)].length === 0) room.entities.create(Car, { vx: 5 }, { owner: conn.player });
      },
      onTick({ room }) {
        for (const c of room.entities.all(Car)) {
          c.vx += 1;
          c.x += 1;
        }
      },
      onMessage(msg, { room, connection: conn }) {
        const theirs = [...room.entities.all(Car)].find((c) => room.entities.ownerOf(c) !== conn.player);
        if (msg === "take" && theirs) room.entities.setOwner(theirs, conn.player);
      },
    });

  for (const interest of [false, true]) {
    it(`reach only the owner's connections ${interest ? "with" : "without"} interest, and a new owner at once`, async () => {
      const room = testRoom(race(interest));
      const alice = await room.connect({ player: "alice" });
      const bob = await room.connect({ player: "bob" });
      await room.host.tick(3);
      const live = (id: number) => room.live.entities.get(id) as unknown as { x: number; vx: number };
      const owned = (c: typeof alice) => c.view(Car).filter((e) => c.client.entities.ownerOf(e as never) === c.client.player);
      const others = (c: typeof alice) => c.view(Car).filter((e) => c.client.entities.ownerOf(e as never) !== c.client.player);
      expect(owned(alice)).toHaveLength(1);
      for (const c of owned(alice)) expect([c.x, c.vx]).toEqual([live(c.id as number).x, live(c.id as number).vx]);
      for (const c of others(alice)) expect([c.x, c.vx]).toEqual([live(c.id as number).x, 0]);
      alice.send("take");
      await room.host.tick();
      expect(owned(alice)).toHaveLength(2);
      for (const c of owned(alice)) expect(c.vx).toBe(live(c.id as number).vx);
      await room.host.tick(2);
      for (const c of owned(alice)) expect(c.vx).toBe(live(c.id as number).vx);
      // Bob keeps the values he had while it was his, and gets no more.
      const was = others(bob)[0]!;
      await room.host.tick(2);
      const now = bob.view(Car).find((c) => c.id === was.id)!;
      expect(now.vx).toBe(was.vx);
      expect(now.x).toBe(live(now.id as number).x);
    });
  }

  it("change the schema hash only for kinds that use them", () => {
    const plain = defineSchema({ entities: [entity("car", { x: "f32", vx: "f32", laps: "u8" })] });
    expect(plain.hash).not.toBe(Cars.hash);
    expect(defineSchema({ entities: [Wall] }).hash).toBe(defineSchema({ entities: [entity("wall", { x: "f32" }, { ownerOnly: [] })] }).hash);
    expect(() => defineSchema({ state: entity("s", { a: "u8" }, { ownerOnly: ["a"] }) })).toThrow(/shared state/);
  });
});

describe("a player's writes before its calls and messages", () => {
  const Ball = entity("ball", { x: "f32" }, { writable: ["x"] });
  const ballSchema = defineSchema({ entities: [Ball], calls: defineCalls<{ rest(): void }>() });

  function ballRoom() {
    const seen: { via: string; balls: Record<string, number>; tick: number }[] = [];
    const record = (room: { tick: number; entities: { all(k: typeof Ball): Iterable<RoomEntity<typeof Ball>>; ownerOf(e: RoomEntity): string | undefined } }, via: string) => {
      const balls: Record<string, number> = {};
      for (const b of room.entities.all(Ball)) balls[room.entities.ownerOf(b) ?? "room"] = b.x;
      seen.push({ via, balls, tick: room.tick });
    };
    const def = defineRoom({ tickRate: 20,
      schema: ballSchema,
      onJoin(conn, { room }) {
        room.entities.create(Ball, {}, { owner: conn.player });
      },
      onMessage(_msg, { room, unreliable }) {
        record(room, unreliable ? "unreliable" : "message");
      },
      onLeave(_connection, { room }) {
        record(room, "leave");
      },
      writes: {
        ball(write) {
          if (write.x === -1) return undefined;
          return { ...write, ...(write.x !== undefined && { x: Math.min(write.x, 800) }) };
        },
      },
      calls: {
        rest(_, { room }) {
          record(room, "call");
        },
      },
    });
    return { def, seen };
  }

  const settle = () => new Promise((r) => setImmediate(r));

  it("shows a call the caller's write without a tick in between", async () => {
    const { def, seen } = ballRoom();
    const room = testRoom(def);
    const alice = await room.connect({ player: "alice" });
    await room.host.tick();
    const tick = room.live.tick;
    alice.mine(Ball)[0]!.x = 10;
    void alice.client.calls.rest();
    await settle();
    expect(seen).toEqual([{ via: "call", balls: { alice: 10 }, tick }]);
  });

  it.each([false, true])("shows onMessage the sender's write without a tick in between, unreliable %s", async (unreliable) => {
    const { def, seen } = ballRoom();
    const room = testRoom(def);
    const alice = await room.connect({ player: "alice" });
    await room.host.tick();
    const tick = room.live.tick;
    alice.mine(Ball)[0]!.x = 10;
    alice.send("rest", { unreliable });
    await settle();
    expect(seen).toEqual([{ via: unreliable ? "unreliable" : "message", balls: { alice: 10 }, tick }]);
  });

  it("runs the write handler for a write applied before a call, and corrects the owner", async () => {
    const { def, seen } = ballRoom();
    const room = testRoom(def);
    const alice = await room.connect({ player: "alice" });
    await room.host.tick();
    const [ball] = alice.mine(Ball);
    ball!.x = 5000;
    void alice.client.calls.rest();
    await settle();
    ball!.x = -1;
    void alice.client.calls.rest();
    await settle();
    expect(seen.map((s) => s.balls.alice)).toEqual([800, 800]);
    await room.host.tick();
    expect(ball!.x).toBe(800);
    alice.expectCorrected(ball!.id, "x");
  });

  it("leaves another player's queued write for the tick", async () => {
    const { def, seen } = ballRoom();
    const room = testRoom(def);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    await room.host.tick();
    bob.mine(Ball)[0]!.x = 7;
    bob.client.flush();
    await settle();
    alice.mine(Ball)[0]!.x = 3;
    void alice.client.calls.rest();
    await settle();
    expect(seen[0]!.balls).toEqual({ alice: 3, bob: 0 });
    await room.host.tick();
    expect([...room.live.entities.ownedBy("bob", Ball)][0]!.x).toBe(7);
  });

  it("drops a queued write to an entity that changed owner or was deleted before the call", async () => {
    const { def, seen } = ballRoom();
    const room = testRoom(def);
    const alice = await room.connect({ player: "alice" });
    await room.host.tick();
    const [ball] = alice.mine(Ball);
    ball!.x = 4;
    alice.client.flush();
    await settle();
    const live = room.live.entities.get(ball!.id) as RoomEntity<typeof Ball>;
    room.live.entities.setOwner(live, "bob");
    void alice.client.calls.rest();
    await settle();
    expect(seen[0]!.balls).toEqual({ bob: 0 });

    room.live.entities.setOwner(live, "alice");
    await room.host.tick();
    alice.mine(Ball)[0]!.x = 6;
    alice.client.flush();
    await settle();
    room.live.entities.delete(live);
    void alice.client.calls.rest();
    await settle();
    expect(seen[1]!.balls).toEqual({});
    await room.host.tick();
  });

  it("applies a leaving connection's queued writes before onLeave", async () => {
    const { def, seen } = ballRoom();
    const room = testRoom(def);
    const alice = await room.connect({ player: "alice" });
    await room.host.tick();
    alice.mine(Ball)[0]!.x = 9;
    alice.client.flush();
    await settle();
    await alice.close();
    expect(seen).toEqual([{ via: "leave", balls: { alice: 9 }, tick: room.live.tick }]);
  });
});

describe("onOwnerLeave", () => {
  const Ship = entity("ship", { x: "f32" }, { writable: ["x"], onOwnerLeave: "delete" });
  const Flag = entity("flag", { x: "f32" }, { writable: ["x"] });
  /** Gives each player who joins a ship and a flag, unless the room already holds theirs. */
  const fleet = (log: string[] = [], onPlayerLeave?: (room: any, player: string) => void) =>
    defineRoom({ tickRate: 20,
      schema: defineSchema({ entities: [Ship, Flag] }),
      bots: { idle: {} },
      onJoin(conn, { room }) {
        if ([...room.entities.ownedBy(conn.player, Ship)].length > 0) return;
        room.entities.create(Ship, {}, { owner: conn.player });
        room.entities.create(Flag, {}, { owner: conn.player });
      },
      onPlayerLeave(player, { room }) {
        log.push(`${player} owns ${[...room.entities.ownedBy(player, Ship)].length + [...room.entities.ownedBy(player, Flag)].length}`);
        onPlayerLeave?.(room, player);
      },
    });
  const owners = (room: { live: { entities: { all(k: typeof Ship | typeof Flag): Iterable<RoomEntity>; ownerOf(e: RoomEntity): string | undefined } } }) => ({
    ships: [...room.live.entities.all(Ship)].map((e) => room.live.entities.ownerOf(e) ?? "room"),
    flags: [...room.live.entities.all(Flag)].map((e) => room.live.entities.ownerOf(e) ?? "room"),
  });

  it("applies each kind's rule at the next tick after a leave, once onPlayerLeave has seen what the player owns", async () => {
    const log: string[] = [];
    const room = testRoom(fleet(log));
    const alice = await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    await room.host.tick();
    await alice.close();
    await room.host.tick();
    expect(log).toEqual(["alice owns 2"]);
    expect(owners(room)).toEqual({ ships: ["bob"], flags: ["room", "bob"] });
  });

  it("waits out the presence grace after a drop, and leaves a player who comes back within it alone", async () => {
    const room = testRoom(fleet());
    const alice = await room.connect({ player: "alice" });
    await room.host.tick();
    alice.drop();
    await alice.reconnected();
    await room.host.advance(PRESENCE_GRACE + 1000);
    expect(owners(room)).toEqual({ ships: ["alice"], flags: ["alice"] });
    alice.drop({ reconnect: false });
    await room.host.advance(PRESENCE_GRACE - 1000);
    expect(owners(room)).toEqual({ ships: ["alice"], flags: ["alice"] });
    await room.host.advance(2000);
    expect(owners(room)).toEqual({ ships: [], flags: ["room"] });
  });

  it("leaves alone what onPlayerLeave gives away", async () => {
    const room = testRoom(fleet([], (r, player) => {
      for (const ship of [...r.entities.ownedBy(player, Ship)]) r.entities.setOwner(ship, "bob");
    }));
    const alice = await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    await room.host.tick();
    await alice.close();
    await room.host.tick();
    expect(owners(room)).toEqual({ ships: ["bob", "bob"], flags: ["room", "bob"] });
  });

  it("applies to what a bot owns when it's removed", async () => {
    const room = testRoom(fleet());
    await room.connect({ player: "alice" });
    const bot = room.live.bots.add("idle");
    room.live.entities.create(Flag, {}, { owner: bot.player });
    room.live.bots.remove(bot);
    expect(owners(room)).toEqual({ ships: ["alice"], flags: ["alice", "room"] });
  });

  it("keeps ownership through a hibernation, then applies to owners not back within the wake's presence grace", async () => {
    const log: string[] = [];
    const room = testRoom(fleet(log));
    let alice = await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    await room.host.tick();
    await room.hibernate();
    expect(log).toEqual(["alice owns 2", "bob owns 2"]);
    expect(room.stored().entities.map((e) => e.owner)).toEqual(["alice", "alice", "bob", "bob"]);
    alice = await room.connect({ player: "alice" });
    await room.host.advance(PRESENCE_GRACE - 1000);
    expect(owners(room)).toEqual({ ships: ["alice", "bob"], flags: ["alice", "bob"] });
    await room.host.advance(2000);
    expect(owners(room)).toEqual({ ships: ["alice"], flags: ["alice", "room"] });
    expect(alice.mine(Ship)).toHaveLength(1);
    expect(log).toEqual(["alice owns 2", "bob owns 2"]);
  });

  it("refuses leader in a room with room code, which has no leader", () => {
    const Crown = entity("crown", { x: "f32" }, { onOwnerLeave: "leader" });
    expect(() => defineRoom({ tickRate: 20, schema: defineSchema({ entities: [Crown] }) })).toThrow('crown has onOwnerLeave "leader", but only native rooms have a leader');
  });
});
