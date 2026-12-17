import { IrtError } from "@irtio/client";
import { SettingsError } from "@irtio/protocol";
import { RoomStoppedError, testRoom } from "@irtio/testing";
import { describe, expect, it, vi } from "vitest";
import { CallRejected, DataError, defineCalls, defineRoom, defineSchema, HandoffFailed } from "./index.js";

/** A second copy of the SDK, as a room's bundle holds beside the room host's. */
async function copy() {
  vi.resetModules();
  return {
    room: await import("./index.js"),
    client: await import("@irtio/client"),
    protocol: await import("@irtio/protocol"),
    testing: await import("@irtio/testing"),
  };
}

describe("errors", () => {
  it("are instances of their class in another copy of the SDK, both ways", async () => {
    const other = await copy();
    expect(other.room.HandoffFailed).not.toBe(HandoffFailed);
    const pairs: [object, abstract new (...args: never[]) => object][] = [
      [new other.room.HandoffFailed("limit"), HandoffFailed],
      [new HandoffFailed("limit"), other.room.HandoffFailed],
      [new other.room.DataError("E_VERSION", "stale"), DataError],
      [new DataError("E_VERSION", "stale"), other.room.DataError],
      [new other.room.CallRejected("no"), CallRejected],
      [new other.client.IrtError(4006, "gone"), IrtError],
      [new other.protocol.SettingsError("bad"), SettingsError],
      [new other.testing.RoomStoppedError("p/r", 1, "threw"), RoomStoppedError],
    ];
    for (const [error, cls] of pairs) expect(error instanceof cls, `${error.constructor.name} from the other copy`).toBe(true);
    expect(new other.room.DataError("E_VERSION", "stale") instanceof HandoffFailed).toBe(false);
    expect(new Error("plain") instanceof DataError).toBe(false);
  });

  it("keep the ordinary instanceof for subclasses", async () => {
    class OutOfCoins extends CallRejected {}
    const other = await copy();
    expect(new OutOfCoins("broke") instanceof CallRejected).toBe(true);
    expect(new OutOfCoins("broke") instanceof other.room.CallRejected).toBe(true);
    expect(new CallRejected("no") instanceof OutOfCoins).toBe(false);
  });

  it("let a room's own copy reject a call quietly and catch the runtime's HandoffFailed", async () => {
    const other = await copy();
    const errors: unknown[] = [];
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ calls: defineCalls<{ go(): string }>() }),
        calls: {
          async go(_, { room: r }) {
            try {
              await r.handoff({ players: ["ada"], to: { type: "nowhere" } });
              return "moved";
            } catch (e) {
              if (e instanceof other.room.HandoffFailed) throw new other.room.CallRejected(`no: ${e.reason}`);
              throw e;
            }
          },
        },
      }),
    );
    const spy = vi.spyOn(console, "error").mockImplementation((...a) => void errors.push(a));
    const ada = await room.connect({ player: "ada" });
    const go = ada.client.calls.go();
    go.catch(() => {});
    await room.host.tick();
    await expect(go).rejects.toThrow("no: invalid");
    spy.mockRestore();
    expect(errors).toEqual([]);
  });
});

describe("the message rate limit", () => {
  const counting = () => {
    let heard = 0;
    const def = defineRoom({
      onMessage() {
        heard++;
      },
    });
    return { def, heard: () => heard };
  };

  it("passes 80 messages a second sent in bursts that arrive early or late", async () => {
    const { def, heard } = counting();
    const room = testRoom(def);
    const alice = await room.connect({ player: "alice" });
    for (const gap of [650, 1350, 700, 1300, 650]) {
      for (let i = 0; i < 80; i++) alice.client.send(i);
      await room.host.advance(gap);
    }
    expect(alice.events.filter((e) => e.startsWith("reconnecting"))).toEqual([]);
    expect(heard()).toBe(400);
  });

  it("closes a connection with 4005 past 240 messages at once", async () => {
    const room = testRoom(counting().def);
    const alice = await room.connect({ player: "alice" });
    await room.host.advance(1000);
    for (let i = 0; i < 241; i++) alice.client.send(i);
    await room.host.advance(10);
    expect(alice.events.filter((e) => e.startsWith("reconnecting"))).toEqual(["reconnecting 4005"]);
  });
});
