import { defineRoom, PRESENCE_GRACE } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { describe, expect, it } from "vitest";
import type { PresenceList } from "./index.js";

function watch(presence: PresenceList): string[] {
  const events: string[] = [];
  presence.addEventListener("join", (e) => events.push(`join ${e.entry.player}`));
  presence.addEventListener("leave", (e) => events.push(`leave ${e.entry.player}`));
  presence.addEventListener("change", (e) => events.push(`change ${e.entry.player} ${e.changed.join(",")}`));
  return events;
}

describe("client presence", () => {
  it("fires join, change and leave as players come, set a status and go", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    const alice = await room.connect({ player: "alice" });
    const events = watch(alice.client.presence);
    const bob = await room.connect({ player: "bob" });
    await room.host.tick();
    bob.client.presence.setStatus({ emoji: "wave" });
    await room.host.tick(2);
    bob.drop({ reconnect: false });
    await room.host.tick();
    await room.host.advance(PRESENCE_GRACE);
    await room.host.tick();
    expect(events).toEqual(["join bob", "change bob status", "change bob connected", "leave bob"]);
    expect(alice.client.presence.get("bob")).toBeUndefined();
    expect(alice.client.presence.size).toBe(1);
  });

  it("stops calling a listener once its signal aborts", async () => {
    const room = testRoom(defineRoom({ tickRate: 20 }));
    const alice = await room.connect({ player: "alice" });
    const listening = new AbortController();
    const joined: string[] = [];
    alice.client.presence.addEventListener("join", (e) => joined.push(e.entry.player), { signal: listening.signal });
    await room.connect({ player: "bob" });
    await room.host.tick();
    listening.abort();
    await room.connect({ player: "carol" });
    await room.host.tick();
    expect(joined).toEqual(["bob"]);
  });

  it("fires leave at the next tick for a player who closed, with no grace", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    const events = watch(alice.client.presence);
    await bob.close();
    await room.host.tick();
    expect(events).toEqual(["leave bob"]);
    expect(alice.client.presence.get("bob")).toBeUndefined();
  });

  it("lists everyone already in the room when it connects, without join for them", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    const carol = await room.connect({ player: "carol" });
    expect([...carol.client.presence].map((p) => p.player).sort()).toEqual(["alice", "bob", "carol"]);
    expect(carol.client.presence.me!.player).toBe("carol");
  });

  it("fires nothing for players who stayed when the client resyncs", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}));
    const alice = await room.connect({ player: "alice" });
    await room.connect({ player: "bob" });
    const events = watch(alice.client.presence);
    alice.drop();
    await alice.reconnected();
    await room.host.tick();
    expect(events.filter((e) => !e.endsWith("alice connected"))).toEqual([]);
    expect(alice.client.presence.size).toBe(2);
  });

  it("applies its own status at once and takes the room's correction", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        onTick({ room }) {
          for (const p of room.presence) if (p.status === "rude") room.presence.set(p.player, { status: "nice" });
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const events = watch(alice.client.presence);
    alice.client.presence.setStatus("rude");
    expect(alice.client.presence.me!.status).toBe("rude");
    await room.host.tick(2);
    expect(alice.client.presence.me!.status).toBe("nice");
    expect(events).toEqual(["change alice status"]);
  });
});
