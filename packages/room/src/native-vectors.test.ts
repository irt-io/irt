import { readFileSync } from "node:fs";
import { defineSchema, encodeChange, encodeChanges, encodeClient, encodeCorrect, encodeEnter, encodeLeave, encodeOwner, entity } from "@irtio/protocol";
import { describe, expect, it } from "vitest";
import { Rec } from "./entities.js";
import { decodeRoomState, encodeBase, encodeBatch } from "./store.js";

// tests/vectors/native-entities.json holds the native room core's entity ops and room state
// byte for byte, which its Rust tests check it writes. These check that the TypeScript
// encoders write the same ops, and that decodeRoomState reads its room state as the vectors say.
const vectors = JSON.parse(readFileSync(new URL("../../../tests/vectors/native-entities.json", import.meta.url), "utf8"));

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const unhex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));
const plain = (data: unknown) => JSON.parse(JSON.stringify(data, (_, v) => (v instanceof Uint8Array ? [...v] : typeof v === "bigint" ? Number(v) : v)));

const Thing = entity(
  "thing",
  { x: "f32", y: "f32", alive: "bool", small: "u8", wide: "u16", big: "u32", neg: "i8", mid: "i16", whole: "i32", exact: "f64", name: "string", blob: "bytes", tags: "json" },
  { writable: ["x", "y", "name", "tags"] },
);
const Item = entity("item", { x: "f32", type: "u8" }, { writable: ["x"] });
const schema = defineSchema({ entities: [Thing, Item] });

const spawnValues: Record<string, unknown> = vectors.spawnValues;
const thingValues = Thing.fields.map((f) => {
  const v = spawnValues[f.name];
  return f.type === "f32" ? Math.fround(v as number) : f.type === "bytes" ? new Uint8Array(0) : v;
});
const changes = [
  { field: 0, value: 1.5 },
  { field: 10, value: "Bo" },
];

describe("the native room core's entity vectors", () => {
  it("are the ops the TypeScript encoders write", () => {
    expect(hex(encodeEnter(schema, Thing, 2, thingValues, "alice"))).toBe(vectors.enterThing);
    expect(hex(encodeChange(Thing, 2, changes))).toBe(vectors.changeThing);
    expect(hex(encodeCorrect(Thing, 2, [{ field: 0, value: Math.fround(0.1) }]))).toBe(vectors.correctThing);
    expect(hex(encodeClient({ type: "write", writes: [{ id: 2, changes: encodeChanges(Thing, changes) }] }))).toBe(vectors.write);
    const batches = [
      encodeBatch(1000, 1, 3, [{ op: encodeEnter(schema, Thing, 2, thingValues, "alice") }]),
      encodeBatch(2000, 2, 3, [{ op: encodeChange(Thing, 2, changes) }]),
      encodeBatch(3000, 3, 4, [{ op: encodeEnter(schema, Item, 3, [4, 5], "bob") }, { op: encodeOwner(2, "bob") }]),
      encodeBatch(4000, 4, 4, [{ op: encodeLeave(2) }]),
    ];
    expect(batches.map(hex)).toEqual(vectors.batches);
  });

  it("are room state that decodeRoomState reads", () => {
    expect(plain(decodeRoomState(unhex(vectors.emptyBase), vectors.batches.map(unhex)))).toMatchObject(vectors.decoded);
    expect(plain(decodeRoomState(unhex(vectors.twoOwners), []))).toMatchObject(vectors.twoOwnersDecoded);
    expect(decodeRoomState(unhex(vectors.base), []).entities.map((e) => [e.kind, e.id, e.owner])).toEqual([["item", 3, "bob"]]);
  });

  it("are room state that encodeBase writes the same entities in", () => {
    const tracker = { dirty() {} } as never;
    const shared = new Rec(0, 0, schema.state, [], tracker);
    const item = new Rec(3, schema.indexOf(Item), Item, [4, 5], tracker);
    item.owner = "bob";
    const base = encodeBase(schema, { version: 1, tick: 4, savedAt: 4000, nextId: 4 }, shared, [], new Map(), [item], undefined, []);
    expect(plain(decodeRoomState(base, []).entities)).toEqual(plain(decodeRoomState(unhex(vectors.base), []).entities));
  });
});
