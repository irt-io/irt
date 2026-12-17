import { createTestHost, testRoom } from "@irtio/testing";
import type { PresenceList } from "@irtio/client";
import { describe, expect, it } from "vitest";
import { CloseCode, defineRoom, type Interest, MAX_CLOSE_REASON, MAX_NETWORK_BAN } from "./index.js";
import { localNetwork, NETWORK_BANNED } from "./local.js";

const players = (c: { client: { presence: Iterable<{ player: string }> } }) => [...c.client.presence].map((p) => p.player).sort();

/** Records every player that ever shows in a client's presence. */
function everSeen(c: { client: { presence: PresenceList } }): Set<string> {
  const seen = new Set<string>();
  c.client.presence.addEventListener("join", (e) => seen.add(e.entry.player));
  return seen;
}

describe("moderation", () => {
  it("kicks with a reason the client sees, and refuses one too long for a close frame", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        onMessage(message, { room, connection: conn }) {
          room.kick(conn, message as string);
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    expect(() => room.live.kick([...room.live.connections.values()][0]!, "x".repeat(MAX_CLOSE_REASON + 1))).toThrow(/124 bytes; the limit is 123/);
    alice.send("spamming the chat");
    await room.host.tick(2);
    expect(alice.closedWith).toBe(CloseCode.Kicked);
    expect(alice.closedReason).toBe("spamming the chat");
    const again = await room.connect({ player: "alice" });
    expect(again.client.readyState).toBe("open");
  });

  it("bans a player from the room with 4014, before onJoin and presence, until unbanned", async () => {
    const joined: string[] = [];
    const room = testRoom(
      defineRoom({ tickRate: 20,
        onJoin(conn) {
          joined.push(conn.player);
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const seen = everSeen(alice);
    const bob = await room.connect({ player: "bob" });
    room.live.ban("bob", { reason: "griefing" });
    await room.host.tick(2);
    expect([bob.closedWith, bob.closedReason]).toEqual([CloseCode.RoomBanned, "griefing"]);
    await room.host.advance(15_000);
    await room.host.tick();
    seen.clear();

    await expect(room.connect({ player: "bob" })).rejects.toThrow("the player is banned from this room (griefing)");
    await room.host.tick(2);
    expect(joined).toEqual(["alice", "bob"]);
    expect(seen.has("bob")).toBe(false);
    expect(players(alice)).toEqual(["alice"]);
    expect(room.live.bans()).toEqual([{ player: "bob", reason: "griefing", expiresAt: null }]);

    expect(room.live.unban("bob")).toBe(true);
    expect(room.live.unban("bob")).toBe(false);
    expect((await room.connect({ player: "bob" })).client.readyState).toBe("open");
  });

  it("lifts a ban at its expiry", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    await room.connect({ player: "alice" });
    room.live.ban("bob", { expiresAt: room.live.now() + 60_000 });
    await expect(room.connect({ player: "bob" })).rejects.toThrow(/banned from this room/);
    await room.host.advance(60_000);
    expect(room.live.unban("bob")).toBe(false);
    expect(room.live.bans()).toEqual([]);
    expect((await room.connect({ player: "bob" })).client.readyState).toBe("open");
  });

  it("gives each connection its network: one for an address or a /64, the same from run to run", async () => {
    const networks: (string | undefined)[] = [];
    const room = testRoom(
      defineRoom({ tickRate: 20,
        onJoin(conn) {
          networks.push(conn.network);
        },
      }),
    );
    await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    await room.connect({ player: "carol", address: "2001:db8:1:2::1" });
    await room.connect({ player: "dan", address: "2001:db8:1:2:ffff::9" });
    await room.connect({ player: "erin", address: "2001:db8:1:3::1" });
    await room.connect({ player: "fay", address: "::ffff:127.0.0.1" });
    expect(networks[0]).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(networks[1]).toBe(networks[0]);
    expect(networks[2]).not.toBe(networks[0]);
    expect(networks[3]).toBe(networks[2]);
    expect(networks[4]).not.toBe(networks[2]);
    expect(networks[5]).toBe(networks[0]);
    expect(networks[0]).toBe(localNetwork("127.0.0.1"));
  });

  it("bans a player's network from the room for a time, whatever player ID it comes back with", async () => {
    const room = testRoom(defineRoom({ tickRate: 20 }));
    const cheat = await room.connect({});
    const bystander = await room.connect({ player: "bob" });
    const cheater = [...room.live.connections.values()].find((c) => c.player !== "bob")!.player;
    const until = room.live.now() + 60_000;
    room.live.ban(cheater, { reason: "aimbot", for: 60_000, network: true });
    await room.host.tick(2);
    expect([cheat.closedWith, cheat.closedReason]).toEqual([CloseCode.RoomBanned, "aimbot"]);
    expect(bystander.client.readyState).toBe("open");
    expect(room.live.bans()).toEqual([{ player: cheater, reason: "aimbot", expiresAt: until }]);

    await expect(room.connect({})).rejects.toThrow(NETWORK_BANNED);
    await expect(room.connect({ player: "carol" })).rejects.toThrow(NETWORK_BANNED);
    expect((await room.connect({ player: "dan", address: "192.0.2.7" })).client.readyState).toBe("open");

    await room.host.advance(60_000);
    expect((await room.connect({})).client.readyState).toBe("open");
  });

  it("lifts a network ban with the player's unban", async () => {
    const room = testRoom(defineRoom({ tickRate: 20 }));
    await room.connect({ player: "alice", address: "192.0.2.7" });
    room.live.ban("alice", { expiresAt: room.live.now() + 3600_000, network: true });
    await room.host.tick(2);
    await expect(room.connect({ player: "bob", address: "192.0.2.7" })).rejects.toThrow(NETWORK_BANNED);
    expect(room.live.unban("alice")).toBe(true);
    expect((await room.connect({ player: "bob", address: "192.0.2.7" })).client.readyState).toBe("open");
  });

  it("lifts a network ban that outlasts the player's ban, and moves its end with another network ban", async () => {
    const room = testRoom(defineRoom({ tickRate: 20 }));
    await room.connect({ player: "alice", address: "192.0.2.7" });
    room.live.ban("alice", { for: 3600_000, network: true });
    room.live.ban("alice", { for: 600_000 });
    await room.host.advance(600_000);
    await room.wake();
    expect(room.live.bans()).toEqual([]);
    await expect(room.connect({ player: "bob", address: "192.0.2.7" })).rejects.toThrow(NETWORK_BANNED);
    expect(room.live.unban("alice")).toBe(false);
    expect((await room.connect({ player: "bob", address: "192.0.2.7" })).client.readyState).toBe("open");

    await room.connect({ player: "carol", address: "192.0.2.8" });
    room.live.ban("carol", { for: 60_000, network: true });
    room.live.ban("carol", { for: 3600_000, network: true });
    await room.host.advance(120_000);
    await expect(room.connect({ player: "dan", address: "192.0.2.8" })).rejects.toThrow(NETWORK_BANNED);
  });

  it("leaves a room that banned a network out of quick join for clients from it", async () => {
    const host = createTestHost(defineRoom({ tickRate: 20 }), { settings: { players: { quickJoin: true } } });
    const { id } = await host.quickJoin({ address: "192.0.2.7" });
    const room = host.room(id);
    await room.connect({ player: "alice", address: "192.0.2.7" });
    room.live.ban("alice", { for: 60_000, network: true });
    expect((await host.quickJoin({ address: "192.0.2.8" })).id).toBe(id);
    expect((await host.quickJoin({ address: "192.0.2.7" })).id).not.toBe(id);
  });

  it("bans only the player when they aren't connected, and refuses a network ban without a short expiry", async () => {
    const room = testRoom(defineRoom({ tickRate: 20 }));
    await room.connect({ player: "alice" });
    room.live.ban("bob", { for: 60_000, network: true });
    expect((await room.connect({ player: "carol" })).client.readyState).toBe("open");
    expect(() => room.live.ban("bob", { network: true })).toThrow(/at most 259200000 ms/);
    expect(() => room.live.ban("bob", { for: MAX_NETWORK_BAN + 1, network: true })).toThrow(/at most 259200000 ms/);
    expect(() => room.live.ban("bob", { for: 1000, expiresAt: room.live.now() + 1000 })).toThrow("room.ban takes expiresAt or for, not both");
    expect(() => room.live.ban("bob", { for: 0 })).toThrow(/for is 0/);
    expect(() => room.live.ban("bob", { for: 1000, network: "yes" as unknown as boolean })).toThrow(/network is "yes"/);
    room.live.ban("bob", { for: MAX_NETWORK_BAN, network: true });
  });

  it("keeps bans in room state across hibernation, writing old-format state while there are none", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    const alice = await room.connect({ player: "alice" });
    await room.host.advance(31_000);
    expect(room.host.storage.load("test", "room").base[0]).toBe(2);
    room.live.ban("bob", { reason: "cheating" });
    await room.host.tick();
    await alice.close();
    await room.hibernate();
    expect(room.host.storage.load("test", "room").base[0]).toBe(3);
    expect(room.stored().bans).toEqual([{ player: "bob", reason: "cheating", expiresAt: null }]);
    await expect(room.connect({ player: "bob" })).rejects.toThrow("the player is banned from this room (cheating)");
    expect(room.live.bans()).toHaveLength(1);
  });

  it("keeps bans through a migration that returns a fresh object", async () => {
    const old = createTestHost(defineRoom({ tickRate: 20,}));
    await old.room("r").wake();
    old.room("r").live.ban("bob", { reason: "cheating" });
    await old.room("r").hibernate();
    const next = createTestHost(
      defineRoom({ tickRate: 20,
        version: 2,
        migrations: { 2: (data) => ({ version: data.version, tick: data.tick, savedAt: data.savedAt, nextId: data.nextId, state: {}, private: {}, privateSeen: {}, entities: [], stepper: undefined }) },
      }),
    );
    const { base, log } = old.storage.load("test", "r");
    next.storage.writeRecord("test", "r", old.storage.record("test", "r")!);
    next.storage.writeBase("test", "r", base);
    for (const batch of log) next.storage.append("test", "r", batch);
    const room = next.room("r");
    await room.wake();
    expect(room.live.bans()).toEqual([{ player: "bob", reason: "cheating", expiresAt: null }]);
    await expect(room.connect({ player: "bob" })).rejects.toThrow(/banned from this room/);
  });

  it("never shows a join that onJoin refuses in presence, for a new player or one rejoining", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        onJoin(conn, { room }) {
          if ((conn.meta as { refuse?: boolean } | null)?.refuse) room.kick(conn, "no");
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const seen = everSeen(alice);
    await expect(room.connect({ player: "mallory", meta: { refuse: true } })).rejects.toThrow("the room kicked this connection (no)");
    await room.host.tick(3);
    expect(seen.has("mallory")).toBe(false);
    expect(room.live.presence.get("mallory")).toBeUndefined();

    const bob = await room.connect({ player: "bob" });
    bob.drop({ reconnect: false });
    await room.host.tick();
    await expect(room.connect({ player: "bob", meta: { refuse: true } })).rejects.toThrow(/kicked/);
    await room.host.tick();
    expect(alice.client.presence.get("bob")!.connected).toBe(false);
  });

  for (const interest of [undefined, { keysOf: () => ["all"], subscriptionsOf: () => ["all"] } satisfies Interest]) {
    it(`hides presence entries seesPresence turns down, ${interest ? "with" : "without"} interest`, async () => {
      const blocked = new Map<string, string>([["alice", "bob"]]);
      const room = testRoom(
        defineRoom({ tickRate: 20,
          interest,
          seesPresence: (viewer, entry) => blocked.get(viewer.player) !== entry.player,
        }),
      );
      const alice = await room.connect({ player: "alice" });
      const bob = await room.connect({ player: "bob" });
      const carol = await room.connect({ player: "carol" });
      await room.host.tick();
      expect(players(alice)).toEqual(["alice", "carol"]);
      expect(players(bob)).toEqual(["alice", "bob", "carol"]);
      blocked.delete("alice");
      blocked.set("carol", "alice");
      await room.host.tick();
      expect(players(alice)).toEqual(["alice", "bob", "carol"]);
      expect(players(carol)).toEqual(["bob", "carol"]);
      room.live.presence.set("bob", { status: "away" });
      await room.host.tick();
      expect(alice.client.presence.get("bob")!.status).toBe("away");
    });
  }
});
