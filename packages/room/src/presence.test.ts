import { encodeChanges, encodeClient, PRESENCE } from "@irtio/protocol";
import { createTestHost, type TestClient, testRoom } from "@irtio/testing";
import { describe, expect, it } from "vitest";
import { defineRoom, defineSchema, entity, grid, MAX_PRESENCE_STATUS, MAX_VISIBLE, PRESENCE_GRACE, type RoomEntity } from "./index.js";

const players = (c: { client: { presence: Iterable<{ player: string }> } }) => [...c.client.presence].map((p) => p.player).sort();

describe("presence", () => {
  it("syncs who is in the room to every client with no room code", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    const alice = await room.connect({ player: "alice", meta: { name: "Alice" } });
    const bob = await room.connect({ player: "bob" });
    await room.host.tick();
    expect(players(alice)).toEqual(["alice", "bob"]);
    expect(players(bob)).toEqual(["alice", "bob"]);
    expect(bob.client.presence.get("alice")).toMatchObject({ player: "alice", name: "Alice", status: null, connected: true });
    expect(bob.client.presence.get("bob")!.name).toBe("");
    expect([...room.live.presence].map((p) => p.player).sort()).toEqual(["alice", "bob"]);
  });

  it("removes a player that left at the next tick", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const events: string[] = [];
    alice.client.presence.addEventListener("leave", ({ entry: p }) => events.push(`leave ${p.player}`));
    await bob.close();
    expect(room.live.presence.get("bob")).toBeDefined();
    await room.host.tick();
    expect(players(alice)).toEqual(["alice"]);
    expect(room.live.presence.get("bob")).toBeUndefined();
    expect(events).toEqual(["leave bob"]);
  });

  it("keeps a player that left and joined again before the next tick", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const id = room.live.presence.get("bob");
    await bob.close();
    await room.connect({ player: "bob" });
    await room.host.tick(2);
    expect(players(alice)).toEqual(["alice", "bob"]);
    expect(room.live.presence.get("bob")).toBe(id);
  });

  it("marks a player whose connection dropped not connected, then removes it after the grace", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    bob.drop({ reconnect: false });
    await room.host.tick();
    expect(alice.client.presence.get("bob")!.connected).toBe(false);
    expect(room.live.presence.get("bob")!.connected).toBe(false);
    await room.host.advance(PRESENCE_GRACE);
    await room.host.tick();
    expect(players(alice)).toEqual(["alice"]);
    expect(room.live.presence.get("bob")).toBeUndefined();
  });

  it("keeps a player that reconnects within the grace, with its status", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const events: string[] = [];
    alice.client.presence.addEventListener("join", ({ entry: p }) => events.push(`join ${p.player}`));
    alice.client.presence.addEventListener("leave", ({ entry: p }) => events.push(`leave ${p.player}`));
    alice.client.presence.addEventListener("change", ({ entry: p, changed }) => events.push(`change ${p.player} ${changed.join(",")}`));
    bob.client.presence.setStatus({ typing: true });
    await room.host.tick(2);
    bob.drop();
    await bob.reconnected();
    await room.host.tick();
    expect(room.live.presence.get("bob")).toMatchObject({ status: { typing: true }, connected: true });
    expect(bob.client.presence.me).toMatchObject({ player: "bob", status: { typing: true }, connected: true });
    expect(events.filter((e) => !e.startsWith("change bob status"))).toEqual(["change bob connected", "change bob connected"]);
  });

  it("shows nothing when a player's new connection takes over from its old one", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    const alice = await room.connect({ player: "alice" });
    const tab1 = await room.connect({ player: "bob" });
    await room.host.tick();
    const changes: string[] = [];
    alice.client.presence.addEventListener("change", ({ entry: p, changed }) => changes.push(`${p.player} ${changed.join(",")}`));
    await room.connect({ player: "bob" });
    await room.host.tick();
    expect(tab1.closedWith).toBe(4012);
    expect(players(alice)).toEqual(["alice", "bob"]);
    expect(alice.client.presence.get("bob")!.connected).toBe(true);
    expect(changes).toEqual([]);
  });

  it("shows a player's status to everyone, and lets the room set it and the name", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        onJoin(conn, { room }) {
          room.presence.set(conn.player, { name: `player ${conn.player}` });
        },
        onMessage(msg, { room, connection: conn }) {
          room.presence.set(conn.player, { status: msg });
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    alice.client.presence.setStatus("away");
    expect(alice.client.presence.me!.status).toBe("away");
    await room.host.tick(2);
    expect(bob.client.presence.get("alice")).toMatchObject({ name: "player alice", status: "away" });
    expect(room.live.presence.get("alice")!.status).toBe("away");

    alice.send("busy");
    await room.host.tick();
    expect(alice.client.presence.me!.status).toBe("busy");
    expect(bob.client.presence.get("alice")!.status).toBe("busy");
    alice.expectCorrected(alice.mine(PRESENCE)[0]!.id, "status");
  });

  it("corrects a status write over the size limit, and skips the game's write handlers", async () => {
    const Cursor = entity("cursor", { x: "f32" }, { writable: ["x"] });
    let handled = 0;
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Cursor] }),
        writes: {
          cursor(write) {
            handled++;
            return write;
          },
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    expect(() => alice.client.presence.setStatus("x".repeat(MAX_PRESENCE_STATUS))).toThrow(/limit for a presence status is 1024/);
    alice.client.presence.setStatus("ok");
    await room.host.tick(2);
    expect(handled).toBe(0);
    expect(bob.client.presence.get("alice")!.status).toBe("ok");

    const id = [...alice.client.entities.mine(PRESENCE)][0]!.id;
    alice.client.sendRaw(encodeClient({ type: "write", writes: [{ id, changes: encodeChanges(PRESENCE, [{ field: 2, value: "x".repeat(2000) }]) }] }), false);
    await room.host.tick();
    alice.expectCorrected(id, "status");
    expect(alice.client.presence.me!.status).toBe("ok");
    expect(bob.client.presence.get("alice")!.status).toBe("ok");
  });

  it("doesn't let a player write another's status", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const bobs = [...alice.client.entities.all(PRESENCE)].find((p) => p.player === "bob")!;
    expect(() => ((bobs as unknown as { status: unknown }).status = "hacked")).toThrow(/owner, which is player bob/);
    alice.client.sendRaw(encodeClient({ type: "write", writes: [{ id: bobs.id, changes: encodeChanges(PRESENCE, [{ field: 2, value: "hacked" }]) }] }), false);
    await room.host.tick();
    expect(bob.client.presence.me!.status).toBe(null);
  });

  it("runs onPlayerLeave once when a player's presence ends, not on a dropped network", async () => {
    const left: string[] = [];
    const Avatar = entity("avatar", { owner: "string" });
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Avatar] }),
        onJoin(c, { room: r }) {
          if (![...r.entities.all(Avatar)].some((a) => a.owner === c.player)) r.entities.create(Avatar, { owner: c.player });
        },
        onPlayerLeave(player, { room: r }) {
          left.push(player);
          for (const a of r.entities.all(Avatar)) if (a.owner === player) r.entities.delete(a);
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    bob.drop();
    await bob.reconnected();
    await room.host.tick();
    expect(left).toEqual([]);
    await bob.close();
    await room.host.tick();
    expect(left).toEqual(["bob"]);
    expect(alice.view(Avatar).map((a) => a.owner)).toEqual(["alice"]);
    await room.host.tick(5);
    expect(left).toEqual(["bob"]);
    await alice.close();
    await room.hibernate();
    expect(left).toEqual(["bob", "alice"]);
    expect(room.stored().entities).toEqual([]);
  });

  it("tells onPlayerLeave whether the player left, timed out or the room is hibernating", async () => {
    const reasons: string[] = [];
    const room = testRoom(
      defineRoom({ tickRate: 20,
        bots: { idle: {} },
        onPlayerLeave: (player, { reason }) => void reasons.push(`${player} ${reason}`),
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    await room.connect({ player: "carol" });
    const dave = await room.connect({ player: "dave" });
    const erin = await room.connect({ player: "erin" });
    room.live.bots.remove(room.live.bots.add("idle", { name: "Rival" }));
    await alice.close();
    bob.drop({ reconnect: false });
    await room.host.advance(PRESENCE_GRACE);
    await room.host.tick();
    expect(reasons).toEqual(["bot:1 left", "alice left", "bob timeout"]);
    dave.drop({ reconnect: false });
    await room.host.tick();
    await erin.close();
    await room.hibernate();
    expect(reasons.slice(3).sort()).toEqual(["carol hibernate", "dave hibernate", "erin left"]);
  });

  it("still holds a leaving player's entry, not connected, while onPlayerLeave runs", async () => {
    const seen: string[] = [];
    const room = testRoom(
      defineRoom({ tickRate: 20,
        bots: { idle: {} },
        onJoin: (c, { room: r }) => r.presence.set(c.player, { name: `Name of ${c.player}` }),
        onPlayerLeave(player, { room: r }) {
          const e = r.presence.get(player);
          seen.push(`${player}: ${e?.name} ${e?.connected}`);
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const bot = room.live.bots.add("idle", { name: "Rival" });
    room.live.bots.remove(bot);
    await alice.close();
    await room.host.advance(PRESENCE_GRACE);
    await room.host.tick();
    expect(seen).toEqual(["bot:1: Rival true", "alice: Name of alice false"]);
    expect(room.live.presence.get("alice")).toBeUndefined();
    expect(players(bob)).toEqual(["bob"]);
  });

  it("frees a leaving player's seat for a bot added in onPlayerLeave, in a full room", async () => {
    const host = createTestHost(
      defineRoom({ tickRate: 20,
        bots: { idle: {} },
        onPlayerLeave: (player, { room: r }) => void r.bots.add("idle", { name: `for ${player}` }),
      }),
    );
    await host.createRoom({ id: "duel", maxPlayers: 2 });
    const room = host.room("duel");
    const alice = await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    await alice.close();
    await room.host.advance(PRESENCE_GRACE);
    await room.host.tick();
    expect([...room.live.bots].map((b) => room.live.presence.get(b.player)?.name)).toEqual(["for alice"]);

    room.live.bots.remove([...room.live.bots][0]!);
    expect([...room.live.bots].map((b) => room.live.presence.get(b.player)?.name)).toEqual(["for bot:1"]);
    expect(room.live.presence.size).toBe(2);
  });

  it("marks each player not connected before a hibernation's leave hooks see them", async () => {
    const log: string[] = [];
    const connected = (r: { presence: Iterable<{ player: string; connected: boolean }> }) =>
      [...r.presence].map((p) => `${p.player} ${p.connected}`).join(", ");
    const room = testRoom(
      defineRoom({ tickRate: 20,
        onLeave: (c, { room: r }) => void log.push(`onLeave ${c.player}: ${connected(r)}`),
        onPlayerLeave: (player, { room: r }) => void log.push(`onPlayerLeave ${player}: ${connected(r)}`),
      }),
    );
    await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    await room.host.tick();
    await room.hibernate();
    expect(log).toEqual([
      "onLeave alice: alice false, bob true",
      "onLeave bob: alice false, bob false",
      "onPlayerLeave alice: alice false, bob false",
      "onPlayerLeave bob: alice false, bob false",
    ]);
  });

  it("isn't room state, so a woken room has the players who reconnect", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    const alice = await room.connect({ player: "alice" });
    alice.client.presence.setStatus("here");
    await room.host.tick(2);
    await alice.close();
    await room.hibernate();
    expect(room.stored().entities).toEqual([]);
    const back = await room.connect({ player: "alice" });
    expect(players(back)).toEqual(["alice"]);
    expect(back.client.presence.me!.status).toBe(null);
  });

  it("is seen by every connection whatever interest says, and isn't a voice speaker", async () => {
    const Thing = entity("thing", { x: "f32" });
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Thing] }),
        interest: { keysOf: () => ["nowhere"], subscriptionsOf: () => [] },
        voice: {},
        onCreate({ room }) {
          room.entities.create(Thing, { x: 1 });
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    await room.host.tick();
    expect(alice.view(Thing)).toEqual([]);
    expect(players(alice)).toEqual(["alice", "bob"]);
    expect(players(bob)).toEqual(["alice", "bob"]);
    expect(alice.speakers).toEqual([]);
  });

  it("leaves the room's entity IDs as they'd be without it, and moves out of an explicit ID", async () => {
    const Thing = entity("thing", { x: "f32" });
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ entities: [Thing] }),
        onMessage(msg, { room }) {
          room.entities.create(Thing, { x: 1 }, { id: msg as number });
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    expect(room.live.entities.create(Thing).id).toBe(2);
    const left: string[] = [];
    bob.client.presence.addEventListener("leave", ({ entry: p }) => left.push(p.player));
    const taken = [...bob.client.entities.all(PRESENCE)].find((p) => p.player === "alice")!.id;
    alice.send(taken);
    await room.host.tick();
    expect(bob.view(Thing).map((t) => t.id)).toContain(taken);
    expect(players(bob)).toEqual(["alice", "bob"]);
    expect([...bob.client.entities.all(PRESENCE)].find((p) => p.player === "alice")!.id).not.toBe(taken);
    expect(left).toEqual([]);
    alice.client.presence.setStatus("moved");
    await room.host.tick(2);
    expect(bob.client.presence.get("alice")!.status).toBe("moved");
  });

  it("refuses the presence kind and irt_ names for the game's own entities", () => {
    expect(() => entity("irt_thing", { x: "f32" })).toThrow(/reserved/);
    const room = testRoom(defineRoom({ tickRate: 20,}));
    return room.wake().then(() => {
      expect(() => room.live.entities.create(PRESENCE)).toThrow(/built-in presence kind/);
    });
  });

  it("syncs many players, each seeing everyone once", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    const clients = [];
    for (let i = 0; i < 40; i++) clients.push(await room.connect({ player: `p${i}` }));
    await room.host.tick();
    for (const c of clients) expect(c.client.presence.size).toBe(40);
    clients[7]!.client.presence.setStatus({ score: 7 });
    await room.host.tick(2);
    for (const c of clients) expect(c.client.presence.get("p7")!.status).toEqual({ score: 7 });
    expect(room.live.presence.size).toBe(40);
  });
});

describe("presence with interest", () => {
  const Dot = entity("dot", { owner: "string", x: "f32", y: "f32" });
  const gridded = (seesPresence?: (viewer: string, player: string) => boolean) =>
    defineRoom({
      tickRate: 20,
      schema: defineSchema({ entities: [Dot] }),
      interest: grid({ cellSize: 10, radius: 0, dims: "xy", around: (c) => c.data.dot }),
      ...(seesPresence && { seesPresence: (viewer, entry) => seesPresence(viewer.player, entry.player) }),
      onJoin(conn, { room }) {
        conn.data.dot =
          [...room.entities.all(Dot)].find((d) => d.owner === conn.player) ?? room.entities.create(Dot, { owner: conn.player, x: (conn.meta as { x: number }).x, y: 5 });
      },
      onMessage(msg, { room, connection: conn }) {
        (conn.data.dot as RoomEntity<typeof Dot>).x = msg as number;
      },
    });
  /** Every presence event a client's store and list report, by player. */
  const record = (c: TestClient) => {
    const events: string[] = [];
    c.client.entities.onEnter(PRESENCE, (p) => events.push(`enter ${p.player}`));
    c.client.entities.onLeave(PRESENCE, (p) => events.push(`exit ${p.player}`));
    c.client.presence.addEventListener("join", ({ entry: p }) => events.push(`join ${p.player}`));
    c.client.presence.addEventListener("leave", ({ entry: p }) => events.push(`leave ${p.player}`));
    c.client.presence.addEventListener("change", ({ entry: p, changed }) => events.push(`change ${p.player} ${changed.join(",")}`));
    // onEnter ran at once for the entries already in view; record only what happens from here.
    events.length = 0;
    return events;
  };

  it("reaches every connection once, whatever each sees, through joins, changes and leaves", async () => {
    const room = testRoom(gridded());
    const alice = await room.connect({ player: "alice", meta: { x: 5 } });
    const events = record(alice);
    const bob = await room.connect({ player: "bob", meta: { x: 55 } });
    expect(players(bob)).toEqual(["alice", "bob"]);
    const carol = await room.connect({ player: "carol", meta: { x: 105 } });
    const joined = record(carol);
    await room.host.tick(2);
    expect(joined).toEqual([]);
    for (const c of [alice, bob, carol]) {
      expect(players(c)).toEqual(["alice", "bob", "carol"]);
      expect(c.view(Dot).map((d) => d.owner)).toEqual([c.client.player]);
    }
    expect(events).toEqual(["enter bob", "join bob", "enter carol", "join carol"]);

    events.length = 0;
    bob.client.presence.setStatus("busy");
    carol.send(6);
    await room.host.tick(2);
    expect(alice.client.presence.get("bob")!.status).toBe("busy");
    expect(carol.client.presence.get("bob")!.status).toBe("busy");
    expect(alice.view(Dot).map((d) => d.owner).sort()).toEqual(["alice", "carol"]);
    expect(events).toEqual(["change bob status"]);

    events.length = 0;
    await bob.close();
    await room.host.tick();
    expect(players(alice)).toEqual(["alice", "carol"]);
    expect(players(carol)).toEqual(["alice", "carol"]);
    expect(events).toEqual(["exit bob", "leave bob"]);
  });

  it("brings a resumed connection's presence up to date", async () => {
    const room = testRoom(gridded());
    const alice = await room.connect({ player: "alice", meta: { x: 5 } });
    const bob = await room.connect({ player: "bob", meta: { x: 55 } });
    const carol = await room.connect({ player: "carol", meta: { x: 105 } });
    await room.host.tick();
    alice.drop();
    await room.host.tick();
    bob.client.presence.setStatus("away");
    await carol.close();
    await room.connect({ player: "dave", meta: { x: 155 } });
    await room.host.tick(2);
    await alice.reconnected();
    expect(players(alice)).toEqual(["alice", "bob", "dave"]);
    expect(alice.client.presence.get("bob")!.status).toBe("away");
    expect(alice.client.presence.get("alice")!.connected).toBe(true);
    expect(alice.view(Dot).map((d) => d.owner)).toEqual(["alice"]);
  });

  it("follows seesPresence for each connection through joins, changes and leaves", async () => {
    const room = testRoom(gridded((viewer, player) => !(viewer === "alice" && player === "bob")));
    const alice = await room.connect({ player: "alice", meta: { x: 5 } });
    const events = record(alice);
    const bob = await room.connect({ player: "bob", meta: { x: 55 } });
    const carol = await room.connect({ player: "carol", meta: { x: 105 } });
    await room.host.tick(2);
    expect(players(alice)).toEqual(["alice", "carol"]);
    expect(players(bob)).toEqual(["alice", "bob", "carol"]);
    bob.client.presence.setStatus("hidden");
    carol.client.presence.setStatus("shown");
    await room.host.tick(2);
    expect(carol.client.presence.get("bob")!.status).toBe("hidden");
    expect(alice.client.presence.get("carol")!.status).toBe("shown");
    await bob.close();
    await carol.close();
    await room.host.tick();
    expect(players(alice)).toEqual(["alice"]);
    expect(events).toEqual(["enter carol", "join carol", "change carol status", "exit carol", "leave carol"]);
  });

  for (const hides of [false, true]) {
    it(`counts presence toward the visible cap, leaving out entities instead, ${hides ? "with" : "without"} seesPresence`, async () => {
      const Thing = entity("thing", { x: "f32" });
      const room = testRoom(
        defineRoom({
          tickRate: 20,
          schema: defineSchema({ entities: [Thing] }),
          interest: { keysOf: () => ["all"], subscriptionsOf: () => ["all"] },
          ...(hides && { seesPresence: (viewer, entry) => viewer.player !== "bob" || entry.player !== "alice" }),
          onCreate({ room }) {
            for (let i = 0; i < MAX_VISIBLE; i++) room.entities.create(Thing, { x: i });
          },
        }),
      );
      const alice = await room.connect({ player: "alice" });
      const bob = await room.connect({ player: "bob" });
      await room.host.tick();
      expect(players(alice)).toEqual(["alice", "bob"]);
      expect(alice.view(Thing)).toHaveLength(MAX_VISIBLE - 2);
      expect(players(bob)).toEqual(hides ? ["bob"] : ["alice", "bob"]);
      expect(bob.view(Thing)).toHaveLength(MAX_VISIBLE - (hides ? 1 : 2));
    });
  }
});
