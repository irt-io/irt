import { describe, expect, it } from "vitest";
import { movedUrl, resolveConnect } from "./url.js";

describe("moved", () => {
  it("dials the same room path on the region a router names", () => {
    expect(movedUrl("https://rooms.irt.io/my-game/abc", "https://usw.rooms.irt.io")).toBe(
      "https://usw.rooms.irt.io/my-game/abc",
    );
    expect(movedUrl("https://rooms.irt.io/my-game/abc", "wss://r1.usw.rooms.irt.io")).toBe(
      "https://r1.usw.rooms.irt.io/my-game/abc",
    );
  });

  it("follows only hosts under the room URL's own", () => {
    expect(movedUrl("https://rooms.irt.io/my-game/abc", "https://evil.example")).toBeUndefined();
    expect(movedUrl("https://rooms.irt.io/my-game/abc", "https://notrooms.irt.io")).toBeUndefined();
    expect(movedUrl("https://rooms.irt.io/my-game/abc", "http://usw.rooms.irt.io")).toBeUndefined();
    expect(movedUrl("https://rooms.irt.io/my-game/abc", "not a url")).toBeUndefined();
  });

  it("dials where the room resolver says, or the room URL when its host isn't a resolver", async () => {
    const answer = (body: unknown, type = "application/json") => async () =>
      new Response(JSON.stringify(body), { headers: { "content-type": type } });
    const room = "https://rooms.irt.io/my-game/abc";
    expect(await resolveConnect(room, answer({ connect: "https://usw.rooms.irt.io/my-game/abc" }))).toBe(
      "https://usw.rooms.irt.io/my-game/abc",
    );
    expect(await resolveConnect(room, answer({ connect: "https://evil.example/my-game/abc" }))).toBe(room);
    expect(await resolveConnect(room, answer("upgrade required", "text/plain"))).toBe(room);
    expect(await resolveConnect(room, async () => new Response("", { status: 426 }))).toBe(room);
    expect(await resolveConnect(room, async () => Promise.reject(new Error("offline")))).toBe(room);
  });
});
