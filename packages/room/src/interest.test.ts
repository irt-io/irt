import { type TestClient, testRoom } from "@irtio/testing";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { combine, type Connection, defineRoom, defineSchema, entity, grid, type Interest, type InterestKey, MAX_KEYS, MAX_VISIBLE, PRESENCE_GRACE, type RoomEntity } from "./index.js";
import type { RoomRuntime } from "./room.js";

const Npc = entity("npc", { x: "f32", y: "f32" });
const Avatar = entity("avatar", { x: "f32", y: "f32" });
// No position, so every grid keys it EVERYWHERE.
const Flag = entity("flag", { n: "u8" });
const kinds = [Npc, Avatar, Flag];

type Placed = RoomEntity<typeof Npc>;

/** Where a connection's viewpoint is: its avatar, or a point for a watcher. */
const around = (c: Connection) => (c.data.avatar as Placed | undefined) ?? (c.data.at as [number, number] | undefined);

function placed(e: RoomEntity): [number, number] | undefined {
  const p = e as unknown as { x?: number; y?: number };
  return p.x === undefined ? undefined : [p.x, p.y!];
}

function distance(c: Connection, e: RoomEntity): number {
  const at = around(c);
  const from = at === undefined ? undefined : Array.isArray(at) ? at : placed(at);
  const to = placed(e);
  if (!from || !to) return 0;
  return Math.hypot(from[0] - to[0], from[1] - to[1]);
}

const interests: Record<string, () => { interest?: Interest; seesPresence?: (viewer: Connection, entry: { player: string }) => boolean }> = {
  "no interest": () => ({}),
  "a radius grid": () => ({ interest: grid({ cellSize: 10, radius: 1, dims: "xy", around }) }),
  "a range grid": () => ({ interest: grid({ cellSize: 10, range: 14, dims: "xy", around }) }),
  "grids combined with prefixes": () => ({
    interest: combine(
      grid({ cellSize: 10, radius: 1, dims: "xy", prefix: "n:", kinds: [Npc], around }),
      grid({ cellSize: 8, range: 20, dims: "xy", prefix: "a:", kinds: [Avatar, Flag], around }),
    ),
  }),
  // Flags get EVERYWHERE from both grids, which the room counts once.
  "grids combined without prefixes": () => ({ interest: combine(grid({ cellSize: 10, radius: 0, dims: "xy", around }), grid({ cellSize: 6, range: 12, dims: "xy", around })) }),
  "custom keys with sees and seesPresence": () => ({
    interest: {
      keysOf: (e) => (e.kind === Flag ? ["flags", "flags"] : [`team${e.id % 3}`, `band${Math.floor((placed(e)?.[0] ?? 0) / 25)}`]),
      subscriptionsOf: (c) => c.data.keys as InterestKey[],
      sees: (_c, e) => Math.floor(placed(e)?.[1] ?? 0) % 3 !== 0,
    },
    seesPresence: (viewer, entry) => viewer.player < entry.player,
  }),
  // Flags are left out of the map, so only their owners see them.
  "custom keys by kind": () => ({
    interest: {
      keysOf: {
        npc: (e) => [`team${e.id % 3}`],
        avatar: (e) => [`band${Math.floor(e.x / 25)}`],
      },
      subscriptionsOf: (c) => c.data.keys as InterestKey[],
    },
  }),
  "a range grid with a limit": () => ({
    interest: {
      ...grid({ cellSize: 10, range: 30, dims: "xy", around }),
      limit: { max: 4, priority: (c, e) => -distance(c, e) + e.id * 1e-6 },
    },
  }),
};

/** Mulberry32, so a failing workload can be run again from its seed. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Each connection's view worked out from scratch with the same interest, without the room's index. */
function referenceView(rt: RoomRuntime, interest: Interest | undefined, conn: Connection, before: ReadonlySet<number>): Set<number> {
  if (!interest) return new Set(kinds.flatMap((k) => [...rt.entities.all(k)].map((e) => e.id)));
  const subs = new Set([...interest.subscriptionsOf(conn, rt.context)].slice(0, MAX_KEYS));
  const all = kinds.flatMap((k) => [...rt.entities.all(k)]);
  const keysOf = (e: RoomEntity) => {
    if (typeof interest.keysOf === "function") return interest.keysOf(e, rt.context);
    const byKind = interest.keysOf as Record<string, ((e: RoomEntity, context: unknown) => Iterable<InterestKey>) | undefined>;
    return Object.hasOwn(byKind, e.kind.name) ? (byKind[e.kind.name]?.(e, rt.context) ?? []) : [];
  };
  let shown = all.filter((e) => [...keysOf(e)].some((k) => subs.has(k)));
  if (interest.sees) shown = shown.filter((e) => interest.sees!(conn, e, rt.context));
  const limit = interest.limit;
  if (limit && shown.length > limit.max) {
    const ranked = shown.map((e) => ({ e, p: limit.priority(conn, e, rt.context) })).sort((a, b) => b.p - a.p);
    const keepUntil = Math.ceil(limit.max * 1.1);
    shown = ranked.filter(({ e }, rank) => rank < limit.max || (rank < keepUntil && before.has(e.id))).map(({ e }) => e);
  }
  const ids = new Set(shown.map((e) => e.id));
  for (const e of all) if (rt.entities.ownerOf(e) === conn.player) ids.add(e.id);
  return ids;
}

function makeRoom(name: string) {
  const { interest, seesPresence } = interests[name]!();
  // Every entity gets an explicit ID, since the room's own continue from the highest one given.
  let avatars = 0;
  const def = defineRoom({
    tickRate: 20,
    schema: defineSchema({ entities: kinds }),
    ...(interest && { interest }),
    ...(seesPresence && { seesPresence }),
    onJoin(conn, { room }) {
      const meta = conn.meta as { x: number; y: number; avatar: boolean; keys: string[] };
      conn.data.keys = meta.keys;
      if (meta.avatar) conn.data.avatar = room.entities.create(Avatar, { x: meta.x, y: meta.y }, { owner: conn.player, id: 1000 + avatars++ });
      else conn.data.at = [meta.x, meta.y];
    },
    onLeave(conn, { room }) {
      // Done here rather than by onOwnerLeave at the next housekeeping, so the room doesn't change
      // between a tick's flush and the test's check of it.
      for (const e of [...room.entities.ownedBy(conn.player, Npc)]) room.entities.setOwner(e, undefined);
      if (conn.data.avatar) room.entities.delete(conn.data.avatar);
    },
  });
  return { def, interest, seesPresence };
}

describe("interest through a random workload", () => {
  for (const name of Object.keys(interests)) {
    it(`gives every client what a view worked out from scratch gives, with ${name}`, async () => {
      const { def, interest, seesPresence } = makeRoom(name);
      const rand = random(name.length * 7919 + 17);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
      const coord = () => Math.round(rand() * 200) / 2;
      const room = testRoom(def);
      const clients = new Map<string, TestClient<any, any, any>>();
      let players = 0;
      let nextId = 100_000;
      const rt = () => room.live as unknown as RoomRuntime;
      const keys = () => ["team0", "team1", "team2", "band0", "band1", "band2", "band3", "flags"].filter(() => rand() < 0.4);

      const join = async () => {
        const player = `p${++players}`;
        clients.set(player, await room.connect({ player, meta: { x: coord(), y: coord(), avatar: rand() < 0.7, keys: keys() } }));
      };
      const connOf = (player: string) => [...rt().connections.values()].find((c) => c.player === player)!;

      const check = (when: string, joined?: string) => {
        const live = rt();
        for (const [player, c] of clients) {
          const conn = connOf(player);
          const held = new Set(kinds.flatMap((k) => [...c.client.entities.all(k)].map((e) => e.id as number)));
          const expected = referenceView(live, interest, conn, held);
          expect([...held].sort(), `${player}'s entities ${when}`).toEqual([...expected].sort());
          for (const id of held) {
            const e = c.client.entities.get(id) as unknown as Record<string, unknown>;
            const r = live.entities.get(id) as unknown as Record<string, unknown>;
            for (const f of ["x", "y", "n"]) expect(e[f], `${player}'s entity ${id} ${f} ${when}`).toBe(r[f]);
            expect(c.client.entities.ownerOf(e as never) ?? null, `${player}'s entity ${id} owner ${when}`).toBe(live.entities.ownerOf(r as never) ?? null);
          }
          for (const e of kinds.flatMap((k) => [...live.entities.all(k)])) expect(live.sees(conn, e), `whether ${player} sees ${e.id} ${when}`).toBe(held.has(e.id));
          // A join-only flush leaves the others' views, presence included, for the next tick.
          if (seesPresence && (joined === undefined || joined === player)) {
            const presence = [...c.client.presence].map((p) => p.player).sort();
            const want = [...live.presence.players()].filter((p) => p === player || seesPresence(conn, { player: p })).sort();
            expect(presence, `${player}'s presence ${when}`).toEqual(want);
          }
        }
      };

      for (let i = 0; i < 4; i++) await join();
      for (let i = 0; i < 60; i++) rt().entities.create(Npc, { x: coord(), y: coord() }, { id: nextId++ });
      for (let i = 0; i < 3; i++) rt().entities.create(Flag, { n: i }, { id: nextId++ });
      await room.host.tick();

      for (let tick = 0; tick < 300; tick++) {
        const live = rt();
        const npcs = [...live.entities.all(Npc)];
        const alive = (e: RoomEntity) => live.entities.get(e.id) === e;
        for (const n of npcs) {
          const r = rand();
          // Mostly within a cell, sometimes across one, sometimes far.
          if (r < 0.4) {
            n.x = Math.max(0, n.x + (rand() < 0.5 ? -1 : 1));
            n.y = Math.max(0, n.y + (rand() < 0.5 ? -1 : 1));
          } else if (r < 0.5) {
            n.x = coord();
            n.y = coord();
          }
        }
        for (const conn of live.connections.values()) {
          const avatar = conn.data.avatar as Placed | undefined;
          if (avatar && rand() < 0.6) {
            avatar.x = Math.max(0, avatar.x + (rand() - 0.5) * 12);
            avatar.y = Math.max(0, avatar.y + (rand() - 0.5) * 12);
          } else if (!avatar && rand() < 0.2) conn.data.at = [coord(), coord()];
          if (rand() < 0.05) conn.data.keys = keys();
        }
        // An entity that leaves a cell and comes back before the flush.
        if (npcs.length > 0 && rand() < 0.3) {
          const n = pick(npcs);
          const x = n.x;
          n.x = x + 50;
          n.x = x;
        }
        if (npcs.length > 0 && rand() < 0.3) {
          const n = pick(npcs);
          if (alive(n)) live.entities.delete(n);
        }
        if (rand() < 0.3) live.entities.create(Npc, { x: coord(), y: coord() }, { id: nextId++ });
        // An explicit ID deleted and created again in one tick, somewhere else.
        if (npcs.length > 0 && rand() < 0.1) {
          const n = pick(npcs);
          if (alive(n)) {
            const id = n.id;
            live.entities.delete(n);
            live.entities.create(Npc, { x: coord(), y: coord() }, { id });
          }
        }
        const connected = [...clients.keys()];
        if (npcs.length > 0 && rand() < 0.2) {
          const n = pick(npcs);
          if (alive(n)) live.entities.setOwner(n, rand() < 0.3 ? undefined : pick(connected));
        }
        // An owned entity deleted, wherever it is.
        if (rand() < 0.05) {
          const owned = npcs.filter((n) => alive(n) && live.entities.ownerOf(n) !== undefined);
          if (owned.length > 0) live.entities.delete(pick(owned));
        }
        if (rand() < 0.05) {
          const flags = [...live.entities.all(Flag)];
          if (flags.length > 0) live.entities.delete(pick(flags));
          live.entities.create(Flag, { n: tick % 200 }, { id: nextId++ });
        }
        // Messages seeing a few entities, some deleted or created since the last update, reach
        // exactly the connections `sees` names.
        const probes = [...npcs, ...live.entities.all(Npc), ...live.entities.all(Flag)];
        const sent: { tag: string; to: Set<string> }[] = [];
        for (let i = 0; i < 3 && probes.length > 0; i++) {
          const e = pick(probes);
          const except = rand() < 0.3 ? connOf(pick([...clients.keys()])) : undefined;
          const to = new Set([...clients.keys()].filter((p) => connOf(p) !== except && live.sees(connOf(p), e)));
          const tag = `seeing ${e.id} at ${tick}.${i}`;
          live.broadcast(tag, { seeing: e, ...(except && { except }) });
          sent.push({ tag, to });
        }
        await room.host.tick();
        check(`after tick ${tick}`);
        for (const { tag, to } of sent) {
          for (const [player, c] of clients) expect(c.messages.some((m) => m.message === tag), `whether ${player} got "${tag}"`).toBe(to.has(player));
        }

        const r = rand();
        if (r < 0.05) {
          // Right after a tick, with nothing else changed: a join-only flush when the joiner has no avatar.
          await join();
          check(`after a join at tick ${tick}`, `p${players}`);
        } else if (r < 0.08 && clients.size > 2) {
          const player = pick([...clients.keys()]);
          await clients.get(player)!.close();
          clients.delete(player);
        } else if (r < 0.1) {
          const c = pick([...clients.values()]);
          c.drop();
          await c.reconnected();
          check(`after a resume at tick ${tick}`);
        }
      }
    });
  }
});

describe("what a connection sees, from room code", () => {
  const Trap = entity("trap", { x: "f32", y: "f32" }, { hidden: true });
  const Scout = entity("scout", { team: "u8", x: "f32", y: "f32", orders: "string" }, { restricted: ["orders"] });
  const schema = defineSchema({ entities: [Npc, Trap, Scout] });
  const watcher = (c: Connection) => c.data.at as [number, number];
  const def = (withInterest: boolean, onJoin?: (conn: Connection, room: RoomRuntime) => void) =>
    defineRoom({
      tickRate: 20,
      schema,
      ...(withInterest && { interest: grid({ cellSize: 10, radius: 0, dims: "xy", around: watcher }) }),
      audiences: { keysOf: (e) => [`team${e.team as number}`], subscriptionsOf: (c) => [`team${(c.data.team as number | undefined) ?? 0}`] },
      onJoin(conn, { room }) {
        conn.data.at = conn.meta as [number, number];
        onJoin?.(conn, room as unknown as RoomRuntime);
      },
    });

  async function start(withInterest: boolean, onJoin?: (conn: Connection, room: RoomRuntime) => void) {
    const room = testRoom(def(withInterest, onJoin));
    const near = await room.connect({ player: "near", meta: [5, 5] });
    const far = await room.connect({ player: "far", meta: [55, 55] });
    const rt = () => room.live as unknown as RoomRuntime;
    const conn = (player: string) => [...rt().connections.values()].find((c) => c.player === player)!;
    return { room, rt, near, far, conn };
  }

  it("broadcasts seeing an entity only to the connections its last state update showed it to", async () => {
    const { room, rt, near, far, conn } = await start(true);
    const npc = rt().entities.create(Npc, { x: 3, y: 4 });
    await room.host.tick();
    expect(rt().sees(conn("near"), npc)).toBe(true);
    expect(rt().sees(conn("far"), npc)).toBe(false);
    rt().broadcast({ sound: "growl" }, { seeing: npc });
    rt().broadcast({ sound: "step" }, { seeing: npc, except: conn("near") });
    await room.host.tick();
    expect(near.messages.map((m) => m.message)).toEqual([{ sound: "growl" }]);
    expect(far.messages).toEqual([]);
  });

  it("answers from the last state update: not for an entity created since, still for one deleted since", async () => {
    const { room, rt, conn } = await start(true);
    const npc = rt().entities.create(Npc, { x: 3, y: 4 });
    expect(rt().sees(conn("near"), npc)).toBe(false);
    await room.host.tick();
    npc.x = 58;
    npc.y = 58;
    expect(rt().sees(conn("near"), npc)).toBe(true);
    expect(rt().sees(conn("far"), npc)).toBe(false);
    rt().entities.delete(npc);
    expect(rt().sees(conn("near"), npc)).toBe(true);
    await room.host.tick();
    expect(rt().sees(conn("near"), npc)).toBe(false);
  });

  it("sees an entity whose restricted fields the connection has no access to", async () => {
    const { room, rt, near, conn } = await start(true);
    const scout = rt().entities.create(Scout, { team: 1, x: 3, y: 4, orders: "flank" });
    await room.host.tick();
    expect(near.client.entities.get(scout.id)?.orders).toBe("");
    expect(rt().sees(conn("near"), scout)).toBe(true);
    rt().broadcast("spotted", { seeing: scout });
    await room.host.tick();
    expect(near.messages.map((m) => m.message)).toEqual(["spotted"]);
  });

  for (const withInterest of [true, false]) {
    const mode = withInterest ? "with" : "without";

    it(`never sees a hidden entity, ${mode} interest`, async () => {
      const { room, rt, conn } = await start(withInterest);
      const trap = rt().entities.create(Trap, { x: 3, y: 4 });
      await room.host.tick();
      expect(rt().sees(conn("near"), trap)).toBe(false);
    });

    it(`sees nothing before a connection's first state update, or for a connection that closed, ${mode} interest`, async () => {
      const seenOnJoin: boolean[] = [];
      const { room, rt, far, conn } = await start(withInterest, (c, live) => {
        for (const e of live.entities.all(Npc)) seenOnJoin.push(live.sees(c, e));
      });
      const npc = rt().entities.create(Npc, { x: 3, y: 4 });
      await room.host.tick();
      seenOnJoin.length = 0;
      await room.connect({ player: "late", meta: [5, 5] });
      expect(seenOnJoin).toEqual([false]);
      expect(rt().sees(conn("late"), npc)).toBe(true);
      const gone = conn("far");
      await far.close();
      expect(rt().sees(gone, npc)).toBe(false);
    });

    it(`answers what each client holds across a resume and a crash, ${mode} interest`, async () => {
      const { room, rt, near, far, conn } = await start(withInterest);
      for (let i = 0; i < 6; i++) rt().entities.create(Npc, i < 3 ? { x: 3, y: 4 } : { x: 57, y: 57 });
      await room.host.tick();
      const check = (when: string) => {
        for (const [player, c] of [["near", near], ["far", far]] as const) {
          for (const e of rt().entities.all(Npc)) expect(rt().sees(conn(player), e), `${player} ${e.id} ${when}`).toBe(c.client.entities.get(e.id) !== undefined);
        }
      };
      check("at the start");
      const stale = conn("near");
      near.drop();
      rt().entities.delete([...rt().entities.all(Npc)][0]!);
      rt().entities.create(Npc, { x: 4, y: 4 });
      await near.reconnected();
      check("after a resume");
      expect([...rt().entities.all(Npc)].some((e) => rt().sees(stale, e))).toBe(false);
      await room.host.tick();
      check("a tick after a resume");
      await room.host.crash();
      await near.reconnected();
      await far.reconnected();
      check("after a crash");
      await room.host.tick();
      check("a tick after a crash");
    });
  }

  it("changes its answer at a join between ticks, which sends a state update", async () => {
    const { room, rt, conn } = await start(false);
    const npc = rt().entities.create(Npc, { x: 3, y: 4 });
    expect(rt().sees(conn("near"), npc)).toBe(false);
    await room.connect({ player: "late", meta: [5, 5] });
    expect(rt().sees(conn("near"), npc)).toBe(true);
  });

  it("broadcasts seeing an entity to every connection without interest, once the entity was sent", async () => {
    const { room, rt, near, far, conn } = await start(false);
    const npc = rt().entities.create(Npc, { x: 3, y: 4 });
    rt().broadcast("too soon", { seeing: npc });
    await room.host.tick();
    expect(rt().sees(conn("far"), npc)).toBe(true);
    rt().entities.delete(npc);
    rt().broadcast("boom", { seeing: npc });
    await room.host.tick();
    expect(rt().sees(conn("far"), npc)).toBe(false);
    for (const c of [near, far]) expect(c.messages.map((m) => m.message)).toEqual(["boom"]);
  });

  it("matches neither a connection object the room doesn't hold nor one of another room", async () => {
    const { room, rt, near, conn } = await start(true);
    const other = await start(true);
    const npc = rt().entities.create(Npc, { x: 3, y: 4 });
    await room.host.tick();
    const foreign = other.conn("near");
    expect(rt().sees(foreign, npc)).toBe(false);
    rt().broadcast("growl", { seeing: npc, except: foreign });
    await room.host.tick();
    expect(near.messages.map((m) => m.message)).toEqual(["growl"]);
    expect(rt().sees(conn("near"), npc)).toBe(true);
  });

  it("records a broadcast seeing an entity in a replay only when it reached a connection", async () => {
    const room = testRoom(
      defineRoom({
        tickRate: 20,
        schema,
        interest: grid({ cellSize: 10, radius: 0, dims: "xy", around: watcher }),
        onCreate({ room }) {
          room.record({ messages: true });
        },
        onJoin(conn) {
          conn.data.at = conn.meta as [number, number];
        },
      }),
    );
    await room.connect({ player: "near", meta: [5, 5] });
    const rt = room.live as unknown as RoomRuntime;
    const seen = rt.entities.create(Npc, { x: 3, y: 4 });
    const unseen = rt.entities.create(Npc, { x: 57, y: 57 });
    await room.host.tick();
    rt.broadcast("seen", { seeing: seen });
    rt.broadcast("unseen", { seeing: unseen });
    await room.host.tick(3);
    const replay = room.replay(room.replays()[0]!);
    const got: unknown[] = [];
    replay.addEventListener("message", (e) => got.push(e.data));
    while (replay.step());
    expect(got).toEqual(["seen"]);
  });

  it("throws a TypeError for state that isn't an entity", async () => {
    const { rt, conn } = await start(true);
    expect(() => rt().sees(conn("near"), rt().state)).toThrow(TypeError);
    expect(() => rt().broadcast("hi", { seeing: rt().private(conn("near")) })).toThrow(TypeError);
  });
});

describe("the cap on the entities a connection sees", () => {
  const Trap = entity("trap", { x: "f32" }, { hidden: true });
  const schema = defineSchema({ entities: [Npc, Trap] });
  const everything: Interest = { keysOf: () => ["all"], subscriptionsOf: () => ["all"] };
  const xs = (c: TestClient) => c.view(Npc).map((n) => n.x).sort((p, q) => p - q);
  const upTo = (n: number) => [...Array(n).keys()];

  async function logging<T>(run: (logged: Record<string, unknown>[]) => Promise<T>): Promise<T> {
    const logged: Record<string, unknown>[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line: string) => void logged.push(JSON.parse(line) as Record<string, unknown>));
    try {
      return await run(logged);
    } finally {
      spy.mockRestore();
    }
  }

  it("leaves the newest entities out of every connection without interest, logs once a room, and keeps a resume within its limit", () =>
    logging(async (logged) => {
      const room = testRoom(defineRoom({ tickRate: 20, schema }));
      const a = await room.connect({ player: "a" });
      const b = await room.connect({ player: "b" });
      const rt = room.live as unknown as RoomRuntime;
      // Over the resume's limit of MAX_VISIBLE + 1024 IDs, were they all sent.
      const extra = 1100;
      for (let i = 0; i < MAX_VISIBLE + extra; i++) rt.entities.create(Npc, { x: i, y: 0 });
      for (let i = 0; i < 10; i++) rt.entities.create(Trap, { x: i });
      await room.host.tick();
      const shown = MAX_VISIBLE - 2;
      for (const c of [a, b]) expect(xs(c)).toEqual(upTo(shown));
      room.expectConverged();
      expect(logged).toEqual([
        expect.objectContaining({ level: "error", room: rt.id, msg: `every connection would see ${MAX_VISIBLE + extra + 2} entities with presence, more than ${MAX_VISIBLE}; ${extra + 2} are left out` }),
      ]);

      const npcs = [...rt.entities.all(Npc)];
      for (const npc of npcs.slice(0, 5)) rt.entities.delete(npc);
      npcs[shown]!.x = -1;
      await room.host.tick();
      for (const c of [a, b]) expect(xs(c)).toEqual([-1, ...upTo(shown + 5).slice(5).filter((x) => x !== shown)]);
      expect(logged).toHaveLength(1);

      a.drop();
      await a.reconnected();
      expect(xs(a)).toEqual(xs(b));
      await room.host.tick();
      expect(a.view(Npc)).toHaveLength(shown);
      room.expectConverged();
    }));

  it("takes the newest entity out of view when presence grows, and logs again after going back under a minute later", () =>
    logging(async (logged) => {
      const room = testRoom(defineRoom({ tickRate: 20, schema }));
      const a = await room.connect({ player: "a" });
      const rt = room.live as unknown as RoomRuntime;
      for (let i = 0; i < MAX_VISIBLE - 1; i++) rt.entities.create(Npc, { x: i, y: 0 });
      await room.host.tick();
      expect(a.view(Npc)).toHaveLength(MAX_VISIBLE - 1);
      expect(logged).toEqual([]);
      const b = await room.connect({ player: "b" });
      await room.host.tick();
      for (const c of [a, b]) expect(xs(c)).toEqual(upTo(MAX_VISIBLE - 2));
      expect(logged).toHaveLength(1);
      room.expectConverged();
      rt.entities.delete([...rt.entities.all(Npc)][0]!);
      await room.host.tick();
      expect(xs(a)).toEqual(upTo(MAX_VISIBLE - 1).slice(1));
      rt.entities.create(Npc, { x: -1, y: 0 });
      await room.host.tick();
      expect(xs(a)).not.toContain(-1);
      expect(logged).toHaveLength(1);
      rt.entities.delete([...rt.entities.all(Npc)][0]!);
      await room.host.advance(60_000);
      rt.entities.create(Npc, { x: -2, y: 0 });
      await room.host.tick();
      expect(xs(a)).not.toContain(-2);
      expect(logged).toHaveLength(2);
    }));

  it("keeps the entities players own and leaves out unowned ones first, without interest", async () => {
    const room = testRoom(defineRoom({ tickRate: 20, schema }));
    const a = await room.connect({ player: "a" });
    const b = await room.connect({ player: "b" });
    const rt = room.live as unknown as RoomRuntime;
    await logging(async () => {
      for (let i = 0; i < MAX_VISIBLE; i++) rt.entities.create(Npc, { x: i, y: 0 });
      rt.entities.create(Npc, { x: -1, y: 0 }, { owner: "a" });
      await room.host.tick();
    });
    for (const c of [a, b]) expect(xs(c)).toEqual([-1, ...upTo(MAX_VISIBLE - 3)]);
    room.expectConverged();
  });

  it("keeps a connection's own entities and leaves out the newest others first, with interest", async () => {
    const room = testRoom(defineRoom({ tickRate: 20, schema, interest: everything }));
    const a = await room.connect({ player: "a" });
    const b = await room.connect({ player: "b" });
    const rt = room.live as unknown as RoomRuntime;
    await logging(async (logged) => {
      for (let i = 0; i < MAX_VISIBLE; i++) rt.entities.create(Npc, { x: i, y: 0 });
      rt.entities.create(Npc, { x: -1, y: 0 }, { owner: "a" });
      await room.host.tick();
      expect(logged).toHaveLength(1);
    });
    expect(xs(a)).toEqual([-1, ...upTo(MAX_VISIBLE - 3)]);
    expect(xs(b)).toEqual(upTo(MAX_VISIBLE - 2));
    room.expectConverged();
  });

  it("keeps a dropped player's entity in everyone's view through its presence grace, without interest", async () => {
    const room = testRoom(defineRoom({ tickRate: 20, schema }));
    const a = await room.connect({ player: "a" });
    const b = await room.connect({ player: "b" });
    await room.connect({ player: "c" });
    const rt = room.live as unknown as RoomRuntime;
    await logging(async () => {
      for (let i = 0; i < MAX_VISIBLE - 2; i++) rt.entities.create(Npc, { x: i, y: 0 });
      rt.entities.create(Npc, { x: -1, y: 0 }, { owner: "b" });
      await room.host.tick();
      expect(xs(a)).toEqual([-1, ...upTo(MAX_VISIBLE - 4)]);
      b.drop({ reconnect: false });
      await room.host.tick(2);
      expect(xs(a)).toEqual([-1, ...upTo(MAX_VISIBLE - 4)]);
      // Once the grace ends, b's entity has no owner and the highest ID, so it goes first.
      await room.host.advance(PRESENCE_GRACE + 100);
      expect(rt.entities.ownerOf([...rt.entities.all(Npc)].at(-1)!)).toBeUndefined();
      expect(xs(a)).toEqual(upTo(MAX_VISIBLE - 2));
    });
  });

  it("sends corrections to private state and the player's own presence in a room with interest", async () => {
    const Settings = entity("settings", { volume: "u8" }, { writable: ["volume"] });
    const room = testRoom(defineRoom({ tickRate: 20, schema: defineSchema({ private: Settings, entities: [Npc] }), interest: everything }));
    const a = await room.connect({ player: "a" });
    const rt = room.live as unknown as RoomRuntime;
    (rt.private("a") as unknown as { volume: number }).volume = 5;
    a.client.presence.setStatus("away");
    await room.host.tick();
    rt.presence.set("a", { status: "busy" });
    await room.host.tick();
    expect(a.private.volume).toBe(5);
    expect(a.client.presence.me!.status).toBe("busy");
  });

  it("broadcasts seeing an entity only when connections are sent it, without interest", async () => {
    const room = testRoom(defineRoom({ tickRate: 20, schema }));
    const a = await room.connect({ player: "a" });
    const rt = room.live as unknown as RoomRuntime;
    await logging(async () => {
      for (let i = 0; i < MAX_VISIBLE; i++) rt.entities.create(Npc, { x: i, y: 0 });
      await room.host.tick();
    });
    const npcs = [...rt.entities.all(Npc)];
    const conn = [...rt.connections.values()][0]!;
    expect(rt.sees(conn, npcs.at(-2)!)).toBe(true);
    expect(rt.sees(conn, npcs.at(-1)!)).toBe(false);
    rt.broadcast("kept", { seeing: npcs.at(-2)! });
    rt.broadcast("left out", { seeing: npcs.at(-1)! });
    await room.host.tick();
    expect(a.messages.map((m) => m.message)).toEqual(["kept"]);
  });

  it("works out what's left out as a room over the cap wakes", async () => {
    const room = testRoom(defineRoom({ tickRate: 20, schema }));
    const rt = () => room.live as unknown as RoomRuntime;
    await room.wake();
    await logging(async () => {
      for (let i = 0; i < MAX_VISIBLE + 10; i++) rt().entities.create(Npc, { x: i, y: 0 });
      await room.host.tick();
      await room.hibernate();
      await room.wake();
    });
    expect(rt().leftOutIds().size).toBe(10);
    const a = await room.connect({ player: "a" });
    await room.host.tick();
    expect(xs(a)).toEqual(upTo(MAX_VISIBLE - 1));
    room.expectConverged();
  });
});

describe("interest keys by kind", () => {
  const Hero = entity("hero", { owner: "string", team: "u8" }, { key: "owner" });
  const Monster = entity("monster", { lair: "string", x: "f32" });
  const Loot = entity("loot", { x: "f32" });
  const Trap = entity("trap", { x: "f32" }, { hidden: true });
  const schema = defineSchema({ entities: [Hero, Monster, Loot, Trap] });
  const teamOf = (c: Connection) => (c.meta as { team: number }).team;

  function start() {
    const def = defineRoom({
      tickRate: 20,
      schema,
      interest: {
        keysOf: {
          hero: (hero) => [`team:${hero.team}`],
          monster: (monster, { room }) => [`lair:${monster.lair}`, `tick:${room.tick > 0}`],
        },
        subscriptionsOf: (c) => [`team:${teamOf(c)}`, "lair:cave"],
      },
      onJoin(conn, { room }) {
        room.entities.create(Hero, { owner: conn.player, team: teamOf(conn) }, { owner: conn.player });
      },
    });
    return testRoom(def);
  }

  it("calls each kind's function with its entities, and gives a kind left out of the map no keys", async () => {
    const room = start();
    const red = await room.connect({ player: "red", meta: { team: 1 } });
    const blue = await room.connect({ player: "blue", meta: { team: 2 } });
    const live = room.live as unknown as RoomRuntime;
    live.entities.create(Monster, { lair: "cave" });
    live.entities.create(Monster, { lair: "tower" });
    live.entities.create(Loot, { x: 1 });
    live.entities.create(Loot, { x: 2 }, { owner: "red" });
    await room.host.tick();
    expect(red.view(Hero).map((h) => h.owner)).toEqual(["red"]);
    expect(blue.view(Hero).map((h) => h.owner)).toEqual(["blue"]);
    for (const c of [red, blue]) expect(c.view(Monster).map((m) => m.lair)).toEqual(["cave"]);
    // Loot has no keys, so only its owner sees it.
    expect(red.view(Loot).map((l) => l.x)).toEqual([2]);
    expect(blue.view(Loot)).toEqual([]);
  });

  it("are checked by defineRoom", () => {
    const subscriptionsOf = () => [];
    // @ts-expect-error the schema has no kind ghost
    expect(() => defineRoom({ tickRate: 20, schema, interest: { keysOf: { ghost: () => [] }, subscriptionsOf } })).toThrow(
      "interest.keysOf has a function for ghost, which isn't an entity kind of the room's schema",
    );
    expect(() => defineRoom({ tickRate: 20, schema, interest: { keysOf: { trap: () => [] }, subscriptionsOf } })).toThrow(
      "interest.keysOf has a function for trap, which is hidden, so its entities get no interest keys",
    );
    // @ts-expect-error the room has no schema, so no entity kinds
    expect(() => defineRoom({ tickRate: 20, interest: { keysOf: { hero: () => [] }, subscriptionsOf } })).toThrow(/hero, which isn't an entity kind/);
    expect(() => defineRoom({ tickRate: 20, schema, interest: { keysOf: { hero: undefined }, subscriptionsOf } })).not.toThrow();
  });

  it("types each kind's entity, and leaves the single function as it was", () => {
    defineRoom({
      tickRate: 20,
      schema,
      interest: {
        keysOf: {
          hero(hero) {
            expectTypeOf(hero.team).toEqualTypeOf<number>();
            // @ts-expect-error a hero has no lair
            void hero.lair;
            return [hero.owner];
          },
          monster: (monster) => [monster.lair],
          // @ts-expect-error keys are strings or numbers
          loot: () => [true],
        },
        subscriptionsOf: () => [],
      },
    });
    defineRoom({
      tickRate: 20,
      schema,
      interest: {
        keysOf: (e) => {
          expectTypeOf(e).toEqualTypeOf<RoomEntity>();
          return [e.id];
        },
        subscriptionsOf: () => [],
      },
    });
  });

  it("throw from a kind's function that returns undefined, as the single function does", async () => {
    const room = testRoom(
      defineRoom({
        tickRate: 20,
        schema,
        // @ts-expect-error keysOf returns keys
        interest: { keysOf: { loot: () => undefined }, subscriptionsOf: () => [] },
      }),
    );
    await room.connect({ player: "alice", meta: { team: 1 } });
    (room.live as unknown as RoomRuntime).entities.create(Loot, { x: 1 });
    await expect(room.host.tick()).rejects.toThrow(/return value is not iterable/);
  });

  it("refuse a keysOf that is null, an array, or a map with something other than a function", () => {
    const subscriptionsOf = () => [];
    // @ts-expect-error keysOf is a function or a map
    expect(() => defineRoom({ tickRate: 20, schema, interest: { keysOf: null, subscriptionsOf } })).toThrow(
      "interest.keysOf is null; it must be a function, or an object of functions by entity kind name",
    );
    // @ts-expect-error keysOf is a function or a map
    expect(() => defineRoom({ tickRate: 20, schema, audiences: { keysOf: [], subscriptionsOf } })).toThrow(
      "audiences.keysOf is an array; it must be a function, or an object of functions by entity kind name",
    );
    // @ts-expect-error a kind's keys come from a function
    expect(() => defineRoom({ tickRate: 20, schema, interest: { keysOf: { hero: ["all"] }, subscriptionsOf } })).toThrow("interest.keysOf.hero is object; it must be a function");
  });

  it("type a map by any name when a kind's name isn't a literal", () => {
    const name: string = "statue";
    const Statue = entity(name, { x: "f32" });
    defineRoom({
      tickRate: 20,
      schema: defineSchema({ entities: [Hero, Statue] }),
      interest: { keysOf: { hero: (hero) => [hero.owner], statue: () => [] }, subscriptionsOf: () => [] },
    });
  });

  it("compose with grid and combine", () => {
    const heroes = grid({ cellSize: 10, radius: 1, dims: "xy", kinds: [Hero], around: (c, { room }) => room.entities.get(Hero, c.player) });
    defineRoom({
      tickRate: 20,
      schema,
      interest: { ...combine(heroes, { keysOf: (e) => [e.kind.name], subscriptionsOf: () => ["monster"] }), limit: { max: 10, priority: () => 0 } },
    });
    defineRoom({ tickRate: 20, schema, interest: grid({ cellSize: 10, range: 30, dims: "xy", around: (c, { room }) => room.entities.get(Hero, c.player) }) });
    // @ts-expect-error combine joins parts with one keysOf function each
    combine(heroes, { keysOf: { hero: () => [] }, subscriptionsOf: () => [] });
  });
});

describe("a single keysOf function", () => {
  const Hero = entity("hero", { team: "u8", secret: "string" }, { restricted: ["secret"] });
  const schema = defineSchema({ entities: [Hero] });

  it("is called on its interest and audiences, with them as this", async () => {
    const interest = {
      prefix: "team",
      keysOf(e: RoomEntity) {
        return [`${this.prefix}:${(e as RoomEntity<typeof Hero>).team}`];
      },
      subscriptionsOf: () => ["team:1"],
    };
    const audiences = {
      prefix: "side",
      keysOf(e: RoomEntity) {
        return [`${this.prefix}:${(e as RoomEntity<typeof Hero>).team}`];
      },
      subscriptionsOf: () => ["side:1"],
    };
    const room = testRoom(defineRoom({ tickRate: 20, schema, interest, audiences }));
    const alice = await room.connect({ player: "alice" });
    const live = room.live as unknown as RoomRuntime;
    live.entities.create(Hero, { team: 1, secret: "one" });
    live.entities.create(Hero, { team: 2, secret: "two" });
    await room.host.tick();
    expect(alice.view(Hero).map((h) => h.secret)).toEqual(["one"]);
  });

  it("is looked up at each call, so a room that replaces it keeps working", async () => {
    const interest: Interest = { keysOf: () => ["a"], subscriptionsOf: () => ["b"] };
    const room = testRoom(defineRoom({ tickRate: 20, schema, interest }));
    const alice = await room.connect({ player: "alice" });
    interest.keysOf = () => ["b"];
    (room.live as unknown as RoomRuntime).entities.create(Hero, { team: 1 });
    await room.host.tick();
    expect(alice.view(Hero)).toHaveLength(1);
  });

  it("can be missing in a room that never asks for keys", async () => {
    const interest = { subscriptionsOf: () => [] } as unknown as Interest;
    const room = testRoom(defineRoom({ tickRate: 20, schema, interest }));
    await room.connect({ player: "alice" });
    await room.host.tick(2);
  });
});

describe("combine", () => {
  it("reads an entity's keys from when it was indexed rather than asking each part per viewer", () => {
    let asked = 0;
    const team = { keysOf: () => (asked++, ["red"]), subscriptionsOf: () => ["red"] };
    const interest = combine(grid({ cellSize: 10, range: 14, dims: "xy", around }), team);
    const e = { kind: Npc, x: 100, y: 100 } as unknown as RoomEntity;
    const viewers = Array.from({ length: 8 }, (_, i) => ({ player: `p${i}`, data: { at: [i * 50, 0] } }) as unknown as Connection);
    expect([...interest.keysOf(e, undefined as never)]).toEqual(["10,10", "red"]);
    for (const c of viewers) {
      interest.subscriptionsOf(c, undefined as never);
      expect(interest.sees(c, e, undefined as never)).toBe(true);
    }
    expect(asked).toBe(1);
  });
});
