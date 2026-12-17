import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { connect, createRoom, joinByCode, listPublic, quickJoin, RoomClient } from "@irtio/client";
import { decodeServer, encodeClient, FLAG_JSON, type ProjectSettings, ProtocolError, PROTOCOL_VERSION } from "@irtio/protocol";
import { decodeRoomState } from "./store.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIENT_PROTOCOL, decodeFrame, encodeFrame, FrameReader, type HostFrame, type ParentFrame, ROOM_HOST_VERSION } from "./frames.js";
import { type Clock, RoomHost } from "./host.js";
import { CallRejected, defineRoom, defineSchema, entity } from "./index.js";
import { LocalParent, MemoryStorage } from "./local.js";
import { runRoomHost } from "./socket.js";
import { startLocalServer } from "./server.js";


const Counter = entity("counter", { n: "u32" });
const schema = defineSchema({ state: Counter });
const counting = defineRoom({
  schema,
  onMessage(msg, { room, connection: conn }) {
    room.state.n += (msg as { add: number }).add;
    room.send(conn, { n: room.state.n });
  },
});

describe("room host socket frames", () => {
  it("round-trip through a byte stream split at any point", () => {
    const room = { project: "p", id: "r1", generation: 3 };
    const frames: (ParentFrame | HostFrame)[] = [
      { type: "start-room", room, base: new Uint8Array([1, 2]), log: [new Uint8Array([3]), new Uint8Array(0)], joinCode: null, maxSpeakers: null },
      { type: "start-room", room, base: new Uint8Array(0), log: [], joinCode: "K7QX2M", maxSpeakers: null },
      { type: "start-room", room, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: 12 },
      { type: "start-room", room, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null, meta: null, creator: null, roomType: "match" },
      { type: "start-room", room, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null, meta: null, creator: null, roomType: null, maxPlayers: 4 },
      { type: "start-room", room, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null, meta: null, creator: null, roomType: null, maxPlayers: null, size: "small" },
      {
        type: "start-room",
        room,
        base: new Uint8Array(0),
        log: [],
        joinCode: null,
        maxSpeakers: null,
        meta: null,
        creator: null,
        roomType: "match",
        maxPlayers: 3,
        size: "large",
        handoff: '{"lobby":"l1","players":[],"bots":[]}',
      },
      {
        type: "start-room",
        room,
        base: new Uint8Array(0),
        log: [],
        joinCode: null,
        maxSpeakers: null,
        meta: null,
        creator: null,
        roomType: null,
        maxPlayers: 8,
        size: "standard",
        handoff: null,
        reason: "api",
        previous: '{"deletedAt":1765000000000,"reason":"retention"}',
      },
      { type: "handoff", room, request: 4, json: '{"players":[],"bots":[],"stay":false}' },
      { type: "handoff-reply", room, request: 4, json: '{"error":"limit"}' },
      { type: "open", room, connection: 7, player: "alice", meta: '{"a":1}', schemaHash: 0x0123456789abcdefn },
      { type: "open", room, connection: 8, player: "bob", meta: "", schemaHash: 0xdeadbeefn, v10: true },
      { type: "open", room, connection: 9, player: "cy", meta: "", schemaHash: 5n, client: { protocol: 11, resume: 0 }, handoff: { from: "town", data: '{"hp":3}', id: 2 ** 53 - 1 } },
      { type: "open", room, connection: 10, player: "di", meta: "", schemaHash: 5n, client: { protocol: 11, resume: 0 }, handoff: { from: "lobby", data: null, id: 0 } },
      { type: "open", room, connection: 11, player: "ed", meta: "", schemaHash: 5n, client: { protocol: 11, resume: 3 }, slept: true, handoff: { from: "town", data: null, id: 9 } },
      { type: "open", room, connection: 12, player: "fay", meta: "", schemaHash: 5n, client: { protocol: 11, resume: 0 }, network: "Zm9vYmFyYmF6cXV4cXV1eA" },
      { type: "open", room, connection: 13, player: "gil", meta: "", schemaHash: 5n, client: { protocol: 11, resume: 3 }, slept: true, handoff: { from: "town", data: null, id: 9 }, network: "Zm9vYmFyYmF6cXV4cXV1eA" },
      { type: "network-ban", room, player: "guest:ab", until: 1_767_225_600_123 },
      { type: "network-ban", room, player: "guest:ab", until: 0 },
      { type: "kick", room, connection: 7, code: 4004, reason: "hash 00000001 vs 00000002" },
      { type: "data", room, connection: 7, flags: 1, payload: new Uint8Array([9, 9]) },
      { type: "broadcast", room, except: 0, flags: 0, payload: new Uint8Array([4]) },
      { type: "api-reply", room, request: 2, ok: true, result: "{}" },
      { type: "room-stopped", room, reason: "boom" },
      { type: "room-refused", room, reason: "no district d_9_9" },
      { type: "clip", room, id: "ace", seconds: 30 },
      { type: "clip", room, id: "final-2", seconds: 12, share: true },
    ];
    const stream = Uint8Array.from(frames.flatMap((f) => [...encodeFrame(f)]));
    const reader = new FrameReader();
    const out: (ParentFrame | HostFrame)[] = [];
    for (let i = 0; i < stream.length; i += 3) for (const b of reader.push(stream.subarray(i, i + 3))) out.push(decodeFrame(b));
    expect(out).toEqual(frames);
  });

  it("carry the share byte only on a shared clip", () => {
    const room = { project: "p", id: "r1", generation: 3 };
    const unshared = encodeFrame({ type: "clip", room, id: "ace", seconds: 30 });
    expect(encodeFrame({ type: "clip", room, id: "ace", seconds: 30, share: false })).toEqual(unshared);
    const shared = encodeFrame({ type: "clip", room, id: "ace", seconds: 30, share: true });
    expect(shared.length).toBe(unshared.length + 1);
    expect(shared.at(-1)).toBe(1);
  });
});

describe("a start-room's previous", () => {
  const seen = (start: Partial<Extract<ParentFrame, { type: "start-room" }>>) => {
    let got: unknown = "not run";
    const host = new RoomHost(
      {
        default: defineRoom({
          onCreate: ({ previous }) => void (got = previous),
          onWake: () => void (got = "woke"),
        }),
      },
      () => {},
    );
    host.handle({ type: "start-room", room: { project: "p", id: "r", generation: 1 }, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null, ...start });
    return new Promise((resolve) => setImmediate(() => resolve(got)));
  };

  it("reaches onCreate as an object", async () => {
    const previous = '{"deletedAt":1765000000000,"reason":"retention"}';
    expect(await seen({ size: "standard", previous })).toEqual({ deletedAt: 1765000000000, reason: "retention" });
  });

  it("is null when the parent sends none or one it can't read", async () => {
    expect(await seen({})).toBeNull();
    expect(await seen({ size: "standard", previous: '{"reason":"retention"}' })).toBeNull();
    expect(await seen({ size: "standard", previous: "not json" })).toBeNull();
  });
});

describe("room state", () => {
  it("fails to decode malformed room state with a ProtocolError", () => {
    expect(() => decodeRoomState(new Uint8Array([1, 0, 0]), [])).toThrow(ProtocolError);
  });

  it("allows room-hibernated frames up to 40 MB like other room state frames", () => {
    const head = new Uint8Array(5);
    new DataView(head.buffer).setUint32(0, 20 * 1024 * 1024, true);
    head[4] = 0xa2;
    expect(new FrameReader().push(head)).toEqual([]);
    head[4] = 0xa5;
    expect(() => new FrameReader().push(head)).toThrow(ProtocolError);
  });
});

describe("the room host's timers", () => {
  it("runs what's due when the clock can't represent the deadline exactly", async () => {
    // The clock starts where a stats deadline, 1000 ms on, rounds to 2 ULPs past a whole
    // millisecond, so the delay to it from that millisecond rounds away when added to it.
    let t = 15610.000000000002;
    const timers = new Map<number, { at: number; fn: () => void }>();
    let id = 0;
    const clock: Clock = {
      now: () => t,
      wall: () => t,
      setTimeout: (fn, ms) => (timers.set(++id, { at: t + Math.max(0, ms), fn }), id),
      clearTimeout: (h) => void timers.delete(h as number),
    };
    const frames: HostFrame[] = [];
    const host = new RoomHost({ default: defineRoom({ schema, tickRate: 60 }) }, (f) => frames.push(f), clock);
    host.handle({ type: "start-room", room: { project: "p", id: "r", generation: 1 }, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    await new Promise((resolve) => setImmediate(resolve));
    let fired = 0;
    for (;;) {
      const next = [...timers.entries()].filter(([, x]) => x.at <= 16700).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || ++fired > 10_000) break;
      timers.delete(next[0]);
      t = Math.max(t, next[1].at);
      next[1].fn();
    }
    expect(fired).toBeLessThan(200);
    expect(frames.some((f) => f.type === "stats")).toBe(true);
  });

  it("says a room build whose schema doesn't name its SDK is on 5.5.1 or earlier", async () => {
    const old = defineSchema({ state: Counter });
    // As a build bundling @irtio/protocol 5.5.1 makes it.
    Object.defineProperty(old, "sdk", { value: undefined });
    const frames: HostFrame[] = [];
    const host = new RoomHost({ default: defineRoom({ schema: old }) }, (f) => frames.push(f));
    const room = { project: "p", id: "r", generation: 1 };
    host.handle({ type: "start-room", room, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    await new Promise((resolve) => setImmediate(resolve));
    host.handle({ type: "open", room, connection: 1, player: "alice", meta: "", schemaHash: 1n });
    expect(frames.find((f) => f.type === "kick")).toMatchObject({ code: 4004, reason: expect.stringMatching(/; the room build's SDK is 5\.5\.1 or earlier$/) });
    host.close();
  });

  it("stops a room whose tick throws past the room's own guards, and keeps the others ticking", async () => {
    let t = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    let id = 0;
    const clock: Clock = {
      now: () => t,
      wall: () => t,
      setTimeout: (fn, ms) => (timers.set(++id, { at: t + Math.max(0, ms), fn }), id),
      clearTimeout: (h) => void timers.delete(h as number),
    };
    const frames: HostFrame[] = [];
    const host = new RoomHost({ default: defineRoom({ schema, tickRate: 20 }) }, (f) => frames.push(f), clock);
    for (const room of ["broken", "fine"]) {
      host.handle({ type: "start-room", room: { project: "p", id: room, generation: 1 }, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    }
    await new Promise((resolve) => setImmediate(resolve));
    host.room("p", "broken")!.step = () => {
      throw new TypeError("Cannot read properties of undefined (reading 'length')");
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    for (let fired = 0; fired < 100; fired++) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      timers.delete(next[0]);
      t = Math.max(t, next[1].at);
      next[1].fn();
    }
    errors.mockRestore();
    const stopped = frames.filter((f) => f.type === "room-stopped");
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({ room: { id: "broken" }, reason: expect.stringContaining("TypeError: Cannot read properties") });
    expect(host.room("p", "broken")).toBeUndefined();
    expect(host.room("p", "fine")!.tick).toBeGreaterThan(10);
  });
});

describe("a room onCreate refuses", () => {
  const room = { project: "p", id: "r", generation: 1 };
  const still: Clock = { now: () => 0, wall: () => 0, setTimeout: () => undefined, clearTimeout: () => {} };

  it("goes as room-refused to a parent that speaks socket 14 and as room-stopped to an older one, logging nothing", async () => {
    const refusing = defineRoom({
      schema,
      onCreate() {
        throw new CallRejected("no such room");
      },
    });
    const errors: unknown[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a) => void errors.push(a));
    for (const [version, type] of [
      [13, "room-stopped"],
      [14, "room-refused"],
    ] as const) {
      const frames: HostFrame[] = [];
      const host = new RoomHost({ default: refusing }, (f) => frames.push(f), still);
      host.handle({ type: "parent-hello", version });
      host.handle({ type: "start-room", room, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
      await new Promise((resolve) => setImmediate(resolve));
      expect(frames.filter((f) => f.type !== "room-host-hello")).toEqual([{ type, room, reason: "no such room" }]);
      expect(host.room("p", "r")).toBeUndefined();
    }
    spy.mockRestore();
    expect(errors).toEqual([]);
  });

  it("only from onCreate: a CallRejected from onWake stops the room", async () => {
    const def = defineRoom({
      schema,
      onWake() {
        throw new CallRejected("not now");
      },
    });
    const first: HostFrame[] = [];
    const created = new RoomHost({ default: def }, (f) => first.push(f), still);
    created.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    created.handle({ type: "start-room", room, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    await new Promise((resolve) => setImmediate(resolve));
    created.handle({ type: "hibernate-room", room });
    await vi.waitFor(() => expect(first.some((f) => f.type === "room-hibernated")).toBe(true));
    const { base } = first.find((f) => f.type === "room-hibernated") as Extract<HostFrame, { type: "room-hibernated" }>;

    const frames: HostFrame[] = [];
    const host = new RoomHost({ default: def }, (f) => frames.push(f), still);
    host.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    host.handle({ type: "start-room", room: { ...room, generation: 2 }, base, log: [], joinCode: null, maxSpeakers: null });
    await new Promise((resolve) => setImmediate(resolve));
    spy.mockRestore();
    expect(frames.map((f) => f.type)).toContain("room-stopped");
    expect(frames.map((f) => f.type)).not.toContain("room-refused");
  });
});

describe("network bans in a room host", () => {
  const room = { project: "p", id: "r", generation: 1 };
  const still: Clock = { now: () => 0, wall: () => 0, setTimeout: () => undefined, clearTimeout: () => {} };

  it("go only to a parent that speaks socket 12, which an older one would take for a protocol error", async () => {
    for (const [version, sent] of [
      [11, false],
      [12, true],
    ] as const) {
      const frames: HostFrame[] = [];
      const host = new RoomHost({ default: defineRoom({ schema }) }, (f) => frames.push(f), still);
      host.handle({ type: "parent-hello", version });
      host.handle({ type: "start-room", room, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
      await new Promise((resolve) => setImmediate(resolve));
      host.room("p", "r")!.ban("guest:ab", { for: 60_000, network: true });
      host.room("p", "r")!.unban("guest:ab");
      const bans = frames.filter((f) => f.type === "network-ban");
      expect(bans).toEqual(
        sent
          ? [
              { type: "network-ban", room, player: "guest:ab", until: 60_000 },
              { type: "network-ban", room, player: "guest:ab", until: 0 },
            ]
          : [],
      );
    }
  });
});

describe("server API calls in a room host", () => {
  const room = { project: "p", id: "r", generation: 1 };
  const still: Clock = { now: () => 0, wall: () => 0, setTimeout: () => undefined, clearTimeout: () => {} };
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  async function started(fetch: (request: Request, context: { room: { hibernate(): void } }) => Response | Promise<Response>) {
    const frames: HostFrame[] = [];
    const host = new RoomHost({ default: defineRoom({ schema, fetch }) }, (f) => frames.push(f), still);
    host.handle({ type: "start-room", room, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    await settle();
    const api = (request: number, path: string) =>
      host.handle({ type: "api", room, request, call: JSON.stringify({ type: "fetch", method: "GET", path, query: "", headers: [], body: null }) });
    const shown = new Set(["room-started", "hibernate-request", "api-reply", "room-hibernated", "room-stopped"]);
    const sent = () => frames.filter((f) => shown.has(f.type));
    return { host, api, sent };
  }

  /** The text of the body of the response an api-reply carries for a fetch. */
  const bodyOf = (result: string) => atob((JSON.parse(result) as { body: string }).body);

  it("answers a fetch that asks to hibernate before the room hibernates, and refuses calls meanwhile", async () => {
    let release = () => {};
    const { host, api, sent } = await started(async (_request, { room: r }) => {
      r.hibernate();
      await new Promise<void>((resolve) => (release = resolve));
      return new Response("bye");
    });
    api(1, "/go");
    host.handle({ type: "hibernate-room", room });
    api(2, "/too-late");
    await settle();
    release();
    await settle();
    expect(sent().map((f) => (f.type === "api-reply" ? `reply ${f.request} ${f.ok ? bodyOf(f.result) : f.result}` : f.type))).toEqual([
      "room-started",
      "hibernate-request",
      'reply 2 "the room is hibernating"',
      "reply 1 bye",
      "room-hibernated",
    ]);
  });

  it("gives fetch the method, path, query, headers and body, and returns its status, headers and body", async () => {
    let seen: { method: string; url: string; type: string | null; body: string } | undefined;
    const { host, sent } = await started(async (request) => {
      seen = { method: request.method, url: request.url, type: request.headers.get("content-type"), body: await request.text() };
      return new Response("made", { status: 201, headers: { "x-made": "1" } });
    });
    const call = { type: "fetch", method: "POST", path: "/scores/ada", query: "top=3", headers: [["content-type", "text/plain"]], body: btoa("90") };
    host.handle({ type: "api", room, request: 1, call: JSON.stringify(call) });
    await settle();
    expect(seen).toEqual({ method: "POST", url: "https://room.invalid/scores/ada?top=3", type: "text/plain", body: "90" });
    const reply = sent().find((f) => f.type === "api-reply") as { ok: boolean; result: string };
    expect(reply.ok).toBe(true);
    const response = JSON.parse(reply.result) as { status: number; headers: [string, string][] };
    expect(response.status).toBe(201);
    expect(response.headers).toContainEqual(["x-made", "1"]);
    expect(bodyOf(reply.result)).toBe("made");
  });

  it("answers a fetch to a room without one with a 404 naming the room's build", async () => {
    const frames: HostFrame[] = [];
    const host = new RoomHost({ default: defineRoom({ schema }) }, (f) => frames.push(f), still, "b12");
    host.handle({ type: "start-room", room, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    await settle();
    host.handle({ type: "api", room, request: 1, call: JSON.stringify({ type: "fetch", method: "GET", path: "/", query: "", headers: [], body: null }) });
    host.handle({ type: "api", room, request: 2, call: JSON.stringify({ type: "message", message: { type: "resettle" } }) });
    await settle();
    const replies = frames.filter((f) => f.type === "api-reply") as { request: number; ok: boolean; result: string }[];
    const fetched = replies.find((f) => f.request === 1);
    const messaged = replies.find((f) => f.request === 2);
    expect(JSON.parse(fetched!.result)).toMatchObject({ status: 404 });
    expect(JSON.parse(bodyOf(fetched!.result))).toEqual({ type: "about:blank", title: "Not Found", status: 404, code: "not_found", detail: "the room's build b12 has no fetch, so it takes no HTTP requests" });
    expect(messaged).toMatchObject({ ok: false });
  });

  it("aborts the context's signal once the room has hibernated, after onHibernate", async () => {
    let signal: AbortSignal | undefined;
    const aborted: boolean[] = [];
    const frames: HostFrame[] = [];
    const def = defineRoom({
      schema,
      onCreate: ({ signal: s }) => void (signal = s),
      onHibernate: ({ signal: s }) => void aborted.push(s.aborted),
    });
    const host = new RoomHost({ default: def }, (f) => frames.push(f), still);
    host.handle({ type: "start-room", room, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    await settle();
    expect(signal?.aborted).toBe(false);
    host.handle({ type: "hibernate-room", room });
    await settle();
    expect(aborted).toEqual([false]);
    expect(signal?.aborted).toBe(true);
  });

  it("fails calls the room hasn't answered before it reports the room stopped", async () => {
    const { host, api, sent } = await started(() => new Promise(() => {}));
    api(1, "/hang");
    host.handle({ type: "stop-room", room, save: false });
    await settle();
    expect(sent().map((f) => (f.type === "api-reply" ? `reply ${f.request} ${f.ok} ${f.result}` : f.type))).toEqual([
      "room-started",
      'reply 1 false "the room stopped before answering"',
      "room-stopped",
    ]);
  });
});

describe("room host on a Unix socket", () => {
  it("starts a room, relays client messages, refuses other schemas and hibernates with a final base", async () => {
    const dir = mkdtempSync(join(tmpdir(), "irt-socket-"));
    // Node listens on a path only as a named pipe on Windows, which the room host connects to the same way.
    const path = process.platform === "win32" ? String.raw`\\.\pipe\${basename(dir)}` : join(dir, "room-host.sock");
    const frames: HostFrame[] = [];
    const order: string[] = [];
    let peer: Socket | undefined;
    const waiters: { test: (f: HostFrame) => boolean; resolve: (f: HostFrame) => void }[] = [];
    const next = (type: HostFrame["type"]) =>
      new Promise<HostFrame>((resolve) => {
        const found = frames.find((f) => f.type === type);
        if (found) {
          frames.splice(frames.indexOf(found), 1);
          resolve(found);
        } else waiters.push({ test: (f) => f.type === type, resolve });
      });
    const server = createServer((s) => {
      peer = s;
      const reader = new FrameReader();
      s.on("data", (chunk) => {
        for (const body of reader.push(chunk)) {
          const f = decodeFrame(body) as HostFrame;
          order.push(f.type === "broadcast" || f.type === "send" ? `${f.type} ${decodeServer(f.payload).type}` : f.type);
          const w = waiters.find((x) => x.test(f));
          if (w) {
            waiters.splice(waiters.indexOf(w), 1);
            w.resolve(f);
          } else frames.push(f);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    const done = runRoomHost({ default: counting }, path, "build-1");

    expect(await next("room-host-hello")).toEqual({ type: "room-host-hello", version: ROOM_HOST_VERSION, build: "build-1", clientProtocol: CLIENT_PROTOCOL });
    const room = { project: "p", id: "r", generation: 1 };
    const send = (f: ParentFrame) => peer!.write(encodeFrame(f));
    send({ type: "start-room", room, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    expect((await next("store-base")).type).toBe("store-base");
    expect(await next("room-started")).toEqual({ type: "room-started", room, tickRate: 0, migratedFrom: 0 });

    send({ type: "open", room, connection: 1, player: "alice", meta: "", schemaHash: schema.hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    const other = defineSchema({ state: entity("counter", { n: "u16" }) });
    send({ type: "open", room, connection: 2, player: "bob", meta: "", schemaHash: other.hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    const hex = (n: bigint) => n.toString(16).padStart(16, "0");
    expect(await next("kick")).toEqual({ type: "kick", room, connection: 2, code: 4004, reason: `hash ${hex(other.hash)} vs ${hex(schema.hash)}; the room build's SDK is ${schema.sdk}` });
    const payload = encodeClient({ type: "message", flags: FLAG_JSON, payload: new TextEncoder().encode('{"add":2}') });
    send({ type: "data", room, connection: 1, flags: 0, payload });
    // Alice's join update comes first, as soon as onJoin has run.
    expect(decodeServer(((await next("send")) as Extract<HostFrame, { type: "send" }>).payload).type).toBe("state");
    const reply = (await next("send")) as Extract<HostFrame, { type: "send" }>;
    const m = decodeServer(reply.payload);
    expect(m.type === "message" && JSON.parse(new TextDecoder().decode(m.payload))).toEqual({ n: 2 });
    expect((await next("store-append")).type).toBe("store-append");
    // Alice's join was broadcast too, and may still be queued when the tick's broadcast hasn't arrived.
    while (!order.slice(order.indexOf("send message")).includes("broadcast state")) await next("broadcast");
    // The host daemon holds the tick's changes before any client sees them, so a room host
    // that dies mid-tick can't have shown a client what its restart loses.
    const tick = order.slice(order.indexOf("send message"));
    expect(tick.indexOf("store-append")).toBeLessThan(tick.indexOf("broadcast state"));

    send({ type: "close", room, connection: 1, code: 1000 });
    send({ type: "hibernate-room", room });
    const hibernated = (await next("room-hibernated")) as Extract<HostFrame, { type: "room-hibernated" }>;
    expect(hibernated.base.length).toBeGreaterThan(0);

    peer!.end();
    await done;
    server.close();
  });
});

describe("watchdog", () => {
  it("kills a process whose event loop is blocked, naming the room and hook that blocked it", async () => {
    // Inside the package, where vite-node may load it from.
    const cache = fileURLToPath(new URL("../node_modules/.cache/", import.meta.url));
    mkdirSync(cache, { recursive: true });
    const dir = mkdtempSync(join(cache, "irt-watchdog-"));
    const script = join(dir, "blocked.ts");
    const socketModule = fileURLToPath(new URL("./socket.ts", import.meta.url));
    const outputModule = fileURLToPath(new URL("./output.ts", import.meta.url));
    writeFileSync(
      script,
      `import { startWatchdog } from ${JSON.stringify(socketModule)};
import { runningHook, runningRoom } from ${JSON.stringify(outputModule)};
startWatchdog(300);
const loop = () => { const end = Date.now() + 5000; while (Date.now() < end) {} console.log("survived"); };
setTimeout(() => runningRoom({ room: "r1", type: "duel" }, () => runningHook("onTick", loop)), 100);
`,
    );
    // vite-node's own script run with Node: Windows can't spawn the shim in node_modules/.bin.
    const viteNode = fileURLToPath(new URL("../../../node_modules/vite-node/dist/cli.mjs", import.meta.url));
    const config = fileURLToPath(new URL("../vitest.config.ts", import.meta.url));
    const child = spawn(process.execPath, [viteNode, "-c", config, script], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const started = Date.now();
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.on("exit", (c, sig) => resolve([c, sig])));
    // Windows has no signals: a process killed there exits with code 1.
    if (process.platform === "win32") expect(code, out).toBe(1);
    else expect(signal, out).toBe("SIGKILL");
    expect(JSON.parse(out.split("\n").find((l) => l.includes("event loop blocked"))!)).toMatchObject({ room: "r1", type: "duel", hook: "onTick" });
    expect(out).not.toContain("survived");
    expect(Date.now() - started).toBeLessThan(5000);
  }, 20_000);
});

describe("room types in a room host", () => {
  const still: Clock = { now: () => 0, wall: () => 0, setTimeout: () => undefined, clearTimeout: () => {} };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const Lobby = defineSchema({ state: entity("lobby", { waiting: "u8" }) });
  const MatchV1 = defineSchema({ state: entity("match", { score: "u16" }) });
  const MatchV2 = defineSchema({ state: entity("match", { points: "u32" }) });
  const lobby = defineRoom({ schema: Lobby });
  const matchV1 = defineRoom({
    schema: MatchV1,
    onCreate({ room }) {
      room.state.score = 7;
    },
  });
  const matchV2 = defineRoom({ version: 2, schema: MatchV2, migrations: { 2: (d) => ({ ...d, state: { points: d.state.score } }) } });
  const start = (id: string, roomType: string | null, base: Uint8Array = new Uint8Array(0)): ParentFrame => ({
    type: "start-room",
    room: { project: "p", id, generation: 1 },
    base,
    log: [],
    joinCode: null,
    maxSpeakers: null,
    roomType,
  });
  const open = (id: string, connection: number, schemaHash: bigint): ParentFrame => ({ type: "open", room: { project: "p", id, generation: 1 }, connection, player: `p${connection}`, meta: "", schemaHash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });

  it("checks each room's clients against its own type's schema", async () => {
    const frames: HostFrame[] = [];
    const host = new RoomHost({ default: lobby, match: matchV2 }, (f) => frames.push(f), still);
    host.handle(start("l", null));
    host.handle(start("m", "match"));
    await settle();
    host.handle(open("l", 1, Lobby.hash));
    host.handle(open("l", 2, MatchV2.hash));
    host.handle(open("m", 3, MatchV2.hash));
    host.handle(open("m", 4, Lobby.hash));
    const kicks = frames.flatMap((f) => (f.type === "kick" ? [`${f.room.id} ${f.connection} ${f.code}`] : []));
    expect(kicks).toEqual(["l 2 4004", "m 4 4004"]);
    expect(host.room("l", "l")).toBeUndefined();
    expect(host.room("p", "l")!.schema).toBe(Lobby);
    expect(host.room("p", "m")!.schema).toBe(MatchV2);
  });

  it("loads a type's entry on its first start, runs that type's migrations, and refuses a type the build lacks", async () => {
    const saved: HostFrame[] = [];
    const old = new RoomHost({ default: lobby, match: matchV1 }, (f) => saved.push(f), still);
    old.handle(start("m", "match"));
    await settle();
    old.handle({ type: "hibernate-room", room: { project: "p", id: "m", generation: 1 } });
    await settle();
    const hibernated = saved.find((f) => f.type === "room-hibernated");
    if (hibernated?.type !== "room-hibernated") throw new Error("the room didn't hibernate");

    const frames: HostFrame[] = [];
    let loads = 0;
    const load = async () => {
      loads++;
      return matchV2;
    };
    const host = new RoomHost({ default: lobby, match: load }, (f) => frames.push(f), still);
    host.handle(start("m", "match", hibernated.base));
    host.handle(start("n", "match"));
    host.handle(start("x", "chat"));
    await settle();
    expect(loads).toBe(1);
    const started = frames.flatMap((f) => (f.type === "room-started" ? [`${f.room.id} from ${f.migratedFrom}`] : f.type === "room-stopped" ? [`${f.room.id} ${f.reason}`] : []));
    expect(started).toEqual(['x the build has no room type "chat"', "m from 1", "n from 0"]);
    expect(host.room("p", "m")!.state.points).toBe(7);
  });

  it("hibernates a room the parent asks to hibernate while its type's entry loads, keeping its room state", async () => {
    const saved: HostFrame[] = [];
    const old = new RoomHost({ match: matchV2 }, (f) => saved.push(f), still);
    old.handle(start("m", "match"));
    await settle();
    const r = { project: "p", id: "m", generation: 1 };
    old.room("p", "m")!.state.points = 41;
    old.handle({ type: "hibernate-room", room: r });
    await settle();
    const first = saved.find((f) => f.type === "room-hibernated");
    if (first?.type !== "room-hibernated") throw new Error("the room didn't hibernate");

    const frames: HostFrame[] = [];
    let loaded!: (d: typeof matchV2) => void;
    const host = new RoomHost({ match: () => new Promise((resolve) => (loaded = resolve)) }, (f) => frames.push(f), still);
    host.handle(start("m", "match", first.base));
    host.handle({ type: "hibernate-room", room: r });
    expect(frames.map((f) => f.type)).toEqual(["room-host-hello"]);
    loaded(matchV2);
    await settle();
    await settle();
    expect(frames.map((f) => f.type).filter((t) => t.startsWith("room-"))).toEqual(["room-host-hello", "room-started", "room-hibernated"]);
    const again = frames.find((f) => f.type === "room-hibernated");
    if (again?.type !== "room-hibernated") throw new Error("unreachable");
    expect(decodeRoomState(again.base, []).state).toEqual({ points: 41 });
    expect(host.room("p", "m")).toBeUndefined();
  });

  it("stops a room whose type's entry fails to load", async () => {
    const frames: HostFrame[] = [];
    const host = new RoomHost({ match: () => Promise.reject(new Error("no default export")) }, (f) => frames.push(f), still);
    host.handle(start("m", "match"));
    await settle();
    expect(frames.filter((f) => f.type === "room-stopped")).toEqual([{ type: "room-stopped", room: { project: "p", id: "m", generation: 1 }, reason: "room type match failed to load: no default export" }]);
  });
});

describe("local server", () => {
  const servers: { close(): Promise<void> }[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.close();
  });

  async function start(dataDir = mkdtempSync(join(tmpdir(), "irt-local-")), settings?: ProjectSettings) {
    const server = await startLocalServer({ room: counting, dataDir, port: 0, settings });
    servers.push(server);
    return { server, dataDir };
  }

  it("serves the client protocol over WebSocket and keeps room state on disk across restarts", async () => {
    const { server, dataDir } = await start();
    const statuses: string[] = [];
    const client = await connect(`${server.url}/demo/r1`, { schema });
    expect(client.player).toMatch(/^guest:/);
    const replies: unknown[] = [];
    client.addEventListener("message", (e) => replies.push(e.data));
    client.send({ add: 5 });
    await until(() => replies.length === 1);
    expect(replies).toEqual([{ n: 5 }]);
    await until(() => client.state.n === 5);
    client.close();
    await server.close();
    servers.length = 0;

    const again = await startLocalServer({ room: counting, dataDir, port: 0 });
    servers.push(again);
    const back = new RoomClient(`${again.url}/demo/r1`, { schema });
    back.addEventListener("waking", () => statuses.push("waking"));
    await back.ready;
    expect(statuses).toEqual(["waking"]);
    expect(back.state!.n).toBe(5);
    expect(back.generation).toBe(2);
    back.close();
  });

  it("sends a joining client its first state only once an async onJoin settles, though presence changed before", async () => {
    const Mine = entity("mine", { wins: "u32" });
    const slow = defineSchema({ state: Counter, private: Mine });
    const room = defineRoom({
      schema: slow,
      async onJoin(connection, { room }) {
        // A real wait, as reading player data from disk is, while the room flushes presence.
        await new Promise((resolve) => setTimeout(resolve, 200));
        room.private(connection).wins = 1;
      },
    });
    const server = await startLocalServer({ room, dataDir: mkdtempSync(join(tmpdir(), "irt-local-")), port: 0 });
    servers.push(server);
    const client = await connect(`${server.url}/demo/r1`, { schema: slow });
    expect(client.private.wins).toBe(1);
    client.close();
  });

  it("tells a new room's first client that the room is waking, as the router does, without calling it asleep", async () => {
    const { server } = await start();
    const client = new RoomClient(`${server.url}/demo/fresh`, { schema });
    const seen: { readyState: string; asleep: boolean }[] = [];
    client.addEventListener("waking", () => seen.push({ readyState: client.readyState, asleep: client.asleep }));
    await client.ready;
    expect(seen).toEqual([{ readyState: "waking", asleep: false }]);
    expect(client.joinTime!.started).toBe(true);
    expect(client.generation).toBe(1);
    client.close();
  });

  it("tells a client of a room that doesn't exist that it's waking before closing with 4002, as the router does", async () => {
    const { server } = await start(undefined, { players: { createRooms: false } });
    const client = new RoomClient(`${server.url}/demo/missing`, { schema });
    const events: string[] = [];
    client.addEventListener("waking", () => events.push("waking"));
    client.addEventListener("close", (e) => events.push(`close ${e.code}`));
    await expect(client.ready).rejects.toMatchObject({ code: 4002 });
    expect(events).toEqual(["waking", "close 4002"]);
  });

  it("rejects a client built against a different schema with 4004, both hashes and both SDK versions", async () => {
    const { server } = await start();
    const other = defineSchema({ state: entity("counter", { n: "u16" }) });
    const hashes = `hash ${other.hash.toString(16).padStart(8, "0")} vs ${schema.hash.toString(16).padStart(8, "0")}`;
    await expect(connect(`${server.url}/demo/r1`, { schema: other })).rejects.toMatchObject({
      code: 4004,
      message: `the client's schema differs from the room build's (${hashes}; the room build's SDK is ${schema.sdk}; the client's SDK is ${other.sdk}): rebuild and redeploy the client and room together`,
    });
  });

  it("creates rooms, resolves join codes and lists public rooms over HTTP", async () => {
    const { server } = await start();
    const created = await createRoom(`${server.url}/demo/`, { public: true, joinCode: true, meta: { mode: "duel" } });
    expect(created.joinCode).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    expect(await joinByCode(`${server.url}/demo/`, created.joinCode!)).toBe(created.url);
    expect(await joinByCode(`${server.url}/demo/`, ` ${created.joinCode!.toLowerCase()} `)).toBe(created.url);
    await expect(joinByCode(`${server.url}/demo/`, "AAAAAA")).rejects.toMatchObject({ code: 404 });
    expect(await listPublic(`${server.url}/demo/`)).toEqual([]);
    const client = await connect(`${server.url}/demo/${created.id}`, { schema });
    expect(await listPublic(`${server.url}/demo/`)).toEqual([{ id: created.id, url: created.url, players: 1, maxPlayers: 64, type: "default", meta: { mode: "duel" } }]);
    client.close();
  });

  it("quick joins public rooms on disk over HTTP, and refuses it unless the project turns it on", async () => {
    const { server } = await start(undefined, { players: { quickJoin: true } });
    const base = server.url;
    const duel = await createRoom(`${base}/demo/`, { public: true, joinCode: true, meta: { mode: "duel" } });
    expect(await quickJoin(`${base}/demo/`, { meta: { mode: "duel" } })).toEqual(duel);
    const created = await quickJoin(`${base}/demo/`, { meta: { mode: "race" } });
    expect(created.id).not.toBe(duel.id);
    expect(await quickJoin(`${base}/demo/`, { meta: { mode: "race" } })).toEqual(created);

    const { server: off } = await start();
    await expect(quickJoin(`${off.url}/demo/`)).rejects.toMatchObject({ code: 403, message: expect.stringContaining("turn it on in irt.config.ts") });
  });
});

describe("room types in local mode", () => {
  const servers: { close(): Promise<void> }[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.close();
  });
  const Match = defineSchema({ state: entity("match", { points: "u32" }) });
  const match = defineRoom({ schema: Match });

  async function start(rooms: Parameters<typeof startLocalServer>[0]["rooms"]) {
    const dataDir = mkdtempSync(join(tmpdir(), "irt-types-"));
    const server = await startLocalServer({ rooms, dataDir, port: 0, settings: { players: { quickJoin: true } } });
    servers.push(server);
    return server;
  }

  it("closes a hello with 4015 when the room is of another type or the build has no such type", async () => {
    const server = await start({ default: counting, match: { room: match, maxPlayers: 2 }, chat: { native: true } });
    const base = server.url;
    const plain = await connect(`${base}/demo/r1`, { schema });
    await expect(connect(`${base}/demo/r1`, { type: "match", schema: Match })).rejects.toMatchObject({
      code: 4015,
      reason: "room r1 is of room type default, not match",
    });
    const typed = await connect(`${base}/demo/m1`, { type: "match", schema: Match });
    await expect(connect(`${base}/demo/m1`, { schema })).rejects.toMatchObject({ code: 4015 });
    await expect(connect(`${base}/demo/m2`, { type: "duel", schema: Match })).rejects.toMatchObject({
      code: 4015,
      reason: "the build has no room type duel; its types are default, match, chat",
    });
    await expect(connect(`${base}/demo/m1`, { type: "match", schema })).rejects.toMatchObject({ code: 4004 });
    const chat = await connect(`${base}/demo/c1`, { type: "chat" });
    expect(server.parent.status("demo", "m1")).toBe("active");
    const second = await connect(`${base}/demo/m1`, { type: "match", schema: Match, token: server.parent.token("demo", "bob") });
    await expect(connect(`${base}/demo/m1`, { type: "match", schema: Match, token: server.parent.token("demo", "carol") })).rejects.toMatchObject({ code: 4003 });
    for (const c of [plain, typed, chat, second]) c.close();
  });

  it("needs a type for creates and hellos when the build has no default type", async () => {
    const server = await start({ match, lobby: counting });
    const base = server.url;
    await expect(connect(`${base}/demo/r1`, { schema: Match })).rejects.toMatchObject({
      code: 4015,
      reason: "the build has no default room type; connect with one of its types: match, lobby",
    });
    await expect(createRoom(`${base}/demo/`)).rejects.toMatchObject({ code: 400, message: expect.stringContaining("the build has no default room type; name one of its types: match, lobby") });
    await expect(createRoom(`${base}/demo/`, { type: "duel" })).rejects.toMatchObject({ code: 400 });
    const { id } = await createRoom(`${base}/demo/`, { type: "match" });
    const client = await connect(`${base}/demo/${id}`, { type: "match", schema: Match });
    client.close();
  });

  it("writes a type's maxPlayers, clamped to the room size, into a new room's record, but not its retention", () => {
    const storage = new MemoryStorage();
    const parent = new LocalParent({
      rooms: { default: counting, match: { room: match, size: "large", maxPlayers: 200, retention: "1d" }, duel: { room: match, maxPlayers: 200 } },
      storage,
      signingKeys: ["k".repeat(43)],
      guestKey: "g".repeat(43),
    });
    try {
      const m = parent.createRoom("demo", { type: "match" });
      expect(storage.record("demo", m.id)).toMatchObject({ type: "match", maxPlayers: 200 });
      // The room follows its type's retention as each build declares it.
      expect(storage.record("demo", m.id)!.retention).toBeUndefined();
      // The project's standard size caps the duel type's inherited 200 at 64.
      const d = parent.createRoom("demo", { type: "duel" });
      expect(storage.record("demo", d.id)).toMatchObject({ type: "duel", maxPlayers: 64 });
      expect(storage.record("demo", d.id)!.retention).toBeUndefined();
      expect(() => parent.createRoom("demo", { type: "duel", maxPlayers: 65 })).toThrow("maxPlayers must be 1 to 64, the room size's connection limit");
      const own = parent.createRoom("demo", { type: "match", maxPlayers: 3 });
      expect(storage.record("demo", own.id)).toMatchObject({ maxPlayers: 3 });
      const plain = parent.createRoom("demo", {});
      expect(storage.record("demo", plain.id)).toMatchObject({ maxPlayers: null });
      expect(storage.record("demo", plain.id)!.type).toBeUndefined();
    } finally {
      parent.close();
    }
  });

  it("quick joins and lists public rooms of the type asked for", async () => {
    const server = await start({ default: counting, match });
    const base = server.url;
    const lobby = await createRoom(`${base}/demo/`, { public: true });
    const duel = await createRoom(`${base}/demo/`, { type: "match", public: true });
    expect(await quickJoin(`${base}/demo/`, { type: "match" })).toEqual(duel);
    expect(await quickJoin(`${base}/demo/`)).toEqual(lobby);
    await expect(quickJoin(`${base}/demo/`, { type: "duel" })).rejects.toMatchObject({ code: 400 });
    const a = await connect(`${base}/demo/${lobby.id}`, { schema });
    const b = await connect(`${base}/demo/${duel.id}`, { type: "match", schema: Match });
    expect(await listPublic(`${base}/demo/`, { type: "match" })).toEqual([{ id: duel.id, url: duel.url, players: 1, maxPlayers: 64, type: "match", meta: null }]);
    expect((await listPublic(`${base}/demo/`)).map((r) => r.type).sort()).toEqual(["default", "match"]);
    a.close();
    b.close();
  });
});

async function until(test: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}
