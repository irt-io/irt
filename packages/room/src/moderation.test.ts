import { createTestHost, testRoom } from "@irtio/testing";
import type { PresenceList } from "@irtio/client";
import { describe, expect, it } from "vitest";
import { CloseCode, defineRoom, type Interest, MAX_CLOSE_REASON } from "./index.js";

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
