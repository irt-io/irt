import { defineRoom, defineSchema, entity } from "@irtio/room";
import { describe, expect, it } from "vitest";
import { createTestHost } from "./index.js";

/** A two-seat game that takes itself off quick join once both seats are taken. */
const duel = defineRoom({
  schema: defineSchema({ state: entity("table", { seated: "u32" }) }),
  onJoin(conn, { room }) {
    if (room.connections.size > 2) return room.kick(conn, "the game is full");
    if (room.connections.size === 2) room.setPublic(false);
  },
  async fetch(request, { room }) {
    if (new URL(request.url).pathname === "/reopen") room.setPublic(true);
    return new Response(null, { status: 204 });
  },
});

const async = { meta: { mode: "async" }, maxPlayers: 2 };

describe("setPublic", () => {
  it("keeps quick join and the public list away from a room that took itself off, active or hibernated, until it reopens", async () => {
    const host = createTestHost(duel, { settings: { players: { quickJoin: true } } });
    const a = await host.quickJoin(async);
    await host.room(a.id).connect({ player: "ada" });
    expect((await host.quickJoin(async)).id).toBe(a.id);
    await host.room(a.id).connect({ player: "bob" });

    const carol = await host.quickJoin(async);
    expect(carol.id).not.toBe(a.id);
    expect((await host.listPublic()).map((r) => r.id)).not.toContain(a.id);

    await host.room(a.id).hibernate();
    await host.advance(10_001);
    expect((await host.quickJoin(async)).id).not.toBe(a.id);
    expect(host.storage.record("test", a.id)).toMatchObject({ public: false });

    await host.room(a.id).fetch("/reopen", { method: "POST" });
    expect((await host.listPublic()).map((r) => r.id)).toContain(a.id);
    expect((await host.quickJoin(async)).id).toBe(a.id);
  });

  it("stops new picks only: a quick join that already had the room's ID still connects, and onJoin refuses it", async () => {
    const host = createTestHost(duel, { settings: { players: { quickJoin: true } } });
    const { id } = await host.quickJoin({ maxPlayers: 3 });
    await host.room(id).connect({ player: "ada" });
    const late = await host.quickJoin({ maxPlayers: 3 });
    expect(late.id).toBe(id);
    await host.room(id).connect({ player: "bob" });
    await expect(host.room(id).connect({ player: "carol" })).rejects.toMatchObject({ code: 4006 });
  });
});
