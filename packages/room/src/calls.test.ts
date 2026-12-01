import type { RoomClient } from "@irtio/client";
import { TestClock, testRoom } from "@irtio/testing";
import { decodeServer, encodeClient, FLAG_JSON, PROTOCOL_VERSION, type ClientMessage } from "@irtio/protocol";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { HostFrame } from "./frames.js";
import { RoomHost } from "./host.js";
import { call, CallRejected, type Connection, defineCalls, defineRoom, defineSchema, entity, implement, json, string } from "./index.js";

const Purse = entity("purse", { coins: "u32" });

const schema = defineSchema({
  private: Purse,
  calls: defineCalls<{
    add(args: { a: number; b: number }): number;
    whoami(): { player: string };
    bytes(): Uint8Array;
    refuse(): void;
    deny(): void;
    denyLater(): void;
    hang(): void;
    spend(): number;
  }>({
    add(raw) {
      const { a, b } = raw as { a: unknown; b: unknown };
      if (typeof a !== "number" || typeof b !== "number") throw new Error("a and b must be numbers");
      return { a, b };
    },
  }),
});

const bank = defineRoom({ tickRate: 20,
  schema,
  calls: {
    add: ({ a, b }) => a + b,
    async whoami(_, { connection }) {
      return { player: connection.player };
    },
    bytes: () => new Uint8Array([1, 2, 3]),
    refuse() {
      throw new Error("not enough coins");
    },
    deny() {
      throw new CallRejected("the stairs are sealed");
    },
    async denyLater() {
      throw new CallRejected("the ogre still stands");
    },
    hang: () => new Promise<void>(() => {}),
    spend(_, { room, connection: conn }) {
      room.private(conn).coins += 1;
      return room.private(conn).coins;
    },
  },
});

describe("calls", () => {
  it("replies to a call that wrote room state only after the flush that saves it", async () => {
    const room = testRoom(bank);
    const alice = await room.connect({ player: "alice" });
    // Nothing is pending, so a call that writes nothing replies before any tick.
    expect(await alice.client.calls.add({ a: 1, b: 1 })).toBe(2);
    let spent: number | undefined;
    const spend = alice.client.calls.spend().then((n) => (spent = n));
    await new Promise((r) => setImmediate(r));
    expect(spent).toBeUndefined();
    await room.host.tick();
    await spend;
    expect(spent).toBe(1);
    expect(alice.client.private.coins).toBe(1);
  });

  it("replies to a held call in the flush a resume sends between ticks, after its store-append", async () => {
    const clock = new TestClock();
    const frames: HostFrame[] = [];
    const host = new RoomHost({ default: bank }, (f) => frames.push(f), clock);
    const room = { project: "p", id: "bank", generation: 1 };
    const open = (connection: number, player: string, resume: number) =>
      host.handle({ type: "open", room, connection, player, meta: "", schemaHash: schema.hash, client: { protocol: PROTOCOL_VERSION, resume } });
    const data = (connection: number, m: ClientMessage) => host.handle({ type: "data", room, connection, flags: 0, payload: encodeClient(m) });
    host.handle({ type: "start-room", room, base: new Uint8Array(), log: [], joinCode: null, maxSpeakers: null });
    await clock.advance(10);
    open(1, "alice", 0);
    open(2, "bob", 0);
    await clock.advance(100);
    host.handle({ type: "close", room, connection: 1, code: 1000 });
    open(3, "alice", 1);
    await clock.advance(0);
    const tick = host.room("p", "bank")!.tick;
    frames.length = 0;

    data(2, { type: "call", id: 7, name: "spend", flags: 0, payload: new Uint8Array() });
    await clock.advance(0);
    const replied = () => frames.findIndex((f) => f.type === "send" && f.connection === 2 && decodeServer(f.payload).type === "reply");
    expect(replied()).toBe(-1);
    data(3, { type: "resume", update: host.room("p", "bank")!.update, ids: [] });
    await clock.advance(0);
    expect(host.room("p", "bank")!.tick).toBe(tick);
    const appended = frames.findIndex((f) => f.type === "store-append");
    expect(appended).toBeGreaterThanOrEqual(0);
    expect(replied()).toBeGreaterThan(appended);
    host.close();
  });

  it("resolves to the handler's reply, JSON or bytes, sync or async", async () => {
    const room = testRoom(bank);
    const alice = await room.connect({ player: "alice" });
    expect(await room.settle(alice.client.calls.add({ a: 2, b: 3 }))).toBe(5);
    expect(await room.settle(alice.client.calls.whoami())).toEqual({ player: "alice" });
    expect(await room.settle(alice.client.calls.bytes())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("rejects with the handler's error, and for a call the room doesn't have", async () => {
    const room = testRoom(bank);
    const alice = await room.connect({ player: "alice" });
    const untyped = alice.client as unknown as Untyped;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const refused = expect(alice.client.calls.refuse()).rejects.toThrow(/failed in the room: not enough coins/);
    const missing = expect(untyped.calls.nope!()).rejects.toThrow(/the room has no call "nope"/);
    const toString = expect(untyped.calls.toString!()).rejects.toThrow(/no call "toString"/);
    await room.host.tick();
    await Promise.all([refused, missing, toString]);
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  it("rejects a call with CallRejected's message without logging an error", async () => {
    const room = testRoom(bank);
    const alice = await room.connect({ player: "alice" });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(room.settle(alice.client.calls.deny())).rejects.toMatchObject({
      code: 422,
      message: expect.stringMatching(/failed in the room: the stairs are sealed/),
      reason: "the stairs are sealed",
    });
    await expect(room.settle(alice.client.calls.denyLater())).rejects.toThrow(/failed in the room: the ogre still stands/);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it("fails a call the room answered with code 422, and one it never answered with 0", async () => {
    const room = testRoom(bank);
    const alice = await room.connect({ player: "alice" });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const refused = expect(alice.client.calls.refuse()).rejects.toMatchObject({ code: 422 });
    const dropped = expect(alice.client.calls.hang()).rejects.toMatchObject({ code: 0 });
    await room.host.tick();
    await refused;
    alice.drop();
    await dropped;
    logged.mockRestore();
  });

  it("answers a fetch that throws CallRejected with a 422 without logging an error, and any other error with a 500", async () => {
    const room = testRoom(
      defineRoom({ tickRate: 20,
        fetch(request) {
          if (new URL(request.url).pathname === "/setup") throw new CallRejected("the game is playing");
          throw new Error("unknown request");
        },
      }),
    );
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const rejected = await room.fetch("/setup");
    expect(rejected.status).toBe(422);
    expect(await rejected.json()).toEqual({ type: "about:blank", title: "Unprocessable Entity", status: 422, code: "room_error", detail: "fetch rejected the request: the game is playing" });
    expect(logged).not.toHaveBeenCalled();
    const threw = await room.fetch("/other");
    expect(threw.status).toBe(500);
    expect(await threw.json()).toEqual({ type: "about:blank", title: "Internal Server Error", status: 500, code: "room_error", detail: "fetch threw: unknown request" });
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  it("treats a CallRejected from the room bundle's own copy of the SDK the same", async () => {
    const foreign = Object.assign(new Error("not yours"), { [Symbol.for("irt.call-rejected")]: true });
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: defineSchema({ calls: defineCalls<{ take(): void }>({}) }),
        calls: {
          take() {
            throw foreign;
          },
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(room.settle(alice.client.calls.take())).rejects.toThrow(/failed in the room: not yours/);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it("rejects args the parse function throws on, before the handler and without logging a room error", async () => {
    const room = testRoom(bank);
    const alice = await room.connect({ player: "alice" });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(room.settle(alice.client.calls.add({ a: 2, b: "3" } as never))).rejects.toThrow(/the args of add are invalid: a and b must be numbers/);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it("fails calls in flight when the connection drops, and doesn't retry them", async () => {
    const room = testRoom(bank);
    const alice = await room.connect({ player: "alice" });
    const pending = alice.client.calls.hang();
    alice.drop();
    await expect(pending).rejects.toThrow(/connection dropped; it may or may not have run/);
    await alice.reconnected();
  });

  it("times out when the room never replies", async () => {
    const room = testRoom(bank);
    const alice = await room.connect({ player: "alice" });
    const pending = alice.client.calls.hang(undefined, { timeout: 500 });
    const failed = expect(pending).rejects.toThrow(/no reply within 500 ms/);
    await room.host.advance(600);
    await failed;
  });

  it("types args and replies from the schema's declaration", () => {
    const typed = (client: RoomClient<any, any, typeof schema.calls>) => {
      expectTypeOf(client.calls.add({ a: 1, b: 2 })).toEqualTypeOf<Promise<number>>();
      expectTypeOf(client.calls.whoami()).toEqualTypeOf<Promise<{ player: string }>>();
      // @ts-expect-error b must be a number
      void client.calls.add({ a: 1, b: "2" });
      // @ts-expect-error add takes args
      void client.calls.add();
      // @ts-expect-error the schema declares no call buy
      void client.calls.buy();
    };
    expect(typed).toBeTypeOf("function");

    defineRoom({ tickRate: 20,
      schema,
      calls: {
        // @ts-expect-error add replies with a number
        add: () => "five",
        // @ts-expect-error whoami resolves to { player: string }
        whoami: async () => ({ player: 1 }),
        bytes: () => new Uint8Array(),
        refuse() {},
        deny() {},
        denyLater() {},
        hang: () => new Promise<void>(() => {}),
      },
    });
    // @ts-expect-error every declared call needs a handler
    defineRoom({ tickRate: 20, schema, calls: { add: ({ a, b }) => a + b } });
  });

  it("gives a handler its args first, then the room and the connection that called", async () => {
    const seen: unknown[] = [];
    const room = testRoom(
      defineRoom({
        tickRate: 20,
        schema,
        calls: {
          ...implement(schema, { refuse() {}, deny() {}, denyLater() {}, hang() {}, bytes: () => new Uint8Array() }),
          add(args, context) {
            seen.push(args, context.room === room.live, context.connection.player);
            return args.a + args.b;
          },
          whoami: (_, { connection }) => ({ player: connection.player }),
          spend: (_, { room, connection }) => (room.private(connection).coins += 2),
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    expect(await room.settle(alice.client.calls.add({ a: 1, b: 2 }))).toBe(3);
    expect(seen).toEqual([{ a: 1, b: 2 }, true, "alice"]);
    expect(await room.settle(alice.client.calls.spend())).toBe(2);
  });

  it("gives a handler the view tick the client called at, clamped, or the room's tick without one", async () => {
    const views: number[] = [];
    const room = testRoom(
      defineRoom({
        tickRate: 20,
        schema,
        calls: {
          ...implement(schema, { refuse() {}, deny() {}, denyLater() {}, hang() {}, bytes: () => new Uint8Array(), whoami: () => ({ player: "" }), spend: () => 0 }),
          add(args, { viewTick }) {
            views.push(viewTick);
            return args.a + args.b;
          },
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    await room.host.tick(30);
    const t = room.live.tick;
    const payload = new TextEncoder().encode(JSON.stringify({ a: 1, b: 2 }));
    for (const [id, view] of [[1000, t - 2.25], [1001, 1], [1002, undefined]] as const) {
      alice.client.sendRaw(encodeClient({ type: "call", id, name: "add", flags: FLAG_JSON, view, payload }), false);
    }
    await room.host.tick(0);
    expect(views).toEqual([t - 2.25, t - Math.ceil(1 * 20), t]);
  });
});

describe("implement", () => {
  const shop = implement(schema, {
    add: ({ a, b }) => a + b,
    async whoami(_, { connection }) {
      return { player: connection.player };
    },
  });
  const rest = implement(schema, {
    bytes: () => new Uint8Array([1]),
    refuse() {},
    deny() {},
    denyLater() {},
    hang() {},
    spend: (_, { room, connection }) => room.private(connection).coins,
  });

  it("types handlers kept in their own files against the schema, for defineRoom to spread together", async () => {
    expectTypeOf<keyof typeof shop>().toEqualTypeOf<"add" | "whoami">();
    expectTypeOf(shop.add).parameter(0).toEqualTypeOf<{ a: number; b: number }>();
    expectTypeOf(shop.add).returns.toEqualTypeOf<number | Promise<number>>();
    expectTypeOf(rest.spend).parameter(1).toHaveProperty("connection").toEqualTypeOf<Connection>();
    expectTypeOf(rest.spend).parameter(1).toHaveProperty("room").toHaveProperty("private").toBeFunction();

    const room = testRoom(defineRoom({ tickRate: 20, schema, calls: { ...shop, ...rest } }));
    const alice = await room.connect({ player: "alice" });
    expect(await room.settle(alice.client.calls.add({ a: 2, b: 3 }))).toBe(5);
    expect(await room.settle(alice.client.calls.whoami())).toEqual({ player: "alice" });
  });

  it("returns the handlers it's given", () => {
    const handlers = { add: ({ a, b }: { a: number; b: number }) => a * b };
    expect(implement(schema, handlers)).toBe(handlers);
  });

  it("refuses a handler of the wrong shape or for a call the schema doesn't declare, and defineRoom a missing one", () => {
    // @ts-expect-error add replies with a number
    implement(schema, { add: () => "five" });
    // @ts-expect-error add takes { a, b }
    implement(schema, { add: (args: { a: string }) => args.a.length });
    // @ts-expect-error the schema declares no call buy
    implement(schema, { buy: () => 1 });
    // @ts-expect-error every declared call needs a handler
    defineRoom({ tickRate: 20, schema, calls: { ...shop } });
  });
});

const golf = defineSchema({
  calls: defineCalls({
    teeOff: call(),
    putt: call({ power: "f32" }),
    sit: call({ seat: "string" }),
    takeProp: call({ id: "string" }).returns<boolean>(),
    save: call({ slot: "u8", note: json<{ text: string }>() }),
  }),
});

function course() {
  const seen: { name: string; args: unknown }[] = [];
  const room = testRoom(
    defineRoom({ tickRate: 20,
      schema: golf,
      calls: {
        teeOff: (args) => void seen.push({ name: "teeOff", args }),
        putt: (args) => void seen.push({ name: "putt", args }),
        sit: (args) => void seen.push({ name: "sit", args }),
        takeProp: ({ id }) => id === "flag",
        save: (args) => void seen.push({ name: "save", args }),
      },
    }),
  );
  return { room, seen };
}

type Untyped = { calls: Record<string, (args?: unknown) => Promise<unknown>> };

describe("calls declared with fields", () => {
  it("passes the handler exactly the declared fields and drops the rest", async () => {
    const { room, seen } = course();
    const alice = await room.connect({ player: "alice" });
    await alice.client.calls.putt({ power: 0.5 });
    await (alice.client as Untyped).calls.save!({ slot: 3, note: { text: "par" }, cheat: true });
    await alice.client.calls.teeOff();
    expect(seen).toEqual([
      { name: "putt", args: { power: 0.5 } },
      { name: "save", args: { slot: 3, note: { text: "par" } } },
      { name: "teeOff", args: undefined },
    ]);
    expect(Object.keys(seen[1]!.args as object)).toEqual(["slot", "note"]);
  });

  it("gives a call with no fields undefined whatever the client sends", async () => {
    const { room, seen } = course();
    const alice = await room.connect({ player: "alice" });
    await (alice.client as Untyped).calls.teeOff!({ power: 1 });
    expect(seen).toEqual([{ name: "teeOff", args: undefined }]);
  });

  it("resolves to the reply returns declares", async () => {
    const { room } = course();
    const alice = await room.connect({ player: "alice" });
    expect(await alice.client.calls.takeProp({ id: "flag" })).toBe(true);
    expect(await alice.client.calls.takeProp({ id: "ball" })).toBe(false);
  });

  it.each([
    ["a missing field", "putt", {}, /the args of putt are invalid: power is missing; it must be a number/],
    ["a field of the wrong type", "sit", { seat: 4 }, /the args of sit are invalid: seat must be a string/],
    ["null for a number", "putt", { power: null }, /the args of putt are invalid: power must be a number/],
    ["a number too big for an f32", "putt", { power: 1e39 }, /the args of putt are invalid: power must be a finite number/],
    ["an integer out of range", "save", { slot: 256, note: null }, /the args of save are invalid: slot is 256; u8 holds 0 to 255/],
    ["a fraction for an integer", "save", { slot: 1.5, note: null }, /the args of save are invalid: slot must be an integer/],
    ["a missing integer", "save", { note: null }, /the args of save are invalid: slot is missing; it must be an integer from 0 to 255/],
    ["args that aren't an object", "putt", [0.5], /the args of putt are invalid: the args must be an object with power/],
    ["no args", "putt", undefined, /the args of putt are invalid: the args must be an object with power/],
    ["bytes as args", "putt", new Uint8Array([1]), /the args of putt are invalid: the args must be an object with power/],
    ["an over-long string", "sit", { seat: "x".repeat(16 * 1024 + 1) }, /the args of sit are invalid: seat is 16385 bytes of UTF-8; the limit for a string field is 16384/],
  ])("rejects %s without running the handler or logging", async (_what, name, args, message) => {
    const { room, seen } = course();
    const alice = await room.connect({ player: "alice" });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect((alice.client as Untyped).calls[name]!(args)).rejects.toThrow(message);
    expect(seen).toEqual([]);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it("refuses a bytes field, an unknown type and mixed forms when they're declared", () => {
    expect(() => call({ blob: "bytes" } as never)).toThrow(/call field blob is bytes, but call args are JSON; to send bytes, pass a Uint8Array as the whole args/);
    expect(() => call({ n: "u64" } as never)).toThrow(/unknown field type "u64" for call field n/);
    expect(() => defineCalls({ putt: call({ power: "f32" }), sit: (raw: unknown) => raw } as never)).toThrow(TypeError);
    expect(() => defineCalls({ putt: call({ power: "f32" }), sit: 1 } as never)).toThrow(/either call\(\) declarations or parse functions/);
  });

  it("types handler args, client args and replies from the declarations", () => {
    expectTypeOf<(typeof golf.calls)["signatures"]>().toEqualTypeOf<{
      teeOff: () => void;
      putt: (args: { power: number }) => void;
      sit: (args: { seat: string }) => void;
      takeProp: (args: { id: string }) => boolean;
      save: (args: { slot: number; note: { text: string } }) => void;
    }>();
    const typed = (client: RoomClient<any, any, typeof golf.calls>) => {
      expectTypeOf(client.calls.takeProp({ id: "flag" })).toEqualTypeOf<Promise<boolean>>();
      expectTypeOf(client.calls.teeOff()).toEqualTypeOf<Promise<void>>();
      // @ts-expect-error power must be a number
      void client.calls.putt({ power: "hard" });
      // @ts-expect-error putt takes args
      void client.calls.putt();
      // @ts-expect-error note must be { text: string }
      void client.calls.save({ slot: 1, note: { words: "par" } });
    };
    expect(typed).toBeTypeOf("function");
    const tested = async () => {
      const alice = await course().room.connect({ player: "alice" });
      expectTypeOf(alice.client.calls.takeProp({ id: "flag" })).toEqualTypeOf<Promise<boolean>>();
      // @ts-expect-error seat must be a string
      void alice.client.calls.sit({ seat: 1 });
    };
    expect(tested).toBeTypeOf("function");

    defineRoom({ tickRate: 20,
      schema: golf,
      calls: {
        teeOff(args) {
          expectTypeOf(args).toEqualTypeOf<undefined>();
        },
        putt(args) {
          expectTypeOf(args).toEqualTypeOf<{ power: number }>();
        },
        sit() {},
        // @ts-expect-error takeProp replies with a boolean
        takeProp: () => "yes",
        save({ note }) {
          expectTypeOf(note).toEqualTypeOf<{ text: string }>();
        },
      },
    });
    const refused = () => {
      // @ts-expect-error call args can't be bytes
      call({ blob: "bytes" });
      // @ts-expect-error defineCalls can't mix declarations and parse functions
      defineCalls({ putt: call({ power: "f32" }), sit: (raw: unknown) => raw });
    };
    expect(refused).toBeTypeOf("function");
  });
});

describe("call args checked on the client", () => {
  const arena = defineSchema({
    calls: defineCalls({
      pick: call({ id: string(8) }),
      aim: call({ rot: "quat", heading: "angle" }),
    }),
  });

  function range() {
    const seen: unknown[] = [];
    const room = testRoom(
      defineRoom({ tickRate: 20,
        schema: arena,
        calls: {
          pick: (args) => void seen.push(args),
          aim: (args) => void seen.push(args),
        },
      }),
    );
    return { room, seen };
  }

  it("refuses a string over its bound before sending, with the room's error", async () => {
    const { room, seen } = range();
    const alice = await room.connect({ player: "alice" });
    await expect(alice.client.calls.pick({ id: "x".repeat(9) })).rejects.toMatchObject({
      code: 422,
      message: "call pick failed: the args of pick are invalid: id is 9 characters; the limit for it is 8",
      reason: "the args of pick are invalid: id is 9 characters; the limit for it is 8",
    });
    await alice.client.calls.pick({ id: "x".repeat(8) });
    expect(seen).toEqual([{ id: "xxxxxxxx" }]);
    expectTypeOf(alice.client.calls.pick).parameter(0).toEqualTypeOf<{ id: string }>();
  });

  it("sends a three.js-like quaternion as { x, y, z, w }", async () => {
    class Quaternion {
      readonly isQuaternion = true;
      constructor(
        private _x: number,
        private _y: number,
        private _z: number,
        private _w: number,
      ) {}
      get x() {
        return this._x;
      }
      get y() {
        return this._y;
      }
      get z() {
        return this._z;
      }
      get w() {
        return this._w;
      }
      // As three.js's does, which would send an array.
      toJSON() {
        return [this._x, this._y, this._z, this._w];
      }
    }
    const { room, seen } = range();
    const alice = await room.connect({ player: "alice" });
    await alice.client.calls.aim({ rot: new Quaternion(0, 0, 0, 2), heading: 1 });
    expect(seen).toEqual([{ rot: { x: 0, y: 0, z: 0, w: 1 }, heading: 1 }]);
  });

  it("are still checked by the room when a client skips the check", async () => {
    const { room, seen } = range();
    const alice = await room.connect({ player: "alice" });
    // A client whose schema declares the calls as signatures, which hashes the same.
    Object.defineProperty(alice.client.schema.calls, "declared", { value: false });
    await expect(alice.client.calls.pick({ id: "x".repeat(9) })).rejects.toThrow("call pick failed in the room: the args of pick are invalid: id is 9 characters; the limit for it is 8");
    expect(seen).toEqual([]);
  });
});
