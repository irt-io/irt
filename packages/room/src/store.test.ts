import { defineSchema, readOp, Reader } from "@irtio/protocol";
import { describe, expect, it } from "vitest";
import { Rec } from "./entities.js";
import { decodeRoomState, encodeBase, encodeBatch } from "./store.js";

const schema = defineSchema({});
const tracker = { dirty() {} } as never;
const base = encodeBase(schema, { version: 1, tick: 1, savedAt: 1000, nextId: 2 }, new Rec(0, 0, schema.state, [], tracker), [], new Map(), [], undefined, []);

describe("presence in the room state log", () => {
  it("says who was present at the last batch", () => {
    const log = [encodeBatch(2000, 2, 2, [{ present: "alice" }, { present: "bob" }]), encodeBatch(3000, 3, 2, [{ absent: "alice" }])];
    expect(decodeRoomState(base, log).present).toEqual(["bob"]);
    expect(decodeRoomState(base, log.slice(0, 1)).present).toEqual(["alice", "bob"]);
    expect(decodeRoomState(base, []).present).toBeUndefined();
  });

  it("is skipped by a reader from before it was logged, as a change to no entity", () => {
    // How a room SDK before presence was logged reads a batch's room-scope op.
    const r = new Reader(encodeBatch(2000, 2, 2, [{ present: "alice" }, { absent: "bob" }]));
    r.f64();
    r.varint();
    r.varint();
    const read = [];
    while (r.remaining > 0) {
      expect(r.u8()).toBe(0);
      read.push(readOp(r, schema, (id) => (id === 0 ? 0 : undefined)));
    }
    expect(read).toEqual([undefined, undefined]);
  });
});
