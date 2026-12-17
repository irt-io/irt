import { testRoom } from "@irtio/testing";
import { describe, expect, expectTypeOf, it } from "vitest";
import { defineRoom, defineSchema, entity, type RoomEntity } from "./index.js";

// A team game: each player owns a unit, teammates and spectators get its hp and plan, and
// enemies hold the defaults. Players are named for their team: red*, blue*, or a spectator.
const Unit = entity("unit", { team: "u8", x: "f32", hp: "u8", plan: "string" }, { restricted: ["hp", "plan"], writable: ["plan"] });
const schema = defineSchema({ entities: [Unit] });
const TEAMS: Record<string, number> = { red: 1, blue: 2 };

function teams(opts: { interest?: boolean } = {}) {
  const calls = { keysOf: 0, subscriptionsOf: 0 };
  const def = defineRoom({
    tickRate: 20,
    schema,
    data: () => ({ team: {} as Record<string, number | undefined>, still: false }),
    ...(opts.interest && { interest: { keysOf: () => ["all"], subscriptionsOf: () => ["all"] } }),
    audiences: {
      keysOf(e) {
        calls.keysOf++;
        return [`team:${(e as RoomEntity<typeof Unit>).team}`, "spectators"];
      },
      subscriptionsOf(conn, { room }) {
        calls.subscriptionsOf++;
        const team = room.data.team[conn.player];
        return team === undefined ? ["spectators"] : [`team:${team}`];
      },
    },
    onJoin(conn, { room }) {
      const team = TEAMS[conn.player.replace(/\d+$/, "")];
      if (!(conn.player in room.data.team)) room.data.team[conn.player] = team;
      if (team !== undefined && [...room.entities.ownedBy(conn.player, Unit)].length === 0) {
        room.entities.create(Unit, { team, hp: 100 + [...room.entities.all(Unit)].length }, { owner: conn.player });
      }
    },
    onTick({ room }) {
      if (room.data.still) return;
      for (const u of room.entities.all(Unit)) u.x += 1;
    },
    onMessage(msg, { room, connection: conn }) {
      const m = msg as { join?: number; switch?: number; hp?: number; give?: string };
      const [mine] = room.entities.ownedBy(conn.player, Unit);
      if (m.join !== undefined) room.data.team[conn.player] = m.join;
      if (mine && m.hp !== undefined) mine.hp = m.hp;
      if (mine && m.switch !== undefined) mine.team = m.switch;
      if (mine && m.give !== undefined) room.entities.setOwner(mine, m.give);
    },
  });
  return { def, calls };
}

type Client = Awaited<ReturnType<ReturnType<typeof testRoom<any, any, any, any>>["connect"]>>;
/** The hp and plan of each unit a client holds, by the team the unit is on and its hp in the room. */
const held = (c: Client, room: ReturnType<typeof testRoom<any, any, any, any>>) =>
  c.view(Unit).map((u) => {
    const live = room.live.entities.get(u.id) as unknown as RoomEntity<typeof Unit>;
    return { team: live.team, hp: u.hp, plan: u.plan, live: live.hp };
  });

describe("audiences", () => {
  for (const interest of [false, true]) {
    it(`send teammates and spectators a unit's restricted fields, and enemies the defaults, ${interest ? "with" : "without"} interest`, async () => {
      const { def } = teams({ interest });
      const room = testRoom(def);
      const red1 = await room.connect({ player: "red1" });
      const red2 = await room.connect({ player: "red2" });
      const blue1 = await room.connect({ player: "blue1" });
      const spec = await room.connect({ player: "spec" });
      await room.host.tick();
      red1.send({ hp: 7 });
      blue1.send({ hp: 9 });
      await room.host.tick(2);
      const hps = (c: Client) => Object.fromEntries(held(c, room).map((u) => [u.live, u.hp]));
      // Units by their hp in the room: red1's 7, red2's 101 and blue1's 9.
      expect(hps(red1)).toEqual({ 7: 7, 101: 101, 9: 0 });
      expect(hps(red2)).toEqual({ 7: 7, 101: 101, 9: 0 });
      expect(hps(blue1)).toEqual({ 7: 0, 101: 0, 9: 9 });
      expect(hps(spec)).toEqual({ 7: 7, 101: 101, 9: 9 });
      // Enemies still get the public fields.
      for (const c of [red1, blue1]) for (const u of c.view(Unit)) expect(u.x).toBe((room.live.entities.get(u.id) as unknown as { x: number }).x);
      room.expectConverged();
    });

    it(`send restricted fields when a connection's audience keys change and defaults when it loses them, ${interest ? "with" : "without"} interest`, async () => {
      const room = testRoom(teams({ interest }).def);
      await room.connect({ player: "red1" });
      await room.connect({ player: "blue1" });
      const spec = await room.connect({ player: "spec" });
      await room.host.tick();
      spec.send({ join: 2 });
      await room.host.tick();
      expect(held(spec, room).map((u) => [u.team, u.hp])).toEqual([
        [1, 0],
        [2, 101],
      ]);
      spec.send({ join: 1 });
      await room.host.tick();
      expect(held(spec, room).map((u) => [u.team, u.hp])).toEqual([
        [1, 100],
        [2, 0],
      ]);
      room.expectConverged();
    });

    it(`send restricted fields when an entity's audience keys change, and defaults when they no longer match, ${interest ? "with" : "without"} interest`, async () => {
      const room = testRoom(teams({ interest }).def);
      const red1 = await room.connect({ player: "red1" });
      const red2 = await room.connect({ player: "red2" });
      const blue1 = await room.connect({ player: "blue1" });
      await room.host.tick();
      const id = red1.mine(Unit)[0]!.id;
      const hp = (c: Client) => c.view(Unit).find((u) => u.id === id)!.hp;
      expect([hp(red2), hp(blue1)]).toEqual([100, 0]);
      red1.send({ switch: 2 });
      await room.host.tick();
      expect([hp(red1), hp(red2), hp(blue1)]).toEqual([100, 0, 100]);
      room.expectConverged();
    });

    it(`send a previous owner its owner op before the defaults, and a new owner the values, ${interest ? "with" : "without"} interest`, async () => {
      const room = testRoom(teams({ interest }).def);
      const red1 = await room.connect({ player: "red1" });
      const blue1 = await room.connect({ player: "blue1" });
      await room.host.tick();
      const [mine] = red1.mine(Unit);
      // plan is writable, so red1's client would keep "attack" if it still owned the unit when the defaults came.
      mine!.plan = "attack";
      await room.host.tick();
      red1.send({ switch: 2, give: "blue1" });
      await room.host.tick();
      const unit = (c: Client) => c.view(Unit).find((u) => u.id === mine!.id)!;
      expect(red1.client.entities.ownerOf(mine as never)).toBe("blue1");
      expect([unit(red1).hp, unit(red1).plan]).toEqual([0, ""]);
      expect([unit(blue1).hp, unit(blue1).plan]).toEqual([100, "attack"]);
      expect(blue1.client.entities.ownerOf(unit(blue1) as never)).toBe("blue1");
      await room.host.tick(2);
      expect([unit(red1).hp, unit(red1).plan]).toEqual([0, ""]);
      room.expectConverged();
    });
  }

  it("send a resuming connection every unit again, by the access it has at the resume", async () => {
    const room = testRoom(teams().def);
    await room.connect({ player: "red1" });
    const blue1 = await room.connect({ player: "blue1" });
    room.live.data.still = true;
    await room.host.tick();
    blue1.drop();
    // The units don't change, but blue1's audience does while it's away.
    room.live.data.team.blue1 = 1;
    await blue1.reconnected();
    await room.host.tick();
    // Red's unit, which blue1 now shares a key with, and its own.
    expect(held(blue1, room).map((u) => [u.team, u.hp])).toEqual([
      [1, 100],
      [2, 101],
    ]);
    room.expectConverged();
  });

  it("send a join between ticks restricted fields by its access in its first update", async () => {
    const room = testRoom(teams({ interest: true }).def);
    await room.connect({ player: "red1" });
    await room.host.tick();
    const tick = room.live.tick;
    const red2 = await room.connect({ player: "red2" });
    expect(room.live.tick).toBe(tick);
    expect(held(red2, room).map((u) => [u.team, u.hp])).toEqual([
      [1, 100],
      [1, 101],
    ]);
  });

  it("are never called by a room without restricted fields", async () => {
    const calls = { n: 0 };
    const Plain = entity("plain", { x: "f32" });
    const room = testRoom(
      defineRoom({
        tickRate: 20,
        schema: defineSchema({ entities: [Plain] }),
        audiences: { keysOf: () => (calls.n++, []), subscriptionsOf: () => (calls.n++, []) },
        onJoin: (_c, { room }) => void room.entities.create(Plain, {}),
      }),
    );
    await room.connect({ player: "alice" });
    await room.host.tick(2);
    expect(calls.n).toBe(0);
  });

  it("work out an entity's keys only when it's created or changed", async () => {
    const { def, calls } = teams();
    const room = testRoom(def);
    await room.connect({ player: "red1" });
    await room.host.tick();
    const before = { ...calls };
    // Only the tick's move changes the unit.
    await room.host.tick(3);
    expect(calls.keysOf - before.keysOf).toBe(3);
    expect(calls.subscriptionsOf - before.subscriptionsOf).toBe(3);
  });

  // Block-versus F7: each player's well holds its next pieces, which its owner predicts from and
  // spectators watch, but opponents mustn't see.
  it("show players their own preview only, and spectators every preview, without a second entity", async () => {
    const Well = entity("well", { player: "string", rows: "bytes", next: "bytes", score: "u32" }, { restricted: ["next"] });
    const room = testRoom(
      defineRoom({
        tickRate: 20,
        schema: defineSchema({ entities: [Well] }),
        audiences: {
          keysOf: () => ["spectators"],
          subscriptionsOf: (conn) => (conn.data.spectator ? ["spectators"] : []),
        },
        onJoin(conn, { room }) {
          if (conn.player.startsWith("spec")) conn.data.spectator = true;
          else room.entities.create(Well, { player: conn.player, next: new Uint8Array([conn.player.length, 1, 2]) }, { owner: conn.player });
        },
        onTick({ room }) {
          for (const w of room.entities.all(Well)) w.next = new Uint8Array([...w.next.slice(1), w.next[0]!]);
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const spec = await room.connect({ player: "spec" });
    await room.host.tick(3);
    const previews = (c: Client) => Object.fromEntries(c.view(Well).map((w) => [w.player, [...(w.next as Uint8Array)]]));
    const live = Object.fromEntries([...room.live.entities.all(Well)].map((w) => [w.player, [...w.next]]));
    expect(previews(alice)).toEqual({ alice: live.alice, bob: [] });
    expect(previews(bob)).toEqual({ alice: [], bob: live.bob });
    expect(previews(spec)).toEqual(live);
    room.expectConverged();
  });

  it("in a room without ticks, apply a connection's new keys with the state update its change to room state sends, and keys from elsewhere at the next one", async () => {
    const Card = entity("card", { suit: "u8", face: "u8" }, { restricted: ["face"] });
    const Table = entity("table", { round: "u32" });
    const room = testRoom(
      defineRoom({
        schema: defineSchema({ state: Table, entities: [Card] }),
        audiences: {
          keysOf: () => ["dealer"],
          subscriptionsOf: (conn, { room }) => (conn.data.dealer || room.state.round === 2 ? ["dealer"] : []),
        },
        onCreate({ room }) {
          room.entities.create(Card, { suit: 1, face: 12 });
        },
        onMessage(msg, { room, connection: conn }) {
          if (msg === "deal") conn.data.dealer = true;
          else room.state.round += 1;
        },
      }),
    );
    const ada = await room.connect({ player: "ada" });
    const bob = await room.connect({ player: "bob" });
    await room.settle();
    const face = (c: Client) => c.view(Card)[0]!.face;
    expect(face(ada)).toBe(0);
    // connection.data isn't room state, so nothing goes out until room state next changes.
    ada.send("deal");
    await room.host.advance(1000);
    expect(face(ada)).toBe(0);
    ada.send("next");
    await room.host.advance(0);
    expect([face(ada), face(bob)]).toEqual([12, 0]);
    // A key read from room state applies in the update that changed it.
    bob.send("next");
    await room.host.advance(0);
    expect(face(bob)).toBe(12);
    room.expectConverged();
  });
});

describe("audience keys by kind", () => {
  const Scout = entity("scout", { team: "u8", orders: "string" }, { restricted: ["orders"] });
  const Spy = entity("spy", { cover: "string", target: "string" }, { restricted: ["target"] });
  const Tree = entity("tree", { x: "f32" });
  const schema = defineSchema({ entities: [Scout, Spy, Tree] });
  const teamOf = (player: string) => (player.startsWith("red") ? 1 : 2);

  it("calls each kind's function with its entities, and gives a kind left out of the map no keys", async () => {
    const room = testRoom(
      defineRoom({
        tickRate: 20,
        schema,
        audiences: {
          keysOf: {
            scout(scout) {
              expectTypeOf(scout.team).toEqualTypeOf<number>();
              return [`team:${scout.team}`];
            },
          },
          subscriptionsOf: (c) => [`team:${teamOf(c.player)}`],
        },
        onJoin(conn, { room }) {
          room.entities.create(Scout, { team: teamOf(conn.player), orders: `${conn.player}'s orders` }, { owner: conn.player });
          room.entities.create(Spy, { cover: conn.player, target: `${conn.player}'s target` }, { owner: conn.player });
        },
      }),
    );
    const red1 = await room.connect({ player: "red1" });
    const red2 = await room.connect({ player: "red2" });
    const blue1 = await room.connect({ player: "blue1" });
    await room.host.tick();
    const orders = (c: Client) => c.view(Scout).map((s) => s.orders).filter(Boolean).sort();
    expect(orders(red1)).toEqual(["red1's orders", "red2's orders"]);
    expect(orders(blue1)).toEqual(["blue1's orders"]);
    // Spies have no audience keys, so only each spy's owner gets its target.
    for (const [c, player] of [[red1, "red1"], [red2, "red2"], [blue1, "blue1"]] as const) {
      expect(c.view(Spy).map((s) => s.target).filter(Boolean)).toEqual([`${player}'s target`]);
    }
  });

  it("are checked by defineRoom", () => {
    const subscriptionsOf = () => [];
    // @ts-expect-error the schema has no kind ghost
    expect(() => defineRoom({ tickRate: 20, schema, audiences: { keysOf: { ghost: () => [] }, subscriptionsOf } })).toThrow(
      "audiences.keysOf has a function for ghost, which isn't an entity kind of the room's schema",
    );
    expect(() => defineRoom({ tickRate: 20, schema, audiences: { keysOf: { tree: () => [] }, subscriptionsOf } })).toThrow(
      "audiences.keysOf has a function for tree, which has no restricted fields, so it has no audience",
    );
    // @ts-expect-error a spy has no team
    defineRoom({ tickRate: 20, schema, audiences: { keysOf: { spy: (spy) => [spy.team] }, subscriptionsOf } });
  });
});
