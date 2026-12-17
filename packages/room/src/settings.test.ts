import { decodeServer, encodeClient, PROTOCOL_VERSION, type ServerMessage } from "@irtio/protocol";
import { testRoom, type TestRoom } from "@irtio/testing";
import { describe, expect, it } from "vitest";
import { defineRoom, defineSchema, entity } from "./index.js";
import { GUEST_LIFETIME } from "./local.js";

const Counter = entity("counter", { n: "u32" });
const counting = defineRoom({ tickRate: 20,
  schema: defineSchema({ state: Counter }),
  onMessage(_message, { room }) {
    room.state.n += 1;
  },
});

/** Says hello with `token` and returns the player and guest token of the welcome. */
async function hello(room: TestRoom<any, any, any>, token: string): Promise<{ player: string; guestToken: string; closed?: number }> {
  const sent: Uint8Array[] = [];
  let closed: number | undefined;
  const handle = room.host.parent.accept({ send: (d) => sent.push(d), close: (code) => (closed = code) });
  handle.message(encodeClient({ type: "hello", version: PROTOCOL_VERSION, project: "test", room: room.id, token, schemaHash: counting.schema!.hash }));
  await room.host.advance(100);
  for (const d of sent) {
    const m = decodeServer(d);
    if (m.type === "welcome") return { player: m.player, guestToken: m.guestToken };
  }
  return { player: "", guestToken: "", closed };
}

function claims(token: string): { sub: string; iat: number; exp: number } {
  return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));
}

describe("guests in local mode", () => {
  it("renew a guest's token for 30 days on each connect, with the same player ID", async () => {
    const room = testRoom(counting);
    const first = await hello(room, "");
    expect(first.player).toMatch(/^guest:/);
    const c = claims(first.guestToken);
    expect(c.exp - c.iat).toBe(GUEST_LIFETIME);
    await room.host.advance(5000);
    const again = await hello(room, first.guestToken);
    expect(again.player).toBe(first.player);
    expect(claims(again.guestToken).exp).toBeGreaterThan(c.exp);
  });

  it("start a new guest for an expired or forged guest token rather than refusing it", async () => {
    const room = testRoom(counting);
    const expired = room.host.parent.token("test", "guest:old", {}, -60);
    const fresh = await hello(room, expired);
    expect(fresh.player).toMatch(/^guest:/);
    expect(fresh.player).not.toBe("guest:old");
    const [h, c] = expired.split(".");
    const forged = await hello(room, `${h}.${c}.${"A".repeat(43)}`);
    expect(forged.player).not.toBe("guest:old");
  });

  it("close the older connection with 4012 when the same player connects again", async () => {
    const room = testRoom(counting);
    const first = await room.connect({ player: "alice" });
    const second = await room.connect({ player: "alice" });
    await room.host.tick(10);
    expect(first.closedWith).toBe(4012);
    expect(second.client.readyState).toBe("open");
  });
});

describe("welcomes in local mode", () => {
  it("end with the server's wall clock only for a client whose hello names protocol 11", async () => {
    const room = testRoom(counting);
    const welcomes = new Map<number, ServerMessage>();
    for (const version of [10, 11]) {
      const handle = room.host.parent.accept({ send: (d) => decodeServer(d).type === "welcome" && welcomes.set(version, decodeServer(d)), close: () => {} });
      handle.message(encodeClient({ type: "hello", version, project: "test", room: room.id, token: "", schemaHash: counting.schema!.hash }));
    }
    await room.host.advance(100);
    expect(welcomes.get(10)).not.toHaveProperty("serverTime");
    const timed = welcomes.get(11) as { serverTime?: number };
    expect(timed.serverTime).toBeGreaterThan(room.host.clock.wall() - 1000);
    expect(timed.serverTime).toBeLessThanOrEqual(room.host.clock.wall());
  });
});

describe("project settings in local mode", () => {
  it("refuse guests when the project doesn't allow them", async () => {
    const room = testRoom(counting, { settings: { players: { guests: false } } });
    await expect(room.connect()).rejects.toThrow(/the player token is invalid or expired \(the project doesn't allow guests; join with a player token\)/);
    await room.connect({ player: "alice" });
  });

  it("refuse to create rooms on connect when clients can't create rooms", async () => {
    const room = testRoom(counting, { settings: { players: { createRooms: false } } });
    await expect(room.connect({ player: "alice" })).rejects.toThrow(/the room doesn't exist/);
    await room.wake();
    await room.connect({ player: "alice" });
  });

  it("delete a room instead of hibernating it when retention is none", async () => {
    const room = testRoom(counting, { settings: { rooms: { retention: "none" } } });
    const alice = await room.connect({ player: "alice" });
    alice.send("+1");
    await room.host.tick();
    await alice.close();
    await room.host.advance(31_000);
    expect(room.status).toBe("not created");
    expect(room.host.storage.load("test", "room")).toEqual({ base: new Uint8Array(0), log: [] });
    const back = await room.connect({ player: "alice" });
    expect(back.client.state.n).toBe(0);
  });

  it("keep a room with retention none that hibernates with players connected, and delete it 30 s after they leave", async () => {
    const room = testRoom(counting, { settings: { rooms: { retention: "none" } } });
    const alice = await room.connect({ player: "alice" });
    alice.send("+1");
    await room.host.tick();
    await room.hibernate();
    await room.host.advance(10 * 60_000);
    expect(room.status).toBe("hibernated");
    const back = await room.connect({ player: "alice" });
    expect(back.client.state.n).toBe(1);
    await back.close();
    await room.host.advance(29_000);
    expect(room.status).toBe("active");
    await room.host.advance(2000);
    expect(room.status).toBe("not created");
  });

  it("delete a room with retention none an hour after it hibernates with players connected when none comes back", async () => {
    const room = testRoom(counting, { settings: { rooms: { retention: "none" } } });
    const alice = await room.connect({ player: "alice" });
    alice.send("+1");
    await room.host.tick();
    await room.hibernate();
    await room.host.advance(59 * 60_000);
    expect(room.status).toBe("hibernated");
    await room.host.advance(2 * 60_000);
    expect(room.status).toBe("not created");
  });
});
