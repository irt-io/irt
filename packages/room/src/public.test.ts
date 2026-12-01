import { TestClock } from "@irtio/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeFrame, encodeFrame, type HostFrame, ROOM_HOST_VERSION } from "./frames.js";
import { RoomHost } from "./host.js";
import { defineRoom, defineSchema, entity } from "./index.js";

const addr = { project: "p", id: "r", generation: 1 };

let thrown: unknown;

const closing = defineRoom({
  schema: defineSchema({ state: entity("table", { seats: "u32" }) }),
  onCreate({ room }) {
    room.setPublic(false);
    try {
      room.setPublic("no" as unknown as boolean);
    } catch (e) {
      thrown = e;
    }
  },
});

function start(version: number): HostFrame[] {
  const out: HostFrame[] = [];
  const host = new RoomHost({ default: closing }, (f) => out.push(f), new TestClock(0));
  host.handle({ type: "parent-hello", version });
  host.handle({ type: "start-room", room: addr, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
  return out;
}

describe("setPublic", () => {
  afterEach(() => vi.restoreAllMocks());

  it("tells the parent, and throws for anything but a boolean", () => {
    thrown = undefined;
    const out = start(ROOM_HOST_VERSION);
    expect(out.filter((f) => f.type === "public")).toEqual([{ type: "public", room: addr, public: false }]);
    expect(thrown).toBeInstanceOf(TypeError);
  });

  it("round-trips its frame", () => {
    for (const f of [true, false].map((p): HostFrame => ({ type: "public", room: addr, public: p }))) {
      expect(decodeFrame(encodeFrame(f).subarray(4))).toEqual(f);
    }
  });
});
