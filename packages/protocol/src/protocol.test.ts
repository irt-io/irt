import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  fnv1a64,
  hashHex,
  applyPatches,
  CloseCode,
  coerce,
  defineSchema,
  reconnectAfter,
  decodeClient,
  defaultValue,
  MAX_JSON_FIELD,
  MAX_STRING_FIELD,
  string,
  type ValuesOf,
  decodePart,
  decodeServer,
  encodeChange,
  FLAG_ENTITY,
  FLAG_FROM,
  FLAG_JSON,
  FLAG_TO,
  FLAG_VIEW,
  encodeChanges,
  encodeClient,
  encodeCorrect,
  encodeEnter,
  encodeEvent,
  encodeHeld,
  encodeLeave,
  encodeOwner,
  encodeServer,
  encodedSize,
  entity,
  json,
  type Quat,
  kindRules,
  manifestKinds,
  PRESENCE,
  MAX_PART,
  PART_END,
  PART_RESET,
  opsOffset,
  packParts,
  PROTOCOL_VERSION,
  ProtocolError,
  Reader,
  Schema,
  nativeSchema,
  Writer,
} from "./index.js";

const Shared = entity("shared", { round: "u16" });
const Private = entity("private", { hand: "json" });
const Player = entity("player", { x: "f32", hp: "u8", name: "string" });
const Chunk = entity("chunk", { cx: "i32", blocks: "bytes" });
const schema = new Schema(Shared, Private, [Player, Chunk]);

describe("varint", () => {
  it("round-trips values up to 2^53", () => {
    for (const v of [0, 1, 127, 128, 300, 2 ** 32, Number.MAX_SAFE_INTEGER]) {
      expect(new Reader(new Writer().varint(v).finish()).varint()).toBe(v);
    }
  });

  it("keeps values written while the buffer grows", () => {
    const w = new Writer(4);
    for (let i = 0; i < 100; i++) w.u32(i).f64(i / 2);
    const r = new Reader(w.finish());
    for (let i = 0; i < 100; i++) expect([r.u32(), r.f64()]).toEqual([i, i / 2]);
  });

  it("rejects truncated input", () => {
    expect(() => new Reader(new Uint8Array([0x80])).varint()).toThrow(ProtocolError);
  });
});

describe("schema hashes", () => {
  const vectors = JSON.parse(readFileSync(new URL("../../../tests/vectors/schema-hash.json", import.meta.url), "utf8")) as { vectors: { describe: string; hash: string; legacy: string }[] };

  it("are FNV-1a 64 of the description, as the shared vectors say", () => {
    for (const v of vectors.vectors) expect(hashHex(fnv1a64(v.describe))).toBe(v.hash);
  });

  it("describe a schema as the vectors do", () => {
    expect(hashHex(defineSchema({}).hash)).toBe(vectors.vectors[0]!.hash);
    const ship = entity("ship", { x: "f32", y: "f32", hp: "u8", tag: "string" }, { writable: ["x", "y"] });
    expect(hashHex(defineSchema({ entities: [ship] }).hash)).toBe(vectors.vectors[1]!.hash);
  });

  it("go in hello as 64 bits", () => {
    const hello = { type: "hello", version: 10, project: "p", room: "r1", token: "", schemaHash: 0x0123456789abcdefn } as const;
    expect(decodeClient(encodeClient(hello))).toEqual(hello);
  });
});

describe("client messages", () => {
  it("round-trip hello and inputs", () => {
    const hello = { type: "hello", version: PROTOCOL_VERSION, project: "p", room: "r1", token: "", schemaHash: schema.hash } as const;
    expect(decodeClient(encodeClient(hello))).toEqual(hello);
    const input = { type: "input", inputs: [{ seq: 9, tick: 100, view: 96, reckon: 0, payload: new Uint8Array([1, 2]) }] } as const;
    expect(decodeClient(encodeClient(input))).toEqual(input);
  });

  it("round-trip inputs' view ticks and reckon fractions to 1/256 of a tick", () => {
    const input = {
      type: "input",
      inputs: [
        { seq: 9, tick: 100, view: 96 + 255 / 256, reckon: 255 / 256, payload: new Uint8Array([1, 2]) },
        { seq: 10, tick: 101, view: 96.5, reckon: 0.25, payload: new Uint8Array() },
        { seq: 11, tick: 102, view: 0, reckon: 0, payload: new Uint8Array([3]) },
      ],
    } as const;
    expect(decodeClient(encodeClient(input))).toEqual(input);
    const [decoded] = (decodeClient(encodeClient({ type: "input", inputs: [{ seq: 1, tick: 5, view: 3.999999, reckon: 0.1, payload: new Uint8Array() }] })) as { inputs: { view: number; reckon: number }[] }).inputs;
    expect(decoded).toMatchObject({ view: 3 + 255 / 256, reckon: 25 / 256 });
  });

  it("round-trip a hello's room type, always writing the generation before it", () => {
    const base = { type: "hello", version: PROTOCOL_VERSION, project: "p", room: "r1", token: "", schemaHash: schema.hash } as const;
    const typed = encodeClient({ ...base, roomType: "match" });
    expect(decodeClient(typed)).toEqual({ ...base, resume: 0, roomType: "match" });
    expect(typed.length).toBe(encodeClient({ ...base, resume: 0 }).length + 1 + "match".length + 1);
    expect(decodeClient(encodeClient({ ...base, resume: 7, roomType: "lobby" }))).toEqual({ ...base, resume: 7, roomType: "lobby" });
    expect(encodeClient({ ...base, roomType: "" })).toEqual(encodeClient(base));
    expect(decodeClient(encodeClient({ ...base, resume: 4 }))).toEqual({ ...base, resume: 4 });
  });

  // The arena shooter's input, as JSON and as an input kind: a move, an aim angle and two triggers.
  const ShooterInput = entity("input", { mx: "i8", my: "i8", aim: "f32", fire: "bool", rocket: "bool" });
  const repeated = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ seq: 5000 + i, tick: 100_000 + i, view: 99_995 + i, reckon: 0, input: { mx: 1, my: -1, aim: 0.12345678901234567 + i, fire: true, rocket: false } }));

  it("round-trip typed inputs, with view ticks that go back as well as forward", () => {
    const inputs = [
      { seq: 9, tick: 100, view: 96, reckon: 0, values: [1, 0, Math.fround(0.5), true, false] },
      { seq: 10, tick: 101, view: 95, reckon: 0, values: [-1, 1, Math.fround(-2.25), false, true] },
      { seq: 11, tick: 104, view: 99, reckon: 0, values: [0, 0, 0, false, false] },
    ];
    const m = { type: "typedInput", inputs } as const;
    expect(decodeClient(encodeClient(m, ShooterInput), ShooterInput)).toEqual(m);
    expect(() => decodeClient(encodeClient(m, ShooterInput))).toThrow(/declares no input kind/);
    expect(() => encodeClient({ type: "typedInput", inputs: [inputs[1]!, inputs[0]!] }, ShooterInput)).toThrow(/consecutive/);
  });

  it("round-trip typed inputs' view tick fractions as their whole ticks rise and fall", () => {
    const inputs = [
      { seq: 9, tick: 100, view: 96 + 255 / 256, reckon: 0.5, values: [1, 0, 0, true, false] },
      { seq: 10, tick: 101, view: 96.25, reckon: 255 / 256, values: [1, 0, 0, true, false] },
      { seq: 11, tick: 102, view: 95 + 255 / 256, reckon: 0, values: [1, 0, 0, true, false] },
      { seq: 12, tick: 103, view: 98, reckon: 1 / 256, values: [1, 0, 0, true, false] },
      { seq: 13, tick: 104, view: 97.5, reckon: 0, values: [1, 0, 0, true, false] },
    ];
    const m = { type: "typedInput", inputs } as const;
    expect(decodeClient(encodeClient(m, ShooterInput), ShooterInput)).toEqual(m);
  });

  it("send four repeated inputs in under a fifth of the bytes as typed inputs", () => {
    const encoder = new TextEncoder();
    const json = encodeClient({
      type: "input",
      inputs: repeated(4).map((i) => ({ seq: i.seq, tick: i.tick, view: i.view, reckon: i.reckon, payload: encoder.encode(JSON.stringify(i.input)) })),
    });
    const typed = encodeClient(
      {
        type: "typedInput",
        inputs: repeated(4).map((i) => ({ seq: i.seq, tick: i.tick, view: i.view, reckon: i.reckon, values: ShooterInput.fields.map((f) => coerce(f.type, (i.input as Record<string, unknown>)[f.name], f.name)) })),
      },
      ShooterInput,
    );
    expect(json.length).toBe(319);
    expect(typed.length).toBe(56);
  });

  it("hash a schema without an input kind as before, and one with it differently", () => {
    const Runner = entity("runner", { x: "f32" });
    // The hash this schema had before schemas could declare an input kind, so builds keep theirs.
    expect(defineSchema({ entities: [Runner] }).hash).toBe(0xe37e04458969aaa4n);
    expect(defineSchema({ entities: [Runner], input: ShooterInput }).hash).not.toBe(defineSchema({ entities: [Runner] }).hash);
    expect(() => defineSchema({ input: entity("input", { x: "f32" }, { writable: ["x"] }) })).toThrow(/can't have writable or restricted fields/);
  });

  it("round-trip welcome and ack", () => {
    const welcome = { type: "welcome", connection: 3, player: "guest:x", guestToken: "t", generation: 7, tickRate: 30, tick: 5, version: 6 } as const;
    expect(decodeServer(encodeServer(welcome))).toEqual(welcome);
    expect(decodeServer(encodeServer({ type: "ack", tick: 4, seq: 2 }))).toEqual({ type: "ack", tick: 4, seq: 2 });
  });

  it("ends a welcome with the server time only when it has one", () => {
    const old = { type: "welcome", connection: 3, player: "p", guestToken: "", generation: 7, tickRate: 30, tick: 0, version: 10 } as const;
    const timed = { ...old, version: 11, serverTime: 1_765_000_000_123.5 };
    expect(encodeServer(timed).length).toBe(encodeServer(old).length + 8);
    expect(decodeServer(encodeServer(timed))).toEqual(timed);
    expect(decodeServer(encodeServer(old))).not.toHaveProperty("serverTime");
  });

  it("rejects unknown types and trailing bytes", () => {
    expect(() => decodeClient(new Uint8Array([99]))).toThrow(ProtocolError);
    const ping = encodeClient({ type: "ping", clientTime: 1, rtt: 0 });
    expect(() => decodeClient(new Uint8Array([...ping, 0]))).toThrow(ProtocolError);
  });
});

describe("client protocol 10", () => {
  const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

  it("names an entity on a message after the view tick, as the native room core reads it", () => {
    const m = { type: "message", flags: FLAG_JSON, view: 150.5, entity: 42, payload: new TextEncoder().encode("{}") } as const;
    expect(hex(encodeClient(m))).toBe("020d9601802a7b7d");
    expect(decodeClient(encodeClient(m))).toEqual(m);
    expect(() => encodeClient({ type: "message", flags: 0, to: ["a"], entity: 1, payload: new Uint8Array() })).toThrow(/not both/);
    expect(() => decodeClient(Uint8Array.from([2, FLAG_ENTITY | FLAG_TO, 42, 1, 1, 97]))).toThrow(ProtocolError);
  });

  it("names an entity message's sender and entity on the room's message", () => {
    const m = { type: "unreliable", flags: 0, from: "bob", entity: 300, payload: Uint8Array.from([1]) } as const;
    expect(hex(encodeServer(m))).toBe("030a03626f62ac0201");
    expect(decodeServer(encodeServer(m))).toEqual(m);
  });

  it("ends a write with its sequence and update numbers, each read only when bytes remain", () => {
    const writes = [{ id: 2, changes: Uint8Array.from([0]) }];
    expect(decodeClient(encodeClient({ type: "write", writes, seq: 7, update: 42 }))).toEqual({ type: "write", writes, seq: 7, update: 42 });
    expect(decodeClient(encodeClient({ type: "write", writes, seq: 7 }))).toEqual({ type: "write", writes, seq: 7 });
    expect(hex(encodeClient({ type: "write", writes, seq: 7, update: 42 }))).toBe("060102010007" + "2a");
  });
});

describe("state updates", () => {
  it("round-trip an event with its kind's index and fields", () => {
    const Hit = entity("hit", { x: "f32", target: "u32" });
    const Landed = entity("landed", { speed: "f32" });
    const withEvents = defineSchema({ entities: [Player], events: [Landed, Hit] });
    const [part] = packParts(4, 4, 1, false, [encodeEvent(withEvents, Hit, [1.5, 7])]);
    expect(decodePart(part!, withEvents, () => undefined).ops).toEqual([{ op: "event", event: 1, values: [1.5, 7] }]);
    expect(() => encodeEvent(schema, Hit, [0, 0])).toThrow(/isn't one of this room's schema's events/);
  });

  it("hash a schema's events, and refuse event kinds with entity-only fields", () => {
    const Runner = entity("runner", { x: "f32" });
    const Shot = entity("shot", { x: "f32" });
    expect(defineSchema({ entities: [Runner], events: [] }).hash).toBe(defineSchema({ entities: [Runner] }).hash);
    expect(defineSchema({ entities: [Runner], events: [Shot] }).hash).not.toBe(defineSchema({ entities: [Runner] }).hash);
    expect(() => defineSchema({ events: [entity("shot", { x: "f32" }, { writable: ["x"] })] })).toThrow(/event kind, which is never an entity/);
    expect(() => defineSchema({ events: [Shot, entity("shot", { y: "f32" })] })).toThrow(/declared twice/);
  });

  it("round-trip a player's held input fields, and a player who holds none", () => {
    const Move = entity("move", { dx: "f32", jump: "bool", aim: "angle" });
    const holding = defineSchema({ entities: [Player], input: Move, held: ["aim", "dx"] });
    const [part] = packParts(4, 4, 1, false, [encodeHeld(holding, "bob", [1.5, -0.5]), encodeHeld(holding, "ana", undefined)]);
    expect(decodePart(part!, holding, () => undefined).ops).toEqual([
      { op: "held", player: "bob", values: [1.5, -0.5] },
      { op: "held", player: "ana", values: undefined },
    ]);
    expect(holding.held).toEqual([2, 0]);
  });

  it("hash a schema's held fields, and refuse ones its input kind doesn't have", () => {
    const Move = entity("move", { dx: "f32", jump: "bool" });
    const plain = defineSchema({ entities: [Player], input: Move });
    expect(defineSchema({ entities: [Player], input: Move, held: [] }).hash).toBe(plain.hash);
    expect(defineSchema({ entities: [Player], input: Move, held: ["dx"] }).hash).not.toBe(plain.hash);
    expect(defineSchema({ entities: [Player], input: Move, held: ["dx"] }).hash).not.toBe(defineSchema({ entities: [Player], input: Move, held: ["jump"] }).hash);
    expect(() => defineSchema({ entities: [Player], held: ["dx"] })).toThrow(/needs an input kind/);
    expect(() => defineSchema({ entities: [Player], input: Move, held: ["dy"] })).toThrow(/dy isn't a field of move/);
    expect(() => defineSchema({ entities: [Player], input: Move, held: ["dx", "dx"] })).toThrow(/names a field twice/);
  });

  it("refuses an option it doesn't know, naming the ones it does", () => {
    // A JavaScript schema module, which no type check sees
    const misspelt: Parameters<typeof defineSchema>[0] = JSON.parse('{ "entites": [] }');
    expect(() => defineSchema(misspelt)).toThrow("defineSchema has no option entites; its options are state, private, entities, calls, input, events and held");
  });

  it("names the SDK version that made a schema", () => {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(defineSchema({ entities: [Player] }).sdk).toBe(version);
  });

  it("decodes enter, change and leave in one part", () => {
    const ops = [
      encodeEnter(schema, Player, 2, [1.5, 100, "ana"]),
      encodeChange(Player, 2, [{ field: 1, value: 90 }]),
      encodeLeave(2),
    ];
    const [part] = packParts(10, 10, 3, true, ops);
    const decoded = decodePart(part!, schema, () => undefined);
    expect(decoded.flags).toBe(PART_END | PART_RESET);
    expect(decoded.tick).toBe(10);
    expect(decoded.generation).toBe(3);
    expect(decoded.ops).toEqual([
      { op: "enter", kind: 2, id: 2, owner: "", values: [1.5, 100, "ana"] },
      { op: "change", id: 2, changes: [{ field: 1, value: 90 }] },
      { op: "leave", id: 2 },
    ]);
  });

  it("carries an update number apart from the tick", () => {
    const [part] = packParts(12, 10, 3, false, [encodeLeave(2)]);
    const decoded = decodePart(part!, schema, () => undefined);
    expect(decoded).toMatchObject({ update: 12, tick: 10, generation: 3 });
    expect(opsOffset(part!)).toBe(4);
  });

  it("carries owners on enter and owner ops, and corrections in the change format", () => {
    const ops = [encodeEnter(schema, Player, 2, [1.5, 100, "ana"], "ana"), encodeOwner(2, ""), encodeCorrect(Player, 2, [{ field: 0, value: 3 }])];
    const [part] = packParts(4, 4, 1, false, ops);
    expect(decodePart(part!, schema, () => undefined).ops).toEqual([
      { op: "enter", kind: 2, id: 2, owner: "ana", values: [1.5, 100, "ana"] },
      { op: "owner", id: 2, owner: "" },
      { op: "correct", id: 2, changes: [{ field: 0, value: 3 }] },
    ]);
  });

  it("round-trips calls, replies and errors", () => {
    const call = { type: "call", id: 3, name: "buy", flags: 1, payload: new Uint8Array([123, 125]) } as const;
    expect(decodeClient(encodeClient(call))).toEqual(call);
    for (const view of [96, 96 + 255 / 256, 1000.5]) {
      const viewed = { ...call, view };
      const bytes = encodeClient(viewed);
      expect(bytes[1 + 1 + 1 + "buy".length]).toBe(1 | FLAG_VIEW);
      expect(decodeClient(bytes)).toEqual(viewed);
    }
    const reply = { type: "reply", id: 3, flags: 0, payload: new Uint8Array([9]) } as const;
    expect(decodeServer(encodeServer(reply))).toEqual(reply);
    const error = { type: "error", id: 3, message: "no" } as const;
    expect(decodeServer(encodeServer(error))).toEqual(error);
  });

  it("round-trips relay messages with recipients and senders", () => {
    const payload = new Uint8Array([123, 125]);
    const to = { type: "message", flags: FLAG_JSON, to: ["ana", "bo"], payload } as const;
    const bytes = encodeClient(to);
    expect(bytes[1]).toBe(FLAG_JSON | FLAG_TO);
    expect(decodeClient(bytes)).toEqual(to);
    const plain = { type: "unreliable", flags: 0, payload } as const;
    expect(decodeClient(encodeClient(plain))).toEqual(plain);
    const from = { type: "unreliable", flags: FLAG_JSON, from: "ana", payload } as const;
    expect(encodeServer(from)[1]).toBe(FLAG_JSON | FLAG_FROM);
    expect(decodeServer(encodeServer(from))).toEqual(from);
    const api = { type: "message", flags: 0, from: "", payload } as const;
    expect(decodeServer(encodeServer(api))).toEqual(api);
    expect(decodeServer(encodeServer({ type: "message", flags: 0, payload }))).toEqual({ type: "message", flags: 0, payload });
  });

  it("round-trips messages with view ticks, with and without recipients", () => {
    const payload = new Uint8Array([123, 125]);
    for (const view of [0, 96, 96 + 255 / 256, 70_000.125]) {
      for (const type of ["message", "unreliable"] as const) {
        const plain = { type, flags: FLAG_JSON, view, payload } as const;
        const bytes = encodeClient(plain);
        expect(bytes[1]).toBe(FLAG_JSON | FLAG_VIEW);
        expect(decodeClient(bytes)).toEqual(plain);
        const to = { type, flags: 0, view, to: ["ana", "bo"], payload } as const;
        expect(encodeClient(to)[1]).toBe(FLAG_TO | FLAG_VIEW);
        expect(decodeClient(encodeClient(to))).toEqual(to);
      }
    }
    expect(decodeClient(encodeClient({ type: "message", flags: FLAG_VIEW, payload }))).toEqual({ type: "message", flags: 0, payload });
  });

  it("rejects a message to more than 16 players or to none", () => {
    const names = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);
    expect(decodeClient(encodeClient({ type: "message", flags: 0, to: names(16), payload: new Uint8Array() }))).toMatchObject({ to: names(16) });
    expect(() => decodeClient(encodeClient({ type: "message", flags: 0, to: names(17), payload: new Uint8Array() }))).toThrow(/limit is 16/);
    expect(() => decodeClient(encodeClient({ type: "unreliable", flags: 0, to: [], payload: new Uint8Array() }))).toThrow(ProtocolError);
  });

  it("round-trips a handoff and a lobby's state", () => {
    for (const m of [
      { type: "handoff", room: "r9", roomType: "match", stay: true },
      { type: "handoff", room: "r9", roomType: "", stay: false },
    ] as const) {
      expect(decodeServer(encodeServer(m))).toEqual(m);
    }
    expect(encodeServer({ type: "handoff", room: "a", roomType: "", stay: true })).toEqual(new Uint8Array([12, 1, 97, 0, 1]));
    const lobby = { phase: "countdown", ready: ["ada", "bot:1"], startsAt: 1762500000000, min: 2, max: 4, failed: null } as const;
    const bytes = encodeServer({ type: "lobby", lobby });
    expect(bytes[0]).toBe(14);
    expect(decodeServer(bytes)).toEqual({ type: "lobby", lobby });
  });

  it("encodes moved with the address to reconnect to", () => {
    const m = { type: "moved" as const, connect: "https://usw.rooms.irt.io" };
    const bytes = encodeServer(m);
    expect(bytes[0]).toBe(16);
    expect(decodeServer(bytes)).toEqual(m);
  });

  it("encodes sleeping as its type byte alone", () => {
    expect(encodeServer({ type: "sleeping" })).toEqual(new Uint8Array([15]));
    expect(decodeServer(new Uint8Array([15]))).toEqual({ type: "sleeping" });
    expect(() => decodeServer(new Uint8Array([15, 0]))).toThrow();
  });

  it("refuses a lobby message that isn't a lobby's state", () => {
    const raw = (json: string) => {
      const body = new TextEncoder().encode(json);
      return new Uint8Array([14, body.length, ...body]);
    };
    expect(() => decodeServer(raw("{"))).toThrow("isn't JSON");
    expect(() => decodeServer(raw('{"phase":"waiting"}'))).toThrow("without phase");
    expect(decodeServer(raw('{"phase":"waiting","ready":[],"min":1,"max":2}'))).toEqual({
      type: "lobby",
      lobby: { phase: "waiting", ready: [], startsAt: null, min: 1, max: 2, failed: null },
    });
  });

  it("round-trips the leader, empty for none", () => {
    for (const player of ["ana", ""]) expect(decodeServer(encodeServer({ type: "leader", player }))).toEqual({ type: "leader", player });
    expect(encodeServer({ type: "leader", player: "" })[0]).toBe(13);
  });

  it("round-trips owner writes, numbered from protocol 9 and not before, and the room's wrote", () => {
    const write = { type: "write", writes: [{ id: 7, changes: encodeChanges(Player, [{ field: 0, value: 2 }]) }] } as const;
    expect(decodeClient(encodeClient(write))).toEqual(write);
    expect(decodeClient(encodeClient({ ...write, seq: 300 }))).toEqual({ ...write, seq: 300 });
    expect(encodeClient({ ...write, seq: 300 }).length).toBe(encodeClient(write).length + 2);
    expect(decodeServer(encodeServer({ type: "wrote", seq: 300 }))).toEqual({ type: "wrote", seq: 300 });
    expect(encodeServer({ type: "wrote", seq: 1 })[0]).toBe(17);
  });

  it("skips changes to entities the client doesn't hold", () => {
    const [part] = packParts(1, 1, 1, false, [encodeChange(Player, 9, [{ field: 0, value: 2 }])]);
    expect(decodePart(part!, schema, () => undefined).ops).toEqual([]);
  });

  it("splits large updates into parts and marks only the last", () => {
    const chunk = new Uint8Array(40 * 1024);
    const ops = [0, 1, 2].map((i) => encodeEnter(schema, Chunk, 10 + i, [i, chunk]));
    const parts = packParts(1, 1, 1, false, ops);
    expect(parts).toHaveLength(3);
    expect(parts.map((p) => p[0]! & PART_END)).toEqual([0, 0, PART_END]);
    for (const p of parts) expect(p.length).toBeLessThan(MAX_PART);
  });

  it("patches byte ranges of a bytes field", () => {
    const [part] = packParts(1, 1, 1, false, [
      encodeChange(Chunk, 5, [{ field: 1, patches: [{ offset: 2, bytes: new Uint8Array([7, 7]) }] }]),
    ]);
    const op = decodePart(part!, schema, () => 3).ops[0]!;
    expect(op.op).toBe("change");
    const change = op.op === "change" ? op.changes[0]! : undefined;
    const patched = applyPatches(new Uint8Array(4), "patches" in change! ? change.patches : []);
    expect([...patched]).toEqual([0, 0, 7, 7]);
  });

  it("gives the same schema hash for the same declarations", () => {
    const again = new Schema(Shared, Private, [entity("player", { x: "f32", hp: "u8", name: "string" }), Chunk]);
    expect(again.hash).toBe(schema.hash);
    expect(new Schema(Shared, Private, [Chunk, Player]).hash).not.toBe(schema.hash);
  });

  it("gives a typed json field the same schema hash as a plain one", () => {
    const typed = new Schema(Shared, entity("private", { hand: json<string[]>() }), [Player, Chunk]);
    expect(typed.hash).toBe(schema.hash);
    expect(typed.private.fields).toEqual([{ name: "hand", type: "json", writable: false, restricted: false }]);
  });

  it("puts a json field's initial value in the schema hash, and none for null", () => {
    const Pile = entity("pile", { cards: json<string[]>(["ace"]), n: "u8" }, { writable: ["n"] });
    // crates/native and crates/control check this same hash.
    expect(defineSchema({ entities: [Pile] }).hash).toBe(0x776295776658beaen);
    expect(Pile.fields[0]).toEqual({ name: "cards", type: "json", writable: false, restricted: false, initial: '["ace"]' });
    const unset = entity("pile", { cards: json<string[] | null>(null), n: "u8" }, { writable: ["n"] });
    expect(defineSchema({ entities: [unset] }).hash).toBe(defineSchema({ entities: [entity("pile", { cards: "json", n: "u8" }, { writable: ["n"] })] }).hash);
    expect(defineSchema({ entities: [entity("pile", { cards: json<string[]>([]), n: "u8" }, { writable: ["n"] })] }).hash).not.toBe(0x776295776658beaen);
    expect(manifestKinds(defineSchema({ entities: [Pile] }))[2]!.fields[0]).toEqual({ name: "cards", type: "json", writable: false, ownerOnly: false, initial: '["ace"]' });
    expect(nativeSchema(manifestKinds(defineSchema({ entities: [Pile] }))).hash).toBe(0x776295776658beaen);
  });

  it("mark a restricted field ownerOnly in a manifest, the name the manifest kept, and read it back", () => {
    const schema = defineSchema({ entities: [entity("car", { x: "f32", vx: "f32" }, { restricted: ["vx"] })] });
    const kinds = manifestKinds(schema);
    expect(kinds[2]!.fields.map((f) => f.ownerOnly)).toEqual([false, true]);
    const again = nativeSchema(kinds);
    expect(again.hash).toBe(schema.hash);
    expect(again.entities[0]!.fields.map((f) => f.restricted)).toEqual([false, true]);
  });

  it("types a json field T with an initial value and T | null without one", () => {
    const Hand = entity("hand", { cards: json<string[]>([]), held: json<string[]>(), any: json() });
    expectTypeOf<ValuesOf<typeof Hand>>().toEqualTypeOf<{ cards: string[]; held: string[] | null; any: unknown }>();
  });

  it("gives each record its own copy of an initial value", () => {
    const [field] = entity("hand", { cards: json<string[]>(["ace"]) }).fields;
    const a = defaultValue(field!) as string[];
    a.push("king");
    expect(defaultValue(field!)).toEqual(["ace"]);
  });

  it("refuses an initial value that isn't JSON, is too big, or is on the input kind, naming the field", () => {
    expect(() => entity("hand", { cards: json(() => 1) })).toThrow(/hand.cards's initial value must be JSON-serializable/);
    expect(() => entity("hand", { cards: json("x".repeat(MAX_JSON_FIELD)) })).toThrow(/hand.cards's initial value is \d+ bytes as JSON/);
    const big = json("x".repeat(MAX_JSON_FIELD - 10));
    expect(() => entity("hand", { a: big, b: big, c: big, d: big })).toThrow(/hand is \d+ bytes with every field at its initial value; an entity is at most 61376/);
    expect(() => defineSchema({ input: entity("move", { path: json<number[]>([]) }) })).toThrow(/move is the schema's input kind.*can't have initial values/);
    expect(() => entity("hand", { n: json<number>(NaN) })).toThrow("hand.n's initial value NaN is null as JSON");
    expect(() => entity("hand", { n: json<number>(Infinity) })).toThrow(/hand.n's initial value Infinity is null as JSON/);
    expect(() => entity("hand", { n: json({ toJSON: () => null }) })).toThrow(/hand.n's initial value .* is null as JSON/);
  });
});

describe("field limits", () => {
  it("cap string and json fields at 16 KB with errors that name the field", () => {
    expect(() => coerce("string", "\u00e9".repeat(8193), "player.name")).toThrow(
      "player.name is 16386 bytes of UTF-8; the limit for a string field is 16384",
    );
    expect(() => coerce("json", { a: "x".repeat(16_400) }, "hand.cards")).toThrow(/hand\.cards is \d+ bytes as JSON; the limit for a json field is 16384/);
    expect(coerce("json", { a: [1, undefined] }, "hand.cards")).toEqual({ a: [1, null] });
  });

  it("send an angle as an f32 and name it in the schema hash", () => {
    const Spinner = entity("spinner", { ry: "angle" });
    const s = new Schema(Shared, Private, [Spinner]);
    const [part] = packParts(1, 1, 1, false, [encodeEnter(s, Spinner, 2, [coerce("angle", 3.1, "spinner.ry")])]);
    expect(decodePart(part!, s, () => undefined).ops).toEqual([{ op: "enter", kind: 2, id: 2, owner: "", values: [Math.fround(3.1)] }]);
    expect(s.hash).not.toBe(new Schema(Shared, Private, [entity("spinner", { ry: "f32" })]).hash);
    expectTypeOf<ValuesOf<typeof Spinner>>().toEqualTypeOf<{ ry: number }>();
  });

  it("send a quat as four f32s, held frozen at length 1", () => {
    const Ship = entity("ship", { rot: "quat" });
    const s = new Schema(Shared, Private, [Ship]);
    expect(defaultValue(Ship.fields[0]!)).toEqual({ x: 0, y: 0, z: 0, w: 1 });
    const rot = coerce("quat", { x: 0, y: 0, z: 2, w: 0, extra: 1 }, "ship.rot") as Quat;
    expect(rot).toEqual({ x: 0, y: 0, z: 1, w: 0 });
    expect(Object.isFrozen(rot)).toBe(true);
    const tilted = coerce("quat", { x: 0.1, y: 0.2, z: 0.3, w: 0.9 }, "ship.rot") as Quat;
    expect(coerce("quat", tilted, "ship.rot")).toEqual(tilted);
    expect(encodedSize(Ship, [tilted])).toBe(16);
    const [part] = packParts(1, 1, 1, false, [encodeChange(Ship, 2, [{ field: 0, value: tilted }])]);
    expect(decodePart(part!, s, () => 2).ops).toEqual([{ op: "change", id: 2, changes: [{ field: 0, value: tilted }] }]);
    expect(s.hash).not.toBe(new Schema(Shared, Private, [entity("ship", { rot: "json" })]).hash);
    expectTypeOf<ValuesOf<typeof Ship>>().toEqualTypeOf<{ rot: Quat }>();
  });

  it.each([
    [[0, 0, 0, 1], "ship.rot must be a quaternion, an object with finite numbers x, y, z and w"],
    [{ x: 0, y: 0, z: NaN, w: 1 }, "ship.rot must be a quaternion"],
    [{ x: 0, y: 0, z: 0, w: 0 }, "ship.rot is a quaternion of length 0, which isn't a rotation"],
  ])("refuse %j as a quat", (v, message) => {
    expect(() => coerce("quat", v, "ship.rot")).toThrow(message);
  });

  it("bound a string by its length in UTF-16 code units, under the 16 KB of UTF-8", () => {
    const Tag = entity("tag", { label: string(4), plain: "string" }, { key: "label" });
    expect(Tag.fields[0]).toEqual({ name: "label", type: "string", writable: false, restricted: false, max: 4 });
    expect(Tag.fields[1]).toEqual({ name: "plain", type: "string", writable: false, restricted: false });
    expectTypeOf<ValuesOf<typeof Tag>>().toEqualTypeOf<{ label: string; plain: string }>();
    expect(coerce("string", "abcd", "tag.label", 4)).toBe("abcd");
    expect(coerce("string", "😀😀", "tag.label", 4)).toBe("😀😀");
    expect(() => coerce("string", "abcde", "tag.label", 4)).toThrow(new RangeError("tag.label is 5 characters; the limit for it is 4"));
    expect(() => coerce("string", "😀😀a", "tag.label", 4)).toThrow("tag.label is 5 characters");
    expect(() => coerce("string", "é".repeat(8193), "tag.label", MAX_STRING_FIELD)).toThrow("tag.label is 16386 bytes of UTF-8");
    for (const bad of [0, 1.5, MAX_STRING_FIELD + 1]) expect(() => string(bad)).toThrow(`string(${bad}): the most characters must be a whole number from 1 to 16384`);
  });

  it("put a string's bound in the schema hash and the manifest", () => {
    const Pose = entity("pose", { label: string(16), ry: "angle", rot: "quat" }, { writable: ["label", "rot"] });
    const schema = defineSchema({ entities: [Pose] });
    // crates/native and crates/control check this same hash.
    expect(schema.hash).toBe(0x5e55314ca2a80221n);
    expect(defineSchema({ entities: [entity("pose", { label: "string", ry: "angle", rot: "quat" }, { writable: ["label", "rot"] })] }).hash).toBe(0x989a2958aa515cebn);
    expect(manifestKinds(schema)[2]!.fields[0]).toEqual({ name: "label", type: "string", writable: true, ownerOnly: false, max: 16 });
    const again = nativeSchema(JSON.parse(JSON.stringify(manifestKinds(schema))));
    expect(again.hash).toBe(schema.hash);
    expect(again.entities[0]!.fields[0]!.max).toBe(16);
  });

  it("tell clients not to reconnect after a requested hibernation", () => {
    expect(CloseCode.RoomHibernated).toBe(4011);
    expect(reconnectAfter(4011)).toBe("never");
  });

  it("tell banned players not to reconnect, from the project or from one room", () => {
    expect(CloseCode.Banned).toBe(4013);
    expect(reconnectAfter(4013)).toBe("never");
    expect(CloseCode.RoomBanned).toBe(4014);
    expect(reconnectAfter(4014)).toBe("never");
  });

  it("tell a client of the wrong room type not to reconnect", () => {
    expect(CloseCode.RoomTypeMismatch).toBe(4015);
    expect(reconnectAfter(4015)).toBe("never");
  });

  it("tell a client stopped by its project's free usage not to reconnect", () => {
    expect(CloseCode.FreeUsage).toBe(4016);
    expect(reconnectAfter(4016)).toBe("never");
  });

  it("give the room and its clients the same schema from the same declarations", () => {
    const a = defineSchema({ state: Shared, entities: [Player] });
    const b = defineSchema({ state: entity("shared", { round: "u16" }), entities: [entity("player", { x: "f32", hp: "u8", name: "string" })] });
    expect(a.hash).toBe(b.hash);
    expect(a.kinds.map((k) => k.name)).toEqual(["shared", "private", "player", "irt_presence"]);
  });

  it("ends every schema with the presence kind, so the hash covers it the same way for every room", () => {
    const schema = defineSchema({ entities: [Player] });
    expect(schema.kinds.at(-1)).toBe(PRESENCE);
    expect(schema.entities).toEqual([Player]);
    expect(defineSchema({ entities: [Player] }).hash).toBe(schema.hash);
    expect(() => entity("irt_presence", { x: "f32" })).toThrow(/reserved for the IRT SDK/);
  });
});

describe("entity rules", () => {
  const fields = { x: "f32", y: "f32", hp: "u8", name: "string", turn: "angle" } as const;

  it("give an angle a range but not a place in the position", () => {
    expect(kindRules(entity("ruled", fields, { limits: { turn: [-1, 1] } })).limits.ranges).toEqual({ turn: [-1, 1] });
    expect(() => kindRules(entity("bad", fields, { position: ["x", "turn"] }))).toThrow("position names turn, an angle field; it must be a coordinate");
  });

  it("fill in defaults and leave the schema hash alone", () => {
    const Ruled = entity("ruled", fields, { spawn: "anyone", max: 10, position: ["x", "y"], limits: { speed: 5, hp: [0, 100], bytes: 64 } });
    expect(kindRules(Ruled)).toEqual({
      spawn: "anyone",
      max: 10,
      ownership: { mode: "fixed", onLeave: "room" },
      position: ["x", "y"],
      limits: { speed: 5, bytes: 64, ranges: { hp: [0, 100] } },
    });
    expect(entity("ruled", fields).rules).toBeUndefined();
    expect(kindRules(entity("plain", fields))).toEqual({ spawn: "room", ownership: { mode: "fixed", onLeave: "room" }, limits: { ranges: {} } });
    expect(defineSchema({ entities: [Ruled] }).hash).toBe(defineSchema({ entities: [entity("ruled", fields)] }).hash);
  });

  it("take onOwnerLeave outside the rules, into the manifest's ownership.onLeave, and out of the schema hash", () => {
    const Leaving = entity("leaving", fields, { onOwnerLeave: "delete" });
    expect(Leaving.onOwnerLeave).toBe("delete");
    expect(Leaving.rules).toBeUndefined();
    expect(kindRules(Leaving).ownership).toEqual({ mode: "fixed", onLeave: "delete" });
    expect(defineSchema({ entities: [Leaving] }).hash).toBe(defineSchema({ entities: [entity("leaving", fields)] }).hash);
    expect(() => entity("bad", fields, { onOwnerLeave: "drop" as never })).toThrow('bad\'s onOwnerLeave is "drop"');
    expect(() => entity("bad", fields, { hidden: true, onOwnerLeave: "delete" })).toThrow("can't have onOwnerLeave");
  });

  it("make the same schema again from a manifest's kinds", () => {
    const Ruled = entity("ruled", fields, { writable: ["x"], spawn: "self", onOwnerLeave: "delete", position: ["x", "y"], limits: { speed: 2, hp: [1, 9] } });
    const schema = defineSchema({ entities: [Ruled] });
    const again = nativeSchema(JSON.parse(JSON.stringify(manifestKinds(schema))));
    expect(again.hash).toBe(schema.hash);
    expect(kindRules(again.entities[0]!)).toEqual(kindRules(Ruled));
    expect(manifestKinds(again)).toEqual(manifestKinds(schema));
  });

  it.each([
    [{ spawn: "self" }, 'spawn "self" needs onOwnerLeave "delete"'],
    [{ spawn: "self", ownership: { mode: "unowned" }, onOwnerLeave: "delete" }, 'ownership.mode can\'t be "unowned"'],
    [{ ownership: { onLeave: "delete" } }, "the kind's onOwnerLeave option"],
    [{ spawn: "room", max: 3 }, 'max is for spawn "anyone" or "leader"'],
    [{ spawn: "anyone", max: 4097 }, "from 1 to 4096"],
    [{ spawn: "everyone" }, 'spawn is "everyone"'],
    [{ ownership: { mode: "ask" } }, 'ownership.mode is "ask"'],
    [{ ownership: { timeout: 1 } }, "ownership.timeout isn't a rule"],
    [{ position: ["x"] }, "2 or 3 numeric fields"],
    [{ position: ["x", "name"] }, "a string field; it must be numeric"],
    [{ position: ["x", "z"] }, '"z", which isn\'t a field'],
    [{ limits: { speed: 3 } }, "limits.speed needs position"],
    [{ limits: { hp: [0, 300] } }, "from 0 to 255"],
    [{ limits: { hp: [5, 1] } }, "min at most max"],
    [{ limits: { name: [0, 1] } }, "a string field"],
    [{ limits: { bytes: 70_000 } }, "limits.bytes is 70000"],
    [{ limits: { speed: [0, 3] } }, "a field named speed can't have a range"],
  ])("refuse %j", (rules, message) => {
    expect(() => kindRules(entity("bad", fields, rules as never))).toThrow(message);
  });

  it("refuse rules on a hidden kind", () => {
    expect(() => kindRules(entity("bad", fields, { hidden: true, spawn: "anyone" }))).toThrow("a hidden kind can't have rules");
  });
});

describe("entity keys", () => {
  const fields = { tag: "string", x: "f32", label: "string" } as const;

  it("name the key field on the kind and leave the schema hash alone", () => {
    const Keyed = entity("thing", fields, { key: "tag" });
    expect(Keyed.key).toBe("tag");
    expect(entity("thing", fields).key).toBeUndefined();
    expect(defineSchema({ entities: [Keyed] }).hash).toBe(defineSchema({ entities: [entity("thing", fields)] }).hash);
  });

  it("drop the key from a native type's manifest without changing its hash", () => {
    const schema = defineSchema({ entities: [entity("thing", fields, { key: "tag", spawn: "anyone" })] });
    const again = nativeSchema(JSON.parse(JSON.stringify(manifestKinds(schema))));
    expect(again.hash).toBe(schema.hash);
    expect(again.entities[0]!.key).toBeUndefined();
  });

  it.each([
    [{ key: "nope" }, 'thing\'s key is "nope", but it has no such field'],
    [{ key: "x" }, "thing.x is its key, so it must be a string field, not f32"],
    [{ key: "label", writable: ["label"] }, "so it can't be writable"],
    [{ key: "label", restricted: ["label"] }, "so it can't be restricted"],
  ])("refuse %j", (opts, message) => {
    expect(() => entity("thing", fields, opts as never)).toThrow(message);
  });

  it("only take a string field at compile time", () => {
    // @ts-expect-error x is an f32 field
    expect(() => entity("thing", fields, { key: "x" })).toThrow();
  });

  it("refuse a key on the shared state, private state or input kind", () => {
    const keyed = (name: string) => entity(name, { tag: "string" }, { key: "tag" });
    expect(() => defineSchema({ state: keyed("state") })).toThrow("state is the room's shared state, which isn't an entity kind; it can't declare a key");
    expect(() => defineSchema({ private: keyed("private") })).toThrow("the room's private state");
    expect(() => defineSchema({ input: keyed("input") })).toThrow("the schema's input kind");
  });
});
