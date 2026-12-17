import { decodePart, decodeServer, PROTOCOL_VERSION } from "@irtio/protocol";
import { createTestHost, TestClock, testRoom } from "@irtio/testing";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { HostFrame } from "./frames.js";
import { RoomHost } from "./host.js";
import { cellKey, combine, defineRoom, defineSchema, defineStepper, entity, EVERYWHERE, grid, json, type Room, type RoomEntity, type RoomOf, type ValuesOf } from "./index.js";

const Shared = entity("shared", { round: "u16" });
const Hand = entity("hand", { cards: "json" });
const Player = entity("player", { owner: "string", x: "f32", y: "f32", hp: "u8" });
const Npc = entity("npc", { x: "f32", y: "f32" });
const Chunk = entity("chunk", { cx: "i32", blocks: "bytes" });

const everyone = defineRoom({ tickRate: 20,
  schema: defineSchema({ state: Shared, private: Hand, entities: [Player, Chunk] }),
  onJoin(conn, { room }) {
    conn.data.player = room.entities.create(Player, { owner: conn.player, x: 0.1, hp: 100 });
    room.private(conn).cards = [conn.player.length];
  },
  onMessage(msg, { room, connection: conn }) {
    const m = msg as { move?: number; round?: number; hand?: number[]; chunk?: number; patch?: [number, number] };
    const p = conn.data.player as RoomEntity<typeof Player>;
    if (m.move !== undefined) p.x = m.move;
    if (m.round !== undefined) room.state.round = m.round;
    if (m.hand) room.private(conn).cards = m.hand;
    if (m.chunk !== undefined) room.entities.create(Chunk, { cx: m.chunk, blocks: new Uint8Array(32 * 32 * 32).fill(m.chunk) });
    if (m.patch) {
      const [cx, value] = m.patch;
      const chunk = [...room.entities.all(Chunk)].find((c) => c.cx === cx)!;
      chunk.patch("blocks", 100, new Uint8Array([value, value]));
    }
    room.send(conn, { ok: true, tick: room.tick });
  },
  onLeave(conn, { room }) {
    room.entities.delete(conn.data.player);
  },
});

describe("state sync without interest", () => {
  it("shows every client every entity, with f32 values rounded like the room's", async () => {
    const room = testRoom(everyone);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    await room.host.tick();
    expect(alice.view(Player).map((p) => p.owner)).toEqual(["alice", "bob"]);
    expect(bob.view(Player).map((p) => p.x)).toEqual([Math.fround(0.1), Math.fround(0.1)]);
    expect(room.live.entities.get(alice.view(Player)[0]!.id as number)!.x).toBe(Math.fround(0.1));
  });

  it("refuses and logs a value a field can't hold, and keeps the room running", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const room = testRoom(
        defineRoom({ tickRate: 20,
          schema: defineSchema({ state: Shared, entities: [Player] }),
          onTick({ room }) {
            if (room.tick !== 2) return;
            room.entities.create(Player, { owner: "npc", x: Number.NaN, hp: 1 }).y = 2;
            room.state.round = 1.5;
          },
        }),
      );
      const alice = await room.connect({ player: "alice" });
      await room.host.tick(3);
      expect(room.live.state.round).toBe(0);
      expect(alice.view(Player).map((p) => [p.x, p.y, p.hp])).toEqual([[0, 2, 1]]);
      expect(logged.mock.calls.map((c) => String(c[0]).split(";")[0])).toEqual(["player.x must be a finite number, not NaN", "shared.round must be an integer, not 1.5"]);
      expect(String(logged.mock.calls[0]![0])).toContain("sync.test.ts");
    } finally {
      logged.mockRestore();
    }
  });

  it("delivers changes, leaves and shared state as whole ticks", async () => {
    const room = testRoom(everyone);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const changes: string[][] = [];
    bob.client.entities.onChange(Player, (_p, changed) => changes.push(changed));
    alice.send({ move: 5, round: 3 });
    await room.host.tick();
    expect(bob.view(Player).find((p) => p.owner === "alice")!.x).toBe(5);
    expect(bob.client.state.round).toBe(3);
    expect(changes).toEqual([["x"]]);
    await alice.close();
    await room.host.tick();
    expect(bob.view(Player).map((p) => p.owner)).toEqual(["bob"]);
  });

  it("counts the shared state, the private state and presence in a client's entities, and not in the room's", async () => {
    const room = testRoom(everyone);
    const alice = await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    await room.host.tick();
    // The shared state, alice's private state, two presence entries and two players.
    expect(alice.client.entities.count).toBe(6);
    expect(room.live.entities.count).toBe(2);
  });

  it("keeps private state to its own player", async () => {
    const room = testRoom(everyone);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    alice.send({ hand: [1, 2, 3] });
    await room.host.tick();
    expect(alice.client.private.cards).toEqual([1, 2, 3]);
    expect(bob.client.private.cards).toEqual([3]);
  });

  it("gives room code any player's private state by player ID, connected or not", async () => {
    const Pack = entity("pack", { potions: "u8" });
    const packs = defineRoom({ tickRate: 20,
      schema: defineSchema({ private: Pack }),
      onMessage(msg, { room, connection: conn }) {
        const to = room.private((msg as { give: string }).give);
        if (!to) throw new Error("they have no pack");
        room.private(conn).potions -= 1;
        to.potions += 1;
      },
      async fetch(request, { room }) {
        const grant = (await request.json()) as { grant?: string };
        if (grant.grant) room.private(grant.grant, { create: true }).potions += 5;
        return Response.json(Object.fromEntries(room.privatePlayers().map((p) => [p, room.private(p)!.potions])));
      },
    });
    const room = testRoom(packs);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const grant = async (player: string) => (await room.fetch("/", { method: "POST", body: JSON.stringify({ grant: player }) })).json();
    await grant("alice");
    await bob.close();
    alice.send({ give: "bob" });
    await room.host.tick();
    expect(alice.client.private.potions).toBe(4);
    expect(await grant("carol")).toEqual({ alice: 4, bob: 1, carol: 5 });
    await alice.close();
    await room.hibernate();
    expect(room.stored().private).toEqual({ alice: { potions: 4 }, bob: { potions: 1 }, carol: { potions: 5 } });
    const carol = await room.connect({ player: "carol" });
    expect(carol.client.private.potions).toBe(5);
    expect(() => room.live.private("")).toThrow(/a player ID of 1 to 256 characters/);
  });

  it("returns undefined for a player ID with no private state, and creates none", async () => {
    const room = testRoom(everyone);
    await room.connect({ player: "alice" });
    expect(room.live.private("alcie")).toBeUndefined();
    expect(room.live.privatePlayers()).toEqual(["alice"]);
    await room.hibernate();
    expect(Object.keys(room.stored().private)).toEqual(["alice"]);
  });

  it("splits a tick that enters many voxel chunks into parts and applies them together", async () => {
    const room = testRoom(everyone);
    const alice = await room.connect({ player: "alice" });
    for (let i = 0; i < 6; i++) alice.send({ chunk: i + 1 });
    const sizes: number[] = [];
    alice.client.addEventListener("update", () => sizes.push(alice.view(Chunk).length));
    await room.host.tick();
    expect(sizes).toEqual([6]);
    const late = await room.connect({ player: "late" });
    expect(late.view(Chunk).map((c) => (c.blocks as Uint8Array)[0])).toEqual([1, 2, 3, 4, 5, 6]);
    expect(late.view(Chunk).every((c) => (c.blocks as Uint8Array).length === 32 * 32 * 32)).toBe(true);
  });

  it("shows a chunk's bytes to the inspector as their length, and their encoded size by kind", async () => {
    const room = testRoom(everyone);
    const alice = await room.connect({ player: "alice" });
    alice.send({ chunk: 1 });
    await room.host.tick();
    const inspected = room.host.runtime(room.id)!.inspect({ bytes: false });
    expect(inspected.entities.find((e) => e.kind === "chunk")!.values.blocks).toBe("<32768 bytes>");
    expect(inspected.kinds[0]).toMatchObject({ kind: "chunk", count: 1 });
    expect(inspected.kinds[0]!.bytes).toBeGreaterThan(32768);
  });

  it("sends a bytes patch as a range that clients apply", async () => {
    const room = testRoom(everyone);
    const alice = await room.connect({ player: "alice" });
    alice.send({ chunk: 1 });
    await room.host.tick();
    let sent = 0;
    const off = alice.client.entities.onChange(Chunk, () => sent++);
    alice.send({ patch: [1, 9] });
    await room.host.tick();
    off();
    const blocks = alice.view(Chunk)[0]!.blocks as Uint8Array;
    expect(sent).toBe(1);
    expect([blocks[99], blocks[100], blocks[101], blocks[102]]).toEqual([1, 9, 9, 1]);
  });

  it("resyncs a client that reconnects after a dropped connection", async () => {
    const room = testRoom(everyone);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    alice.drop();
    await room.host.tick();
    bob.send({ move: 7, round: 9 });
    await room.host.tick();
    await alice.reconnected();
    expect(alice.reconnects).toBe(1);
    expect(alice.client.state.round).toBe(9);
    expect(alice.view(Player).find((p) => p.owner === "bob")!.x).toBe(7);
    expect(alice.view(Player).filter((p) => p.owner === "alice")).toHaveLength(1);
  });

  it("keeps a guest's player ID across reconnects", async () => {
    const room = testRoom(everyone);
    const guest = await room.connect();
    const id = guest.client.player;
    expect(id).toMatch(/^guest:/);
    guest.drop();
    await guest.reconnected();
    expect(guest.client.player).toBe(id);
  });

  it("replies to messages and sends from handlers", async () => {
    const room = testRoom(everyone);
    const alice = await room.connect({ player: "alice" });
    alice.send({ move: 1 });
    await room.host.tick();
    alice.expectMessage({ ok: true });
  });
});

const World = entity("world", {});
const gridded = defineRoom({ tickRate: 20,
  schema: defineSchema({ state: World, entities: [Player] }),
  interest: grid({ cellSize: 10, radius: 1, dims: "xy", around: (c) => c.data.player }),
  onJoin(conn, { room }) {
    const at = conn.meta as { x: number; y: number };
    conn.data.player = room.entities.create(Player, { owner: conn.player, x: at.x, y: at.y });
  },
  onMessage(msg, { room, connection: conn }) {
    const p = conn.data.player as RoomEntity<typeof Player>;
    const m = msg as { x: number; y: number };
    p.x = m.x;
    p.y = m.y;
  },
});

describe("interest", () => {
  it("enters and leaves entities as they move between grid cells", async () => {
    const room = testRoom(gridded);
    const alice = await room.connect({ player: "alice", meta: { x: 5, y: 5 } });
    const bob = await room.connect({ player: "bob", meta: { x: 55, y: 5 } });
    await room.host.tick();
    const bobId = bob.view(Player)[0]!.id as number;
    const aliceId = alice.view(Player)[0]!.id as number;
    alice.expectNotSees(bobId);
    bob.expectNotSees(aliceId);

    bob.send({ x: 18, y: 5 });
    await room.host.tick(2);
    alice.expectSees(bobId);
    bob.expectSees(aliceId);
    expect(alice.view(Player).find((p) => p.id === bobId)!.x).toBe(18);

    bob.send({ x: 31, y: 5 });
    await room.host.tick(2);
    alice.expectNotSees(bobId);
    bob.expectNotSees(aliceId);
  });

  it("caps visible entities by priority and keeps them until they drop past the margin", async () => {
    const def = defineRoom({ tickRate: 20,
      schema: defineSchema({ entities: [Npc] }),
      interest: {
        keysOf: () => ["all"],
        subscriptionsOf: () => ["all"],
        limit: { max: 10, priority: (_c, e) => -(e as RoomEntity<typeof Npc>).x },
      },
      onCreate({ room }) {
        for (let i = 0; i < 20; i++) room.entities.create(Npc, { x: i });
      },
    });
    const room = testRoom(def);
    const alice = await room.connect({ player: "alice" });
    const xs = () => alice.view(Npc).map((n) => n.x as number).sort((a, b) => a - b);
    expect(xs()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

    const npcs = [...room.live.entities.all(Npc)];
    npcs[0]!.x = 9.5;
    await room.host.tick();
    expect(xs()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 9.5]);

    npcs[9]!.x = 10.5;
    await room.host.tick();
    expect(xs()).toContain(10.5);

    npcs[9]!.x = 11.5;
    await room.host.tick();
    expect(xs()).not.toContain(11.5);
    expect(xs()).toHaveLength(10);
  });
});

describe("interest with changes", () => {
  it("sends each change to the connections that see it, when a few or most entities change", async () => {
    const def = defineRoom({ tickRate: 20,
      schema: defineSchema({ entities: [Npc] }),
      interest: grid({ cellSize: 100, radius: 0, dims: "xy", position: (e) => [(e as RoomEntity<typeof Npc>).x, 0], around: () => [50, 0] }),
      onCreate({ room }) {
        for (let i = 0; i < 40; i++) room.entities.create(Npc, { x: i < 10 ? i : 100 + i });
      },
    });
    const room = testRoom(def);
    const alice = await room.connect({ player: "alice" });
    const xs = () => alice.view(Npc).map((n) => n.x as number).sort((a, b) => a - b);
    expect(xs()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const npcs = [...room.live.entities.all(Npc)];

    npcs[3]!.x = 30;
    npcs[30]!.x = 131;
    await room.host.tick();
    expect(xs()).toEqual([0, 1, 2, 4, 5, 6, 7, 8, 9, 30]);

    for (const n of npcs) n.x += n.x < 100 ? 50 : 1;
    room.live.entities.setOwner(npcs[0]!, "alice");
    await room.host.tick();
    expect(xs()).toEqual([50, 51, 52, 54, 55, 56, 57, 58, 59, 80]);
    expect([...alice.client.entities.mine(Npc)].map((n) => n.x)).toEqual([50]);
  });

  it("measures range on the grid's axes from a custom position", async () => {
    const ranged = defineRoom({ tickRate: 20,
      schema: defineSchema({ entities: [Npc] }),
      interest: grid({ cellSize: 10, range: 5, dims: "xz", position: (e) => [(e as RoomEntity<typeof Npc>).x, 99, 0], around: () => [0, -99, 3] }),
      onCreate({ room }) {
        for (const x of [-5, 4, 4.5, 7]) room.entities.create(Npc, { x });
      },
    });
    const room = testRoom(ranged);
    const alice = await room.connect({ player: "alice" });
    expect(alice.view(Npc).map((n) => n.x).sort()).toEqual([4]);
  });
});

describe("rooms in one host", () => {
  it("run separately", async () => {
    const host = createTestHost(everyone);
    const a = await host.room("a").connect({ player: "alice" });
    const b = await host.room("b").connect({ player: "bob" });
    expect(a.view(Player).map((p) => p.owner)).toEqual(["alice"]);
    expect(b.view(Player).map((p) => p.owner)).toEqual(["bob"]);
  });
});

describe("field writes", () => {
  const Note = entity("note", { text: "string", data: "json", a: "bytes", b: "bytes" });
  const notes = defineRoom({ tickRate: 20, schema: defineSchema({ entities: [Note] }) });

  it("record nothing when a json field is set to a deep-equal value", async () => {
    const room = testRoom(notes);
    await room.wake();
    const note = room.live.entities.create(Note, { data: { list: [1] } });
    await room.host.tick();
    const before = room.host.storage.load("test", "room").log.length;
    note.data = { list: [1] };
    await room.host.tick();
    expect(room.host.storage.load("test", "room").log.length).toBe(before);
    (note.data as { list: number[] }).list.push(2);
    note.data = note.data;
    await room.host.tick();
    expect(room.host.storage.load("test", "room").log.length).toBe(before + 1);
  });

  it("give typed json fields their declared type in the room and on the client, null included without an initial value", async () => {
    const Scores = entity("scores", { byPlayer: json<Record<string, number>>({}), last: json<string>() });
    expectTypeOf<ValuesOf<typeof Scores>>().toEqualTypeOf<{ byPlayer: Record<string, number>; last: string | null }>();
    const scored = defineRoom({ tickRate: 20,
      schema: defineSchema({ state: Scores }),
      onJoin(conn, { room }) {
        room.state.byPlayer = { ...room.state.byPlayer, [conn.player]: (room.state.byPlayer[conn.player] ?? 0) + 1 };
        room.state.last = conn.player;
      },
    });
    const room = testRoom(scored);
    const alice = await room.connect({ player: "alice" });
    const points: number | undefined = alice.client.state.byPlayer.alice;
    expect(points).toBe(1);
    expect(alice.client.state.last?.length).toBe(5);
  });

  it("start every new record with its own copy of a json field's initial value", async () => {
    const Hand = entity("hand", { cards: json<string[]>(["ace"]), score: "u16" });
    const Pile = entity("pile", { cards: json<string[]>(["ace"]) });
    const Table = entity("table", { piles: json<number[]>([]), round: "u16" });
    const def = defineRoom({ tickRate: 20,
      schema: defineSchema({ state: Table, private: Hand, entities: [Pile] }),
      onJoin(conn, { room }) {
        room.entities.create(Pile);
        room.private(conn.player, { create: true }).score = 1;
      },
    });
    const room = testRoom(def);
    const alice = await room.connect({ player: "alice" });
    const piles = [...room.live.entities.all(Pile)];
    expect(piles[0]!.cards).toEqual(["ace"]);
    piles[0]!.cards.push("king");
    room.live.entities.create(Pile);
    await room.host.tick();
    expect([...room.live.entities.all(Pile)][1]!.cards).toEqual(["ace"]);
    expect(room.live.state.piles).toEqual([]);
    expect(alice.client.state.piles).toEqual([]);
    expect(alice.client.private.cards).toEqual(["ace"]);
    expect([...alice.client.entities.all(Pile)].map((p) => p.cards)).toEqual([["ace"], ["ace"]]);
  });

  it("keep a private json field's initial value in room state when only another field was written", async () => {
    const Hand = entity("hand", { cards: json<string[]>(["ace"]), score: "u16" });
    const def = defineRoom({ tickRate: 20,
      schema: defineSchema({ private: Hand }),
      onJoin(conn, { room }) {
        room.private(conn, { create: true }).score = 3;
      },
    });
    const room = testRoom(def);
    await room.connect({ player: "alice" });
    await room.host.tick();
    expect(room.stored().private.alice).toEqual({ cards: ["ace"], score: 3 });
    await room.host.crash();
    await room.host.tick();
    expect(room.live.private("alice")).toMatchObject({ cards: ["ace"], score: 3 });
  });

  it("send a restricted json field's initial value to everyone but the owner", async () => {
    const Card = entity("card", { owner: "string", face: json<string>("hidden") }, { restricted: ["face"] });
    const def = defineRoom({ tickRate: 20,
      schema: defineSchema({ entities: [Card] }),
      onJoin(conn, { room }) {
        const card = room.entities.create(Card, { owner: conn.player });
        room.entities.setOwner(card, conn.player);
        card.face = "queen";
      },
    });
    const room = testRoom(def);
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    await room.host.tick();
    const faces = (c: typeof alice) => Object.fromEntries([...c.client.entities.all(Card)].map((e) => [e.owner, e.face]));
    expect(faces(alice)).toEqual({ alice: "queen", bob: "hidden" });
    expect(faces(bob)).toEqual({ alice: "hidden", bob: "queen" });
  });

  it("refuse a write that makes an entity too big to enter a view, naming the entity and field", async () => {
    const room = testRoom(notes);
    await room.wake();
    const note = room.live.entities.create(Note, { a: new Uint8Array(40_000) });
    expect(() => (note.b = new Uint8Array(40_000))).toThrow(
      /note 2: writing b makes the entity \d+ bytes encoded; an entity must fit in \d+ bytes so it can enter a view in one state update part/,
    );
    expect((note.b as Uint8Array).length).toBe(0);
  });

  it("can't be named id, kind or patch, at compile time or when the module loads", () => {
    // @ts-expect-error "kind" is a reserved field name
    expect(() => entity("loot", { x: "u8", kind: "string" })).toThrow(/loot.kind: "id", "kind" and "patch" are reserved field names/);
    // @ts-expect-error "id" is a reserved field name
    expect(() => entity("loot", { id: "u8" })).toThrow(/reserved field names/);
    // @ts-expect-error "patch" is a reserved field name
    expect(() => entity("loot", { patch: "bytes" })).toThrow(/reserved field names/);
    const Loot = entity("loot", { what: "string", x: "u8" }, { writable: ["x"] });
    expectTypeOf<ValuesOf<typeof Loot>>().toEqualTypeOf<{ what: string; x: number }>();
  });
});

describe("a room helper's type", () => {
  it("takes the room's kinds, whatever the room's data, and its private kind when the schema has one", async () => {
    const Round = entity("round", { phase: "string" });
    const Seat = entity("seat", { seat: "u8" });
    function start(room: Room<typeof Round, typeof Seat>, player: string) {
      room.state.phase = "playing";
      room.private(player, { create: true }).seat = 1;
    }
    const seated = defineRoom({ tickRate: 20,
      schema: defineSchema({ state: Round, private: Seat }),
      data: () => ({ starts: 0 }),
      onJoin(conn, { room }) {
        start(room, conn.player);
        room.data.starts++;
      },
    });
    type SeatedRoom = Parameters<NonNullable<typeof seated.onJoin>>[1]["room"];
    expectTypeOf<SeatedRoom>().toExtend<Room<typeof Round, typeof Seat>>();
    expectTypeOf<SeatedRoom>().not.toExtend<Room<typeof Round>>();
    const unseated = defineRoom({ tickRate: 20, schema: defineSchema({ state: Round }) });
    expectTypeOf<Parameters<NonNullable<typeof unseated.onJoin>>[1]["room"]>().toExtend<Room<typeof Round>>();

    const room = testRoom(seated);
    const alice = await room.connect({ player: "alice" });
    expect(alice.client.private.seat).toBe(1);
  });

  it("is RoomOf the schema, which a hook's room fits whatever its data", async () => {
    const Round = entity("round", { phase: "string" });
    const Seat = entity("seat", { seat: "u8" });
    const schema = defineSchema({ state: Round, private: Seat });
    function start(room: RoomOf<typeof schema>, player: string) {
      room.state.phase = "playing";
      room.private(player, { create: true }).seat = 1;
      // @ts-expect-error the state kind has no field score
      room.state.score = 1;
    }
    const def = defineRoom({ tickRate: 20,
      schema,
      data: () => ({ starts: 0 }),
      onJoin(conn, { room }) {
        start(room, conn.player);
        room.data.starts++;
      },
    });
    expectTypeOf<RoomOf<typeof schema>>().toEqualTypeOf<Room<typeof Round, typeof Seat>>();
    expectTypeOf<RoomOf<typeof schema, { starts: number }>["data"]>().toEqualTypeOf<{ starts: number }>();
    const alice = await testRoom(def).connect({ player: "alice" });
    expect(alice.client.private.seat).toBe(1);
  });
});

describe("grid", () => {
  it("keys entities by a custom position with the documented cell key format", () => {
    const g = grid({
      cellSize: 32,
      radius: 0,
      dims: "xyz",
      position: (e) => [(e as unknown as { cx: number }).cx * 32, 0, 0],
      around: () => [64, 0, 0],
    });
    expect([...g.keysOf({ cx: 2 } as never, undefined as never)]).toEqual([cellKey(2, 0, 0)]);
    expect(cellKey(2, 0, 0)).toBe("2,0,0");
    expect([...g.subscriptionsOf({} as never, undefined as never)]).toEqual([EVERYWHERE, "2,0,0"]);
  });

  it("subscribes to a square of cells with radius, and to the cells a range overlaps", () => {
    const square = grid({ cellSize: 10, radius: 1, dims: "xy", around: () => [5, 5] });
    expect([...square.subscriptionsOf({} as never, undefined as never)]).toHaveLength(10);
    expect(square.sees).toBeUndefined();
    const near = grid({ cellSize: 10, range: 4, dims: "xy", around: () => [5, 5] });
    expect([...near.subscriptionsOf({} as never, undefined as never)]).toEqual([EVERYWHERE, "0,0"]);
    const far = grid({ cellSize: 10, range: 25, dims: "xy", around: () => [5, 5] });
    const cells = [...far.subscriptionsOf({} as never, undefined as never)];
    expect(cells).toContain("-2,0");
    expect(cells).not.toContain("-3,-3");
    expect(() => grid({ cellSize: 10, dims: "xy", around: () => undefined } as never)).toThrow(/either radius, in cells, or range/);
  });

  it("shows only entities within range, measured exactly", async () => {
    const ranged = defineRoom({ tickRate: 20,
      schema: defineSchema({ entities: [Player] }),
      interest: grid({ cellSize: 10, range: 25, dims: "xy", around: (c) => c.data.player }),
      onJoin(conn, { room }) {
        const at = conn.meta as { x: number; y: number };
        conn.data.player = room.entities.create(Player, { owner: conn.player, x: at.x, y: at.y });
      },
    });
    const room = testRoom(ranged);
    const alice = await room.connect({ player: "alice", meta: { x: 50, y: 50 } });
    await room.connect({ player: "bob", meta: { x: 74, y: 50 } });
    const bob = [...room.live.entities.all(Player)].find((p) => p.owner === "bob")!;
    await room.host.tick();
    alice.expectSees(bob.id);

    bob.x = 68;
    bob.y = 68;
    await room.host.tick();
    alice.expectNotSees(bob.id);

    bob.x = 67;
    bob.y = 67;
    await room.host.tick();
    alice.expectSees(bob.id);
  });

  it("prefixes every key it gives and places only its own kinds", () => {
    const g = grid({ cellSize: 10, radius: 0, dims: "xy", prefix: "p:", kinds: [Player], around: () => [5, 5] });
    expect([...g.keysOf({ kind: Player, x: 15, y: 5 } as never, undefined as never)]).toEqual(["p:1,0"]);
    expect([...g.keysOf({ kind: Player } as never, undefined as never)]).toEqual([`p:${EVERYWHERE}`]);
    expect([...g.keysOf({ kind: Npc, x: 15, y: 5 } as never, undefined as never)]).toEqual([]);
    expect([...g.subscriptionsOf({} as never, undefined as never)]).toEqual([`p:${EVERYWHERE}`, "p:0,0"]);
  });

  it("keys cells far from the origin as cellKey does", () => {
    const flat = grid({ cellSize: 1, radius: 0, dims: "xy", around: () => undefined });
    for (const [x, y] of [[2 ** 20 - 1, -(2 ** 20)], [2 ** 20, 0], [-(2 ** 20) - 1, 5], [-0.5, 1e12]]) {
      expect([...flat.keysOf({ x, y } as never, undefined as never)]).toEqual([cellKey(Math.floor(x!), Math.floor(y!))]);
    }
    const deep = grid({ cellSize: 1, radius: 0, dims: "xyz", around: () => undefined });
    for (const [x, y, z] of [[2 ** 16 - 1, -(2 ** 16), 3], [2 ** 16, 0, 0], [0, 0, -(2 ** 16) - 1], [1, 2, 3]]) {
      expect([...deep.keysOf({ x, y, z } as never, undefined as never)]).toEqual([cellKey(x!, y!, z!)]);
    }
  });

  it("gives a radius grid's connection the same subscriptions while it stays in its cell", () => {
    let at: [number, number] = [5, 5];
    const g = grid({ cellSize: 10, radius: 1, dims: "xy", around: () => at });
    const conn = {} as never;
    const first = g.subscriptionsOf(conn, undefined as never);
    at = [9, 1];
    expect(g.subscriptionsOf(conn, undefined as never)).toBe(first);
    at = [11, 1];
    const crossed = g.subscriptionsOf(conn, undefined as never);
    expect(crossed).not.toBe(first);
    expect([...crossed]).toContain("2,1");
    expect([...crossed]).not.toContain("-1,0");
  });

  it("measures a range grid's sees from where the viewer is at each tick", () => {
    let at: [number, number] = [0, 0];
    const g = grid({ cellSize: 10, range: 5, dims: "xy", around: () => at });
    const conn = {} as never;
    const ctx = (tick: number) => ({ room: { tick } }) as never;
    const npc = { x: 4, y: 0 } as never;
    g.subscriptionsOf(conn, ctx(1));
    expect(g.sees!(conn, npc, ctx(1))).toBe(true);
    at = [-2, 0];
    expect(g.sees!(conn, npc, ctx(2))).toBe(false);
    at = [0, 0];
    g.subscriptionsOf(conn, ctx(2));
    expect(g.sees!(conn, npc, ctx(2))).toBe(true);
  });
});

describe("combined interest", () => {
  const Tile = entity("tile", { tx: "i32", ty: "i32" });
  type T = RoomEntity<typeof Tile>;
  type P = RoomEntity<typeof Player>;

  function mapRoom(extra: { keysOf(e: RoomEntity): string[]; subscriptionsOf(): string[] } = { keysOf: () => [], subscriptionsOf: () => [] }) {
    const tiles = grid({
      cellSize: 10,
      radius: 1,
      dims: "xy",
      prefix: "t:",
      kinds: [Tile],
      position: (e) => [(e as T).tx * 10, (e as T).ty * 10],
      // An entity from around would be placed by this position too, which reads tile fields; give a point instead.
      around: (c) => (c.data.player ? [c.data.player.x, c.data.player.y] : undefined),
    });
    const people = grid({ cellSize: 10, range: 12, dims: "xy", prefix: "p:", kinds: [Player], around: (c) => c.data.player });
    return defineRoom({ tickRate: 20,
      schema: defineSchema({ entities: [Player, Tile] }),
      interest: combine(tiles, people, extra),
      onCreate({ room }) {
        for (const [tx, ty] of [[-1, 1], [2, 0]] as const) room.entities.create(Tile, { tx, ty }, { id: 100 + tx * 10 + ty });
      },
      onJoin(conn, { room }) {
        const at = conn.meta as { x: number; y: number };
        conn.data.player = room.entities.create(Player, { owner: conn.player, x: at.x, y: at.y });
      },
    });
  }

  it("keeps each grid's own cells and range", async () => {
    const room = testRoom(mapRoom());
    const alice = await room.connect({ player: "alice", meta: { x: 5, y: 5 } });
    await room.connect({ player: "bob", meta: { x: 16, y: 5 } });
    const bob = [...room.live.entities.all(Player)].find((p) => p.owner === "bob")!;
    await room.host.tick();
    // The tile at cell -1,1 is 15.8 units away, past the players' range, but within the tiles' radius.
    alice.expectSees(100 - 10 + 1);
    alice.expectNotSees(100 + 20);
    alice.expectSees(bob.id);
    bob.x = 17.5;
    await room.host.tick();
    alice.expectNotSees(bob.id);
  });

  it("shows an entity that shares a key in any part, past another part's range", async () => {
    const friends = { keysOf: (e: RoomEntity) => (e.kind === Player && (e as P).owner.startsWith("f") ? ["friends"] : []), subscriptionsOf: () => ["friends"] };
    const room = testRoom(mapRoom(friends));
    const alice = await room.connect({ player: "alice", meta: { x: 5, y: 5 } });
    await room.connect({ player: "fay", meta: { x: 500, y: 5 } });
    await room.connect({ player: "bob", meta: { x: 500, y: 5 } });
    await room.host.tick();
    expect(alice.view(Player).map((p) => p.owner)).toEqual(["alice", "fay"]);
  });
});

describe("explicit entity IDs", () => {
  const Cell = entity("cell", { cx: "u8", solid: "bool" });
  const Walker = entity("walker", { owner: "string", x: "f32" });
  const cellId = (cx: number) => 2 + cx;
  const walk = defineStepper<number>({
    step(world, inputs) {
      for (const w of world.all(Walker)) {
        const next = w.x + (inputs.get(w.owner) ?? 0);
        const cell = world.get(cellId(Math.floor(next))) as RoomEntity<typeof Cell> | undefined;
        if (cell && !cell.solid) w.x = next;
      }
    },
  });
  const corridor = defineRoom({ tickRate: 20,
    schema: defineSchema({ entities: [Cell, Walker] }),
    stepper: walk,
    onCreate({ room }) {
      for (let cx = 0; cx < 10; cx++) room.entities.create(Cell, { cx, solid: cx === 7 }, { id: cellId(cx) });
    },
    onJoin(conn, { room }) {
      const existing = [...room.entities.all(Walker)].find((w) => w.owner === conn.player);
      conn.data.walker = existing ?? room.entities.create(Walker, { owner: conn.player, x: 0.5 });
    },
  });

  it("places entities at the IDs the room derives, for steppers to look up", async () => {
    const room = testRoom(corridor);
    const alice = await room.connect({ player: "alice" });
    expect(room.live.entities.get(cellId(7))).toMatchObject({ cx: 7, solid: true });
    expect(alice.client.entities.get(cellId(3))).toMatchObject({ cx: 3, solid: false });
    const walker = alice.view(Walker)[0]!;
    expect(walker.id).toBe(cellId(9) + 1);

    walk.step(room.live.entities, new Map([["alice", 6]]), 0.05, 1);
    walk.step(room.live.entities, new Map([["alice", 1]]), 0.05, 2);
    expect(room.live.entities.get(walker.id as number)).toMatchObject({ x: 6.5 });

    await room.hibernate();
    await room.host.advance(60_000);
    const back = await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    expect(back.client.entities.get(cellId(7))).toMatchObject({ cx: 7 });
    expect(back.view(Walker).map((w) => w.id)).toEqual([cellId(9) + 1, cellId(9) + 2]);
  });

  it("refuses an ID under 2, a fraction or one a live entity has, and takes a deleted entity's", async () => {
    const room = testRoom(corridor);
    const alice = await room.connect({ player: "alice" });
    const entities = room.live.entities;
    expect(() => entities.create(Cell, {}, { id: 1 })).toThrow(/new cell: id is 1; it must be an integer from 2/);
    expect(() => entities.create(Cell, {}, { id: 20.5 })).toThrow(RangeError);
    expect(() => entities.create(Cell, {}, { id: 2 ** 32 })).toThrow(RangeError);
    expect(() => entities.create(Walker, {}, { id: cellId(4) })).toThrow(`new walker: id ${cellId(4)} is taken by a live cell`);

    entities.delete(entities.get(cellId(4))!);
    entities.create(Cell, { cx: 4, solid: true }, { id: cellId(4) });
    await room.host.tick();
    expect(alice.view(Cell).filter((c) => c.cx === 4)).toEqual([{ id: cellId(4), kind: "cell", cx: 4, solid: true }]);
    expect(room.stored().entities.filter((e) => e.id === cellId(4))).toEqual([{ id: cellId(4), kind: "cell", values: { cx: 4, solid: true } }]);
  });
});

describe("hidden entities", () => {
  const Table = entity("table", { top: "string" });
  const Seat = entity("seat", { owner: "string", hand: "json" });
  const Deck = entity("deck", { owner: "string", order: "json" }, { hidden: true });
  const schema = defineSchema({ state: Table, entities: [Seat, Deck] });
  const address = { project: "p", id: "cards", generation: 1 };

  // Deck values carry "secret", which no other value does, and its owner field names a player
  // that voice's default rule would make a speaker if it saw the entity.
  const dealing = (extra: Partial<Parameters<typeof defineRoom>[0]>) =>
    defineRoom({ tickRate: 20,
      schema,
      voice: {},
      onCreate({ room }) {
        room.state.top = "visible-top";
        room.entities.create(Deck, { owner: "secret-player", order: ["secret-a", "secret-b"] });
        room.entities.create(Deck, { order: ["secret-gone"] });
      },
      onJoin(conn, { room }) {
        room.entities.create(Seat, { owner: conn.player, hand: ["visible-hand"] });
      },
      onTick({ room }) {
        if (room.tick !== 3) return;
        const [kept, gone] = [...room.entities.all(Deck)];
        kept!.order = ["secret-c"];
        room.entities.delete(gone!);
        room.entities.create(Deck, { order: ["secret-new"] });
      },
      ...extra,
    });

  // Runs a room host with two clients, hibernates it and wakes it with a third; returns what clients were sent.
  async function play(def: ReturnType<typeof dealing>) {
    const clock = new TestClock();
    const frames: HostFrame[] = [];
    const open = (h: RoomHost, room: typeof address, connection: number, player: string) =>
      h.handle({ type: "open", room, connection, player, meta: "", schemaHash: schema.hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    let host = new RoomHost({ default: def }, (f) => frames.push(f), clock);
    host.handle({ type: "start-room", room: address, base: new Uint8Array(), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(10);
    open(host, address, 1, "alice");
    open(host, address, 2, "bob");
    await clock.advance(500);
    const hiddenIds = new Set([...host.room("p", "cards")!.entities.all(Deck)].map((d) => d.id));
    host.handle({ type: "hibernate-room", room: address });
    await clock.advance(10);
    const hibernated = frames.find((f) => f.type === "room-hibernated");
    if (hibernated?.type !== "room-hibernated") throw new Error("the room didn't hibernate");
    host.close();
    const woken = { ...address, generation: 2 };
    host = new RoomHost({ default: def }, (f) => frames.push(f), clock);
    host.handle({ type: "start-room", room: woken, base: hibernated.base, log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(10);
    open(host, woken, 3, "carol");
    await clock.advance(200);
    const live = host.room("p", "cards")!;
    const restored = [...live.entities.all(Deck)].map((d) => d.order);
    const inspected = live.inspect().entities.filter((e) => e.hidden).map((e) => e.kind);
    for (const d of live.entities.all(Deck)) hiddenIds.add(d.id);
    host.close();
    const payloads = frames.flatMap((f) => (f.type === "send" || f.type === "broadcast" ? [f.payload] : []));
    return { payloads, hiddenIds, restored, inspected };
  }

  const variants = {
    "without interest": dealing({}),
    // The mistake a custom interest makes most easily: every entity shares a key with everyone.
    "with an interest that matches every entity": dealing({ interest: { keysOf: () => [EVERYWHERE], subscriptionsOf: () => [EVERYWHERE] } }),
  };

  for (const [name, def] of Object.entries(variants)) {
    it(`never sends them to a connection ${name}, and keeps them in room state`, async () => {
      const { payloads, hiddenIds, restored, inspected } = await play(def);
      const text = payloads.map((p) => new TextDecoder().decode(p)).join("\n");
      expect(text).toContain("visible-top");
      expect(text).toContain("visible-hand");
      expect(text).not.toContain("secret");

      const deckIndex = schema.indexOf(Deck);
      const ops = payloads.flatMap((p) => {
        const m = decodeServer(p);
        if (m.type !== "state") return [];
        // Reads changes to hidden IDs as if the client held them, so none can be skipped unseen.
        return decodePart(m.part, schema, (id) => (hiddenIds.has(id) ? deckIndex : schema.indexOf(Seat))).ops;
      });
      expect(ops.some((op) => op.op === "enter" && op.kind === schema.indexOf(Seat))).toBe(true);
      expect(ops.filter((op) => ("id" in op && hiddenIds.has(op.id)) || (op.op === "enter" && op.kind === deckIndex))).toEqual([]);

      expect(restored).toEqual([["secret-c"], ["secret-new"]]);
      expect(inspected).toEqual(["deck", "deck"]);
    });
  }

  it("aren't in a client's view or count, and come back after a wake", async () => {
    const room = testRoom(dealing({ voice: undefined }));
    const alice = await room.connect({ player: "alice" });
    await room.host.tick(5);
    expect(alice.view(Deck)).toEqual([]);
    expect(alice.view(Seat)).toHaveLength(1);
    // The shared state, the private state, alice's presence and her seat.
    expect(alice.client.entities.count).toBe(4);
    await room.hibernate();
    expect(room.stored().entities.filter((e) => e.kind === "deck").map((e) => e.values.order)).toEqual([["secret-c"], ["secret-new"]]);
    await room.wake();
    expect([...room.live.entities.all(Deck)].map((d) => d.order)).toEqual([["secret-c"], ["secret-new"]]);
  });

  it("are refused writable fields, ownership and the shared or private state's place", async () => {
    expect(() => entity("pile", { n: "u8" }, { hidden: true, writable: ["n"] })).toThrow(/pile is hidden, so it can't have writable or restricted fields/);
    expect(() => entity("pile", { n: "u8" }, { hidden: true, restricted: ["n"] })).toThrow(/pile is hidden/);
    expect(() => defineSchema({ state: Deck })).toThrow(/deck is the room's shared or private state, which is sent to connections; it can't be hidden/);
    expect(() => defineSchema({ private: Deck })).toThrow(/can't be hidden/);
    const room = testRoom(dealing({ voice: undefined }));
    await room.wake();
    const deck = [...room.live.entities.all(Deck)][0]!;
    expect(() => room.live.entities.setOwner(deck, "alice")).toThrow(/deck is hidden, so no player sees its entities, and only the room can own them/);
  });

  it("change the schema hash, so a client built before a kind was hidden can't connect", () => {
    const Pile = entity("deck", { owner: "string", order: "json" });
    expect(defineSchema({ state: Table, entities: [Seat, Pile] }).hash).not.toBe(schema.hash);
  });
});
