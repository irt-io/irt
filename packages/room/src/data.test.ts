import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dataClient, type DataOptions } from "@irtio/client";
import { Collection, DataCache, DataError, type DataOp, type EntryFile, type FileInfo, PlayerData } from "@irtio/protocol";
import { createTestHost } from "@irtio/testing";
import { describe, expect, it } from "vitest";
import { type DataCaller, fileOperation, LocalData, periodName } from "./data.js";
import { decodeFrame, encodeFrame, type HostFrame, ROOM_HOST_VERSION } from "./frames.js";
import { RoomHost } from "./host.js";
import { IDLE_HIBERNATE } from "./local.js";
import { defineRoom, type Room } from "./index.js";
import { startLocalServer } from "./server.js";

const CASES = new URL("../../../tests/data/", import.meta.url);

interface Case {
  name: string;
  config: unknown;
  refused?: boolean;
  steps: { caller: DataCaller; at?: number; request: unknown; expect: unknown; upload?: string }[];
}

/** The project ID the conformance cases' file keys are under. */
const PROJECT_ID = "0b5f3c1e-8f2a-4d6b-9c3e-1a2b3c4d5e6f";

/** Replaces `"$prev.<path>"` with that field of the previous result and `"$put.<path>"` with the last file.put's, `.` going into objects, and `"$fill:<n>"` with n x's. */
function substitute(v: unknown, prev: unknown, put?: unknown): unknown {
  if (typeof v === "string") {
    const path = (from: unknown, p: string) => p.split(".").reduce<unknown>((at, k) => (at as Record<string, unknown> | undefined)?.[k], from);
    if (v.startsWith("$prev.")) return path(prev, v.slice(6));
    if (v.startsWith("$put.")) return path(put, v.slice(5));
    if (v.startsWith("$fill:")) return "x".repeat(Number(v.slice(6)));
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => substitute(x, prev, put));
  if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substitute(x, prev, put)]));
  return v;
}

/** Where `actual` differs from `expected`, `"*"` matching any value that's present, or undefined when it doesn't. */
function mismatch(actual: unknown, expected: unknown, at: string): string | undefined {
  if (expected === "*") return actual === undefined ? `${at} is missing` : undefined;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return `${at} is ${JSON.stringify(actual)}, not an array`;
    if (actual.length !== expected.length) return `${at} has ${actual.length} items, not ${expected.length}: ${JSON.stringify(actual)}`;
    for (let i = 0; i < expected.length; i++) {
      const m = mismatch(actual[i], expected[i], `${at}[${i}]`);
      if (m) return m;
    }
    return undefined;
  }
  if (typeof expected === "object" && expected !== null) {
    if (typeof actual !== "object" || actual === null || Array.isArray(actual)) return `${at} is ${JSON.stringify(actual)}`;
    const a = actual as Record<string, unknown>;
    const e = expected as Record<string, unknown>;
    const extra = Object.keys(a).filter((k) => a[k] !== undefined && !(k in e));
    if (extra.length) return `${at} has ${extra.join(", ")}, which isn't expected: ${JSON.stringify(actual)}`;
    for (const k of Object.keys(e)) {
      const m = mismatch(a[k], e[k], `${at}.${k}`);
      if (m) return m;
    }
    return undefined;
  }
  return actual === expected ? undefined : `${at} is ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`;
}

describe("the data service conformance cases", () => {
  const files = readdirSync(CASES).filter((f) => f.endsWith(".json"));
  it("are there to run", () => expect(files.length).toBeGreaterThan(10));
  for (const file of files) {
    const c = JSON.parse(readFileSync(new URL(file, CASES), "utf8")) as Case;
    it(`${file}: ${c.name}`, () => {
      let now = 0;
      const data = new LocalData({ now: () => now });
      data.configure("demo", c.config as never, c.refused, PROJECT_ID);
      let prev: unknown;
      let put: unknown;
      c.steps.forEach((s, i) => {
        if (s.at !== undefined) now = s.at;
        const request = substitute(s.request, prev, put);
        const op = JSON.parse(JSON.stringify(request)) as { op?: unknown };
        const reply = typeof op.op === "string" && op.op.startsWith("file.") ? data.file("demo", s.caller, op) : data.query("demo", s.caller, op);
        const m = mismatch(reply, substitute(s.expect, undefined), "reply");
        if (m) throw new Error(`step ${i + 1}, ${JSON.stringify(s.request).slice(0, 200)}: ${m}`);
        prev = reply.ok ? reply.result : undefined;
        if (op.op === "file.put") put = prev;
        if (s.upload !== undefined) {
          const { url, headers } = put as { url: string; headers: Record<string, string> };
          const written = data.bucket(url, { method: "PUT", headers, body: new TextEncoder().encode(s.upload) });
          if (written.status !== 200) throw new Error(`step ${i + 1}: the upload answered ${written.status}`);
        }
      });
      data.close();
    });
  }
});

const HELLO_SHA256 = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

/** Names an object for `text` in demo's maps and writes it to LocalData's bucket, as the room SDK does. */
function localPut(data: LocalData, caller: DataCaller, text: string): string {
  const bytes = new TextEncoder().encode(text);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const put = data.file("demo", caller, { op: "file.put", collection: "maps", field: "data", bytes: bytes.length, sha256 }) as { result: { key: string; url: string; headers: Record<string, string> } };
  expect(data.bucket(put.result.url, { method: "PUT", headers: put.result.headers, body: bytes }).status).toBe(200);
  return put.result.key;
}

/** Reads an object of demo's maps from LocalData's bucket. */
function localGet(data: LocalData, caller: DataCaller, key: string): { status: number; body: Uint8Array } {
  const got = data.file("demo", caller, { op: "file.get", collection: "maps", key }) as { result: { url: string } };
  return data.bucket(got.result.url);
}

describe("the local implementation", () => {
  it("refuses clients' reads under a clientRead it doesn't know, as settings it wasn't given are unchecked", () => {
    const data = new LocalData({ now: () => 0 });
    data.configure("demo", { collections: { games: { clientRead: "all" } } } as never);
    const ada = { kind: "client", player: "ada" } as const;
    expect(data.query("demo", ada, { op: "entry.list", collection: "games" })).toMatchObject({ ok: false, error: { code: "E_FORBIDDEN" } });
    expect(data.query("demo", ada, { op: "entry.get", collection: "games", id: "x" })).toMatchObject({ ok: false, error: { code: "E_FORBIDDEN" } });
    expect(data.query("demo", { kind: "server" }, { op: "entry.list", collection: "games" })).toMatchObject({ ok: true });
  });

  it("expires a guest's player-scoped entries with their player data, 90 days after either was last written", () => {
    const day = 24 * 3600_000;
    let now = 0;
    const data = new LocalData({ now: () => now });
    data.configure("demo", { collections: { inventory: { scope: "player" } } });
    const server = { kind: "server" } as const;
    const item = (player: string, value: number) => data.query("demo", server, { op: "entry.put", collection: "inventory", player, id: "sword", value });
    for (const player of ["guest:old", "guest:active", "ada"]) {
      item(player, 1);
      data.query("demo", server, { op: "player.set", player, key: "k", value: 1 });
    }
    now = 80 * day;
    item("guest:active", 2);
    now = 91 * day;
    const entry = (player: string) => data.query("demo", server, { op: "entry.get", collection: "inventory", player, id: "sword" });
    const saved = (player: string) => data.query("demo", server, { op: "player.get", player, key: "k" });
    expect(entry("guest:old")).toEqual({ ok: true, result: null });
    expect(saved("guest:old")).toEqual({ ok: true, result: null });
    expect(entry("guest:active")).toMatchObject({ ok: true, result: { value: 2 } });
    expect(saved("guest:active")).toMatchObject({ ok: true, result: { value: 1 } });
    expect(entry("ada")).toMatchObject({ ok: true, result: { value: 1 } });
  });

  it("keeps files in a directory across restarts, adding the files column to a data file from before files", () => {
    const dir = mkdtempSync(join(tmpdir(), "irt-files-"));
    const path = join(dir, "data.sqlite");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE entries (
      project TEXT NOT NULL, collection TEXT NOT NULL, period TEXT NOT NULL, id TEXT NOT NULL,
      value TEXT, bytes BLOB, meta TEXT NOT NULL, score REAL, owner TEXT,
      version INTEGER NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
      PRIMARY KEY (project, collection, period, id)
    )`);
    old.close();
    const room = { kind: "room", room: "r" } as const;
    const open = () => {
      const data = new LocalData({ path, files: join(dir, "files"), now: () => 0 });
      data.configure("demo", { collections: { maps: { files: { data: {} } } } });
      return data;
    };
    const first = open();
    const key = localPut(first, room, "hello");
    expect(first.query("demo", room, { op: "entry.put", collection: "maps", id: "m", value: 1, files: { data: { key } } })).toMatchObject({ ok: true });
    first.close();
    const second = open();
    expect(new TextDecoder().decode(localGet(second, room, key).body)).toBe("hello");
    expect(second.query("demo", room, { op: "file.get", collection: "maps", key })).toMatchObject({ ok: false, error: { code: "E_INVALID" } });
    second.close();
  });

  it("refuses a created or updated cursor without a value", () => {
    const data = new LocalData({ now: () => 0 });
    data.configure("demo", { collections: { levels: {} } });
    for (const o of ["created", "-updated"]) {
      const after = Buffer.from(JSON.stringify({ o, v: null, i: "x" })).toString("base64url");
      expect(data.query("demo", { kind: "server" }, { op: "entry.list", collection: "levels", order: o, after })).toMatchObject({ ok: false, error: { code: "E_INVALID" } });
    }
  });
});

describe("the room's data cache", () => {
  const local = () => {
    let now = 0;
    const data = new LocalData({ now: () => now });
    data.configure("demo", { collections: { levels: {} } });
    const query = async (op: DataOp) => {
      const r = data.query("demo", { kind: "room", room: "r" }, JSON.parse(JSON.stringify(op)));
      if (!r.ok) throw new DataError(r.error.code, r.error.message);
      return r.result;
    };
    return { query, cache: new DataCache(() => now), tick: (ms: number) => (now += ms) };
  };

  it("stays bounded through many puts, writes and reads", async () => {
    const { query, cache, tick } = local();
    const levels = new Collection(query, "levels", cache);
    const ada = new PlayerData(query, () => "ada", cache);
    for (let i = 0; i < 3000; i++) {
      await levels.put({ value: i });
      await levels.put({ id: `l${i}`, value: i });
      await levels.get(`l${i}`);
      await ada.set(`k${i % 200}`, i);
      tick(10);
    }
    expect(cache.size).toBeLessThanOrEqual(1024);
  });

  it("holds null for a value set as undefined, as the data service stores it", async () => {
    const { query, cache } = local();
    const ada = new PlayerData(query, () => "ada", cache);
    await ada.set("k", undefined);
    expect(await ada.get("k")).toEqual({ value: null, version: 1 });
    await ada.refresh();
    expect(await ada.get("k")).toEqual({ value: null, version: 1 });
  });
});

describe("leaderboard periods", () => {
  it("name days, ISO weeks and months in UTC", () => {
    const at = (iso: string) => Date.parse(iso);
    expect(periodName("day", at("2026-11-06T23:59:59Z"))).toBe("day:2026-11-06");
    expect(periodName("week", at("2026-11-06T12:00:00Z"))).toBe("week:2026-W45");
    expect(periodName("week", at("2026-11-08T23:59:59Z"))).toBe("week:2026-W45");
    expect(periodName("week", at("2026-11-09T00:00:00Z"))).toBe("week:2026-W46");
    expect(periodName("week", at("2027-01-01T00:00:00Z"))).toBe("week:2026-W53");
    expect(periodName("week", at("2025-12-29T00:00:00Z"))).toBe("week:2026-W01");
    expect(periodName("week", at("2021-01-03T00:00:00Z"))).toBe("week:2020-W53");
    expect(periodName("month", at("2026-12-31T23:59:59Z"))).toBe("month:2026-12");
  });
});

const DATA = {
  player: { clientWrite: ["settings"] },
  collections: {
    levels: { clientRead: true, clientWrite: "own" as const },
    inventory: { scope: "player" as const, clientRead: true, clientWrite: "own" as const },
    chunks: { scope: "room" as const },
    highscores: { clientRead: true, clientWrite: "own" as const, leaderboard: { periods: ["all" as const, "week" as const] } },
  },
};

/** Posts `message` to a room's fetch as JSON and resolves with the JSON it answers. */
async function ask(room: { fetch(input: string, init?: RequestInit): Promise<Response> }, message: unknown): Promise<unknown> {
  return (await room.fetch("/", { method: "POST", body: JSON.stringify(message) })).json();
}

/** A room whose fetch runs data calls, so a test can drive them one at a time. */
const dataRoom = defineRoom({
  async onJoin(conn, { room }) {
    conn.data.save = (await room.playerData(conn.player).get("save"))?.value ?? null;
    room.send(conn, { save: conn.data.save });
  },
  async fetch(request, { room }) {
    return Response.json((await answer(room, await request.json())) ?? null);
  },
});

async function answer(room: Room, message: unknown): Promise<unknown> {
  const m = message as { do: string; key?: string; value?: unknown; version?: number; by?: number; once?: string };
  const data = room.playerData("ada");
  try {
    if (m.do === "get") return (await data.get(m.key!)) ?? null;
    if (m.do === "set") return await data.set(m.key!, m.value, { version: m.version });
    if (m.do === "increment") return await data.increment(m.key!, m.by);
    if (m.do === "delete") return await data.delete(m.key!);
    if (m.do === "refresh") return await data.refresh();
    if (m.do === "entry") return (await room.collection("levels").get(m.key!)) ?? null;
    if (m.do === "put") return await room.collection("levels").put({ id: m.key, value: m.value, owner: "ada" });
    if (m.do === "submit") return await room.leaderboard("highscores").submit("ada", m.value as number, { meta: { name: "Ada" } });
    if (m.do === "top") return await room.leaderboard("highscores").top({ period: "week" });
    if (m.do === "chunk") return (await room.collection("chunks").get(m.key!)) ?? null;
    if (m.do === "put chunk") return await room.collection("chunks").put({ id: m.key, value: m.value, once: m.once });
    if (m.do === "item") return (await room.collection("inventory").of(m.value as string).get(m.key!)) ?? null;
    if (m.do === "put item") return await room.collection("inventory").of(m.value as string).put({ id: m.key, value: m.value });
    if (m.do === "global of") return await room.collection("levels").of("ada").put({ id: "castle", value: 1 });
    if (m.do === "unnamed item") return (await room.collection("inventory").get(m.key!)) ?? null;
  } catch (e) {
    if (e instanceof DataError) return { code: e.code };
    throw e;
  }
  return null;
}

describe("room data calls", () => {
  it("read and write player data, entries and leaderboards through the parent", async () => {
    const host = createTestHost(dataRoom, { settings: { data: DATA }, startAt: Date.UTC(2026, 10, 6, 12) });
    const room = host.room("r");
    await host.playerData("ada").set("save", { level: 3 });
    expect(await ask(room, { do: "get", key: "save" })).toEqual({ value: { level: 3 }, version: 1 });
    expect(await ask(room, { do: "set", key: "save", value: { level: 4 }, version: 1 })).toEqual({ version: 2 });
    expect(await ask(room, { do: "set", key: "save", value: { level: 5 }, version: 1 })).toEqual({ code: "E_VERSION" });
    expect(await ask(room, { do: "increment", key: "coins", by: 5 })).toBe(5);
    expect(await ask(room, { do: "put", key: "castle", value: { tiles: [] } })).toEqual({ id: "castle", version: 1 });
    expect(await ask(room, { do: "entry", key: "castle" })).toMatchObject({ id: "castle", value: { tiles: [] }, owner: "ada" });
    expect(await ask(room, { do: "submit", value: 1200 })).toEqual([
      { period: "all", score: 1200 },
      { period: "week:2026-W45", score: 1200 },
    ]);
    expect(await ask(room, { do: "top" })).toEqual({ entries: [{ rank: 1, player: "ada", score: 1200, meta: { name: "Ada" }, updated: host.clock.wall() }], next: null });
    expect(await host.playerData("ada").get("save")).toEqual({ value: { level: 4 }, version: 2 });
    expect(await host.leaderboard("highscores").around("ada")).toMatchObject({ rank: 1 });
    expect(await host.leaderboard("highscores").delete("ada")).toBe(true);
    expect(await host.leaderboard("highscores").around("ada")).toBeUndefined();
    expect(await ask(room, { do: "top" })).toEqual({ entries: [], next: null });
    expect(await host.leaderboard("highscores").delete("ada")).toBe(false);
  });

  it("answer a get from memory within 5 s of the room's last read or write of the key", async () => {
    const host = createTestHost(dataRoom, { settings: { data: DATA } });
    const room = host.room("r");
    const ada = host.playerData("ada");
    await ada.set("k", 1);
    expect(await ask(room, { do: "get", key: "k" })).toEqual({ value: 1, version: 1 });
    await ada.set("k", 2);
    expect(await ask(room, { do: "get", key: "k" })).toEqual({ value: 1, version: 1 });
    await host.advance(5000);
    expect(await ask(room, { do: "get", key: "k" })).toEqual({ value: 2, version: 2 });
    await ada.set("k", 3);
    await ask(room, { do: "refresh" });
    expect(await ask(room, { do: "get", key: "k" })).toEqual({ value: 3, version: 3 });
    await ask(room, { do: "set", key: "k", value: 10 });
    await ada.set("k", 11);
    expect(await ask(room, { do: "get", key: "k" })).toEqual({ value: 10, version: 4 });
    await ask(room, { do: "delete", key: "k" });
    expect(await ask(room, { do: "get", key: "k" })).toBeNull();
    expect(await ask(room, { do: "increment", key: "n", by: 2 })).toBe(2);
    expect(await ask(room, { do: "get", key: "n" })).toEqual({ value: 2, version: 1 });
  });

  it("show a room's own entry writes at once", async () => {
    const host = createTestHost(dataRoom, { settings: { data: DATA } });
    const room = host.room("r");
    expect(await ask(room, { do: "entry", key: "castle" })).toBeNull();
    await ask(room, { do: "put", key: "castle", value: 1 });
    expect(await ask(room, { do: "entry", key: "castle" })).toMatchObject({ value: 1, version: 1 });
  });

  it("keep a room-scoped collection's entries per room, which the server API reads by room", async () => {
    const host = createTestHost(dataRoom, { settings: { data: DATA } });
    expect(await ask(host.room("r1"), { do: "put chunk", key: "0:0", value: "grass" })).toEqual({ id: "0:0", version: 1 });
    expect(await ask(host.room("r2"), { do: "chunk", key: "0:0" })).toBeNull();
    expect(await ask(host.room("r1"), { do: "chunk", key: "0:0" })).toMatchObject({ value: "grass", owner: null });
    expect(await host.query({ op: "entry.get", collection: "chunks", room: "r1", id: "0:0" })).toMatchObject({ ok: true, result: { value: "grass" } });
    expect(await host.query({ op: "entry.get", collection: "chunks", room: "r1", incarnation: 1, id: "0:0" })).toMatchObject({ ok: true, result: { value: "grass" } });
    expect(await host.query({ op: "entry.get", collection: "chunks", room: "r3", id: "0:0" })).toEqual({ ok: true, result: null });
    expect(await host.query({ op: "entry.put", collection: "chunks", room: "r1", id: "0:0", value: 1 })).toMatchObject({ ok: false, error: { code: "E_FORBIDDEN" } });
  });

  it("delete a deleted room's room-scoped entries, which a room created again in the same millisecond would otherwise have", async () => {
    const host = createTestHost(dataRoom, { settings: { data: DATA, rooms: { retention: "none" } } });
    const room = host.room("r1");
    const incarnation = host.clock.wall();
    expect(await ask(room, { do: "put chunk", key: "0:0", value: "grass", once: "dig" })).toEqual({ id: "0:0", version: 1 });
    await host.advance(IDLE_HIBERNATE + 1000);
    expect(room.status).toBe("not created");
    const caller: DataCaller = { kind: "room", room: "r1", generation: 1, incarnation };
    expect(await host.query({ op: "entry.get", collection: "chunks", id: "0:0" }, caller)).toEqual({ ok: true, result: null });
    expect(await host.query({ op: "entry.put", collection: "chunks", id: "0:0", value: "sand", once: "dig" }, caller)).toEqual({ ok: true, result: { id: "0:0", version: 1 } });
  });

  it("reach a player-scoped collection's entries through of, cached apart for each player", async () => {
    const host = createTestHost(dataRoom, { settings: { data: DATA } });
    const room = host.room("r");
    await host.collection("inventory").of("bob").put({ id: "sword", value: "bob's" });
    expect(await ask(room, { do: "put item", key: "sword", value: "ada" })).toEqual({ id: "sword", version: 1 });
    expect(await ask(room, { do: "item", key: "sword", value: "ada" })).toMatchObject({ value: "ada", owner: "ada" });
    expect(await ask(room, { do: "item", key: "sword", value: "bob" })).toMatchObject({ value: "bob's", owner: "bob" });
    expect(await ask(room, { do: "unnamed item", key: "sword" })).toEqual({ code: "E_INVALID" });
    expect(() => host.collection("inventory").of("bot:1")).toThrow(DataError);
    await expect(host.collection("levels").of("ada").get("castle")).rejects.toMatchObject({ code: "E_INVALID" });
    await expect(room.fetch("/", { method: "POST", body: JSON.stringify({ do: "global of" }) }).then((r) => r.json())).resolves.toEqual({ code: "E_INVALID" });
  });

  it("load a player's data in onJoin", async () => {
    const host = createTestHost(dataRoom, { settings: { data: DATA } });
    await host.playerData("ada").set("save", { level: 7 });
    const c = await host.room("r").connect({ player: "ada" });
    c.expectMessage({ save: { level: 7 } });
  });

  it("send query frames and take query-reply frames", async () => {
    const room = { project: "p", id: "r", generation: 2 };
    for (const f of [
      { type: "query", room, request: 7, json: '{"op":"player.get","player":"ada","key":"save"}' },
      { type: "query-reply", room, request: 7, json: '{"ok":true,"result":null}' },
    ] as const) {
      expect(decodeFrame(encodeFrame(f).subarray(4))).toEqual(f);
    }
    const frames: HostFrame[] = [];
    let got: unknown;
    const host = new RoomHost(
      {
        default: defineRoom({
          async onCreate({ room: r }) {
            got = await r.playerData("ada").get("save");
          },
        }),
      },
      (f) => frames.push(f),
    );
    host.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    host.handle({ type: "start-room", room, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const query = frames.find((f) => f.type === "query");
    expect(query).toMatchObject({ type: "query", room, json: '{"op":"player.get","player":"ada","key":"save"}' });
    host.handle({ type: "query-reply", room, request: (query as { request: number }).request, json: '{"ok":true,"result":{"value":{"level":2},"version":4}}' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    host.close();
    expect(got).toEqual({ value: { level: 2 }, version: 4 });
    expect(frames.some((f) => f.type === "room-started")).toBe(true);
  });
});

const MAPS = { collections: { maps: { files: { data: {}, thumb: { maxBytes: 4 } } }, chunks: { scope: "room" as const, files: { data: {} } } } };

/** A room whose fetch puts and reads entries' files, so a test can drive them one at a time. */
const filesRoom = defineRoom({
  async fetch(request, { room }) {
    const m = (await request.json()) as { do: string; id: string; text?: string; field?: string; keep?: boolean; collection?: string };
    const maps = room.collection(m.collection ?? "maps");
    try {
      if (m.do === "put") {
        const files: Record<string, Uint8Array | FileInfo> = {};
        if (m.text !== undefined) files[m.field ?? "data"] = new TextEncoder().encode(m.text);
        if (m.keep) files.data = (await maps.get(m.id))!.files!.data!;
        return Response.json(await maps.put({ id: m.id, value: 1, files }));
      }
      if (m.do === "put value") return Response.json(await maps.put({ id: m.id, value: 2 }));
      if (m.do === "read") {
        const e = await maps.get(m.id);
        const files = e?.files ?? {};
        return Response.json(Object.fromEntries(await Promise.all(Object.entries(files).map(async ([f, file]) => [f, { size: file.size, text: new TextDecoder().decode(await file.bytes()) }]))));
      }
      if (m.do === "url") return Response.json(await (await maps.get(m.id))!.files!.data!.url({ expiresIn: (m as { expiresIn?: number }).expiresIn }));
      if (m.do === "list") return Response.json((await maps.list()).entries.map((e) => Object.keys(e.files ?? {})));
      if (m.do === "stale") {
        const e = await maps.get(m.id);
        await maps.put({ id: m.id, value: 3, files: {} });
        return Response.json({ key: e!.files!.data!.key, text: new TextDecoder().decode(await e!.files!.data!.bytes()) });
      }
    } catch (e) {
      if (e instanceof DataError) return Response.json({ code: e.code });
      throw e;
    }
    return Response.json(null);
  },
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const LEVELS = { collections: { levels: { clientRead: true, files: { map: {}, thumb: { public: true } } } } };

/** A room whose fetch puts a level with a thumbnail and a map, or drops its files, and answers with its files. */
const levelsRoom = defineRoom({
  async fetch(request, { room }) {
    const m = (await request.json()) as { do: string };
    const levels = room.collection("levels");
    if (m.do === "drop") await levels.put({ id: "castle", value: 1, files: {} });
    else await levels.put({ id: "castle", value: 1, files: { thumb: PNG, map: new TextEncoder().encode("<svg></svg>") } });
    return Response.json((await levels.get("castle"))?.files ?? null);
  },
});

describe("public files", () => {
  it("have a publicUrl in room code and in the server API's reads, which LocalData's bucket answers until the entry drops the file", async () => {
    const host = createTestHost(levelsRoom, { settings: { data: LEVELS } });
    const files = (await ask(host.room("r"), { do: "put" })) as Record<string, FileInfo>;
    const ulid = files.thumb!.key.split("/").at(-1);
    expect(files.thumb!.publicUrl).toBe(`http://bucket.irt.localhost/_irt/files/${ulid}`);
    expect(files.map!.publicUrl).toBeUndefined();
    expect((await host.collection("levels").get("castle"))?.files?.thumb?.publicUrl).toBe(files.thumb!.publicUrl);
    const served = host.parent.data.bucket(files.thumb!.publicUrl!);
    expect(served).toEqual({ status: 200, body: PNG });
    expect(host.parent.data.bucket(`http://bucket.irt.localhost/_irt/files/${files.map!.key.split("/").at(-1)}`).status).toBe(404);
    await ask(host.room("r"), { do: "drop" });
    expect(host.parent.data.bucket(files.thumb!.publicUrl!).status).toBe(404);
  });

  it("are served by irt dev at the publicUrl, an image inline and anything else as a download", async () => {
    const server = await startLocalServer({ room: levelsRoom, dataDir: mkdtempSync(join(tmpdir(), "irt-public-")), port: 0, settings: { data: LEVELS } });
    try {
      const data = server.parent.data;
      data.configure("demo", LEVELS);
      const room: DataCaller = { kind: "room", room: "r" };
      const put = (field: string, bytes: Uint8Array) => {
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const named = data.file("demo", room, { op: "file.put", collection: "levels", field, bytes: bytes.length, sha256 }) as { result: { key: string; url: string; headers: Record<string, string> } };
        expect(data.bucket(named.result.url, { method: "PUT", headers: named.result.headers, body: bytes }).status).toBe(200);
        return named.result.key;
      };
      const svg = new TextEncoder().encode("<svg></svg>");
      const thumb = put("thumb", PNG);
      expect(data.query("demo", room, { op: "entry.put", collection: "levels", id: "a", value: 1, files: { thumb: { key: thumb } } })).toMatchObject({ ok: true });
      const page = put("thumb", svg);
      expect(data.query("demo", room, { op: "entry.put", collection: "levels", id: "b", value: 1, files: { thumb: { key: page } } })).toMatchObject({ ok: true });
      const got = data.query("demo", room, { op: "entry.get", collection: "levels", id: "a" }) as { result: { files: { thumb: { publicUrl: string } } } };
      expect(got.result.files.thumb.publicUrl).toBe(`${server.url}/_irt/files/${thumb.split("/").at(-1)}`);

      const image = await fetch(got.result.files.thumb.publicUrl);
      expect(image.status).toBe(200);
      expect(image.headers.get("content-type")).toBe("image/png");
      expect(image.headers.get("content-disposition")).toBeNull();
      expect(image.headers.get("access-control-allow-origin")).toBe("*");
      expect(new Uint8Array(await image.arrayBuffer())).toEqual(PNG);
      const download = await fetch(`${server.url}/_irt/files/${page.split("/").at(-1)}`);
      expect(download.headers.get("content-type")).toBe("application/octet-stream");
      expect(download.headers.get("content-disposition")).toBe("attachment");
      expect(download.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect((await fetch(`${server.url}/_irt/files/01JD6Z8W5M3K9QX2R7T4V6N8BC`)).status).toBe(404);
      expect((await fetch(`${server.url}/_irt/files/x`, { method: "POST" })).status).toBe(405);
    } finally {
      await server.close();
    }
  });

  it("are under the server's public address, or a reachable one when it listens on every interface", async () => {
    const publicUrlOf = async (options: { publicUrl?: string; hostname?: string }) => {
      const server = await startLocalServer({ room: levelsRoom, dataDir: mkdtempSync(join(tmpdir(), "irt-public-")), port: 0, settings: { data: LEVELS }, ...options });
      try {
        const data = server.parent.data;
        data.configure("demo", LEVELS);
        const room: DataCaller = { kind: "room", room: "r" };
        const sha256 = createHash("sha256").update(PNG).digest("hex");
        const named = data.file("demo", room, { op: "file.put", collection: "levels", field: "thumb", bytes: PNG.length, sha256 }) as { result: { key: string; url: string; headers: Record<string, string> } };
        data.bucket(named.result.url, { method: "PUT", headers: named.result.headers, body: PNG });
        data.query("demo", room, { op: "entry.put", collection: "levels", id: "a", value: 1, files: { thumb: { key: named.result.key } } });
        const got = data.query("demo", room, { op: "entry.get", collection: "levels", id: "a" }) as { result: { files: { thumb: { publicUrl: string } } } };
        return new URL(got.result.files.thumb.publicUrl);
      } finally {
        await server.close();
      }
    };
    expect((await publicUrlOf({ publicUrl: "https://game.example.com/" })).origin).toBe("https://game.example.com");
    const everywhere = await publicUrlOf({ hostname: "0.0.0.0" });
    expect(everywhere.hostname).not.toBe("0.0.0.0");
    expect(everywhere.pathname).toMatch(/^\/_irt\/files\/[0-9A-Z]{26}$/);
  });
});

describe("room files", () => {
  it("put a file with an entry, keep it through puts, read it back, and drop it", async () => {
    const host = createTestHost(filesRoom, { settings: { data: MAPS } });
    const room = host.room("r");
    expect(await ask(room, { do: "put", id: "m1", text: "hello" })).toEqual({ id: "m1", version: 1 });
    expect(await ask(room, { do: "read", id: "m1" })).toEqual({ data: { size: 5, text: "hello" } });
    expect(await ask(room, { do: "put value", id: "m1" })).toEqual({ id: "m1", version: 2 });
    expect(await ask(room, { do: "read", id: "m1" })).toEqual({ data: { size: 5, text: "hello" } });
    expect(await ask(room, { do: "put", id: "m1", keep: true, text: "abc", field: "thumb" })).toEqual({ id: "m1", version: 3 });
    expect(await ask(room, { do: "read", id: "m1" })).toEqual({ data: { size: 5, text: "hello" }, thumb: { size: 3, text: "abc" } });
    expect(await ask(room, { do: "list" })).toEqual([["data", "thumb"]]);
    expect(await ask(room, { do: "put", id: "m1", text: "too big", field: "thumb" })).toEqual({ code: "E_INVALID" });
    expect(await ask(room, { do: "put", id: "m1" })).toEqual({ id: "m1", version: 4 });
    expect(await ask(room, { do: "read", id: "m1" })).toEqual({});
    expect(await ask(room, { do: "put", id: "c1", text: "chunk", collection: "chunks" })).toEqual({ id: "c1", version: 1 });
    expect(await ask(room, { do: "read", id: "c1", collection: "chunks" })).toEqual({ data: { size: 5, text: "chunk" } });
    expect(await ask(host.room("other"), { do: "read", id: "c1", collection: "chunks" })).toEqual({});
  });

  it("read a replaced file for an hour, then answer E_NOT_FOUND", async () => {
    const host = createTestHost(filesRoom, { settings: { data: MAPS } });
    const room = host.room("r");
    await ask(room, { do: "put", id: "m1", text: "hello" });
    const { key, text } = (await ask(room, { do: "stale", id: "m1" })) as { key: string; text: string };
    expect(text).toBe("hello");
    const caller: DataCaller = { kind: "room", room: "r" };
    expect(host.parent.data.file(host.project, caller, { op: "file.get", collection: "maps", key })).toMatchObject({ ok: true, result: { key, bytes: 5, sha256: HELLO_SHA256 } });
    await host.advance(3600_000 + 1);
    // The sweep runs on the first call of each hour.
    await host.query({ op: "player.get", player: "ada", key: "k" });
    expect(host.parent.data.file(host.project, caller, { op: "file.get", collection: "maps", key })).toMatchObject({ ok: false, error: { code: "E_NOT_FOUND" } });
  });

  it("can't be written by the server API, which keeps an entry's files when it puts without them", async () => {
    const host = createTestHost(filesRoom, { settings: { data: MAPS } });
    await ask(host.room("r"), { do: "put", id: "m1", text: "hello" });
    await expect(host.collection("maps").put({ id: "m1", value: 5, files: { data: new Uint8Array(1) } })).rejects.toMatchObject({ code: "E_FORBIDDEN" });
    expect(await host.collection("maps").put({ id: "m1", value: 5 })).toEqual({ id: "m1", version: 2 });
    expect(await host.collection("maps").get("m1")).toMatchObject({ value: 5, files: { data: { size: 5 } } });
    expect(await ask(host.room("r"), { do: "read", id: "m1" })).toEqual({ data: { size: 5, text: "hello" } });
  });

  it("check a file read against its entry's size and SHA-256", async () => {
    const hello = new TextEncoder().encode("hello");
    const pointer = { key: "k", bytes: 5, sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" };
    const query = async () => ({ id: "m", value: 1, meta: {}, score: null, owner: null, version: 1, created: 0, updated: 0, files: { data: pointer } });
    let stored = hello;
    const transport = { put: () => Promise.reject(new Error("unused")), get: async () => stored, url: () => Promise.reject(new Error("unused")), abort: async () => {} };
    const maps = new Collection<EntryFile>(query, "maps", undefined, undefined, transport);
    const file = (await maps.get("m"))!.files!.data!;
    expect(file).toMatchObject({ key: "k", size: 5 });
    expect(await file.bytes()).toEqual(hello);
    stored = new TextEncoder().encode("hellO");
    await expect(file.bytes()).rejects.toMatchObject({ code: "E_UNAVAILABLE" });
    stored = new TextEncoder().encode("hello!");
    await expect(file.bytes()).rejects.toMatchObject({ code: "E_UNAVAILABLE" });
  });

  it("keep their own copy of a file in memory", () => {
    const data = new LocalData({ now: () => 0 });
    data.configure("demo", { collections: { maps: { files: { data: {} } } } });
    const room = { kind: "room", room: "r" } as const;
    const bytes = new TextEncoder().encode("hello");
    const put = data.file("demo", room, { op: "file.put", collection: "maps", field: "data", bytes: 5, sha256: HELLO_SHA256 }) as { result: { key: string; url: string; headers: Record<string, string> } };
    data.bucket(put.result.url, { method: "PUT", headers: put.result.headers, body: bytes });
    bytes[0] = 0;
    const read = () => localGet(data, room, put.result.key).body;
    read()[1] = 0;
    expect(new TextDecoder().decode(read())).toBe("hello");
  });

  it("take only the bytes, headers and one write a local URL was signed for, until it expires", () => {
    let now = 1000;
    const data = new LocalData({ now: () => now });
    data.configure("demo", { collections: { maps: { files: { data: {} } } } });
    const room = { kind: "room", room: "r" } as const;
    const put = data.file("demo", room, { op: "file.put", collection: "maps", field: "data", bytes: 5, sha256: HELLO_SHA256 }) as { result: { key: string; url: string; headers: Record<string, string> } };
    const { url, headers, key } = put.result;
    expect(headers).toEqual({ "content-length": "5", "content-type": "application/octet-stream", "if-none-match": "*", "x-amz-checksum-sha256": "LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ=" });
    const enc = (t: string) => new TextEncoder().encode(t);
    const { "if-none-match": _, ...unconditional } = headers;
    expect(data.bucket(url, { method: "PUT", headers: { ...headers, "content-type": "text/html" }, body: enc("hello") }).status).toBe(403);
    expect(data.bucket(url, { method: "PUT", headers: { ...headers, "cache-control": "max-age=999999" }, body: enc("hello") }).status).toBe(403);
    expect(data.bucket(url, { method: "PUT", headers: { ...headers, "content-length": "6" }, body: enc("hello") }).status).toBe(403);
    expect(data.bucket(url, { method: "PUT", headers, body: enc("hello!") }).status).toBe(403);
    expect(data.bucket(url, { method: "PUT", headers: unconditional, body: enc("hello") }).status).toBe(403);
    expect(data.bucket(url.replace("signature=", "signature=0"), { method: "PUT", headers, body: enc("hello") }).status).toBe(403);
    expect(data.bucket(url, { method: "PUT", headers: { ...headers, "x-amz-checksum-sha256": createHash("sha256").update("world").digest("base64") }, body: enc("world") }).status).toBe(403);
    expect(data.bucket(url, { method: "PUT", headers, body: enc("world") }).status).toBe(400);
    // Never written: a write can't take it, after its version is checked.
    expect(data.query("demo", room, { op: "entry.put", collection: "maps", id: "m", value: 1, files: { data: { key } } })).toMatchObject({ ok: false, error: { code: "E_INVALID", message: expect.stringContaining("wasn't uploaded") } });
    expect(data.bucket(url, { method: "PUT", headers, body: enc("hello") }).status).toBe(200);
    expect(data.bucket(url, { method: "PUT", headers, body: enc("hello") }).status).toBe(412);
    expect(data.query("demo", room, { op: "entry.put", collection: "maps", id: "m", value: 1, files: { data: { key } } })).toMatchObject({ ok: true });
    const got = data.file("demo", room, { op: "file.get", collection: "maps", key, expiresIn: 600 }) as { result: { url: string; expiresAt: number } };
    expect(got.result.expiresAt).toBe(1000 + 600_000);
    now += 600_000;
    expect(data.bucket(got.result.url).status).toBe(200);
    now += 1;
    expect(data.bucket(got.result.url).status).toBe(403);
    expect(data.file("demo", room, { op: "file.get", collection: "maps", key, expiresIn: 601 })).toMatchObject({ ok: false, error: { code: "E_INVALID" } });
  });

  it("count an upload given up, and sign it for a read, only until the sweep deletes it 5 minutes after file.put", () => {
    let now = 1000;
    const data = new LocalData({ now: () => now });
    data.configure("demo", { collections: { maps: { files: { data: {} } } } }, false, PROJECT_ID);
    const room = { kind: "room", room: "r" } as const;
    const put = () => (data.file("demo", room, { op: "file.put", collection: "maps", field: "data", bytes: 5, sha256: HELLO_SHA256 }) as { result: { key: string; url: string; headers: Record<string, string> } }).result;
    const write = (p: ReturnType<typeof put>) => data.bucket(p.url, { method: "PUT", headers: p.headers, body: new TextEncoder().encode("hello") }).status;
    const get = (key: string) => data.file("demo", room, { op: "file.get", collection: "maps", key });

    const late = put();
    expect(data.file("demo", room, { op: "file.abort", collection: "maps", key: late.key })).toEqual({ ok: true, result: { aborted: true } });
    expect(write(late)).toBe(200);
    expect(get(late.key)).toMatchObject({ ok: true, result: { bytes: 5 } });
    now = 1000 + 5 * 60_000 - 1000;
    expect(get(late.key)).toMatchObject({ ok: true, result: { expiresAt: 1000 + 5 * 60_000 } });
    // Reading the object consumes the last whole second before signing.
    const read = data["readObject"].bind(data);
    data["readObject"] = (key) => {
      now += 1;
      return read(key);
    };
    expect(get(late.key)).toMatchObject({ ok: false, error: { code: "E_NOT_FOUND" } });
    data["readObject"] = read;
    now = 1000 + 5 * 60_000 - 999;
    expect(get(late.key)).toMatchObject({ ok: false, error: { code: "E_NOT_FOUND" } });
    now = 1000 + 5 * 60_000;
    expect(get(late.key)).toMatchObject({ ok: false, error: { code: "E_NOT_FOUND" } });

    // Written after the sweep, which a URL's minute can't reach in LocalData: never signed.
    const later = put();
    data.file("demo", room, { op: "file.abort", collection: "maps", key: later.key });
    now += 5 * 60_000;
    data.query("demo", room, { op: "player.get", player: "ada", key: "k" });
    expect(data.bucket(later.url, { method: "PUT", headers: later.headers, body: new TextEncoder().encode("hello") }).status).toBe(403);
    data["writeObject"](later.key, new TextEncoder().encode("hello"));
    expect(get(later.key)).toMatchObject({ ok: false, error: { code: "E_NOT_FOUND" } });
  });

  it("keep a project's files to 20 GB", () => {
    const data = new LocalData({ now: () => 1000 });
    data.configure("demo", { collections: { maps: { files: { data: {} } } } }, false, PROJECT_ID);
    const room = { kind: "room", room: "r" } as const;
    const put = (bytes: number) => data.file("demo", room, { op: "file.put", collection: "maps", field: "data", bytes, sha256: HELLO_SHA256 });
    for (let i = 0; i < 640; i++) expect(put(32 * 1024 * 1024)).toMatchObject({ ok: true });
    expect(put(1)).toMatchObject({ ok: false, error: { code: "E_QUOTA" } });
    expect(put(0)).toMatchObject({ ok: true });
  });

  it("give up the uploads of a put that fails", async () => {
    const aborted: string[] = [];
    let n = 0;
    const transport = {
      put: async () => {
        n++;
        if (n === 3) throw new DataError("E_UNAVAILABLE", "the file didn't reach the data bucket");
        return { key: `k${n}`, size: 1, sha256: "x" };
      },
      get: () => Promise.reject(new Error("unused")),
      url: () => Promise.reject(new Error("unused")),
      abort: async (_: string, key: string) => {
        aborted.push(key);
      },
    };
    const query = async () => {
      throw new DataError("E_VERSION", "the entry has version 2");
    };
    const maps = new Collection<EntryFile>(query, "maps", undefined, undefined, transport);
    const one = new Uint8Array(1);
    await expect(maps.put({ id: "m", value: 1, version: 1, files: { data: one, thumb: { key: "own", size: 1, sha256: "x" } } })).rejects.toMatchObject({ code: "E_VERSION" });
    expect(aborted).toEqual(["k1"]);
    await expect(maps.put({ id: "m", value: 1, files: { data: one, thumb: one } })).rejects.toMatchObject({ code: "E_UNAVAILABLE" });
    expect(aborted).toEqual(["k1", "k2"]);
  });

  it("build a room's file ops from only their fields, as the host daemon does", () => {
    expect(fileOperation({ op: "file.put", collection: "maps", field: "data", bytes: 5, sha256: "ab" })).toEqual({ ok: true, result: { op: "file.put", collection: "maps", field: "data", bytes: 5, sha256: "ab" } });
    for (const bad of [
      { op: "file.put", collection: "maps", field: "data", sha256: "ab" },
      { op: "file.put", collection: "maps", field: "data", bytes: "5", sha256: "ab" },
      { op: "file.get", collection: "maps", key: "k", caller: { kind: "server" } },
      { op: "file.get", collection: "maps", key: "k", expiresIn: 59 },
      { op: "file.abort", collection: "maps", key: "k", expiresIn: 60 },
      { op: "file.delete", collection: "maps", key: "k" },
    ]) {
      expect(fileOperation(bad)).toMatchObject({ ok: false, error: { code: "E_INVALID" } });
    }
  });

  it("hand room code a URL that reads a file for up to 10 minutes", async () => {
    const host = createTestHost(filesRoom, { settings: { data: MAPS } });
    const room = host.room("r");
    await ask(room, { do: "put", id: "m1", text: "hello" });
    const signed = (await ask(room, { do: "url", id: "m1", expiresIn: 600 })) as { url: string; size: number; sha256: string; expiresAt: number };
    expect(signed).toMatchObject({ size: 5, sha256: HELLO_SHA256 });
    expect(signed.expiresAt - host.parent.data["now"]()).toBe(600_000);
    expect(new TextDecoder().decode(host.parent.data.bucket(signed.url).body)).toBe("hello");
    expect(await ask(room, { do: "url", id: "m1", expiresIn: 601 })).toEqual({ code: "E_INVALID" });
  });

  it("go straight to the data bucket through the URLs the data service signs, giving up an upload it refuses", async () => {
    const room = { project: "p", id: "r", generation: 2 };
    const frames: HostFrame[] = [];
    const sent: { url: string; method: string; headers?: Record<string, string> }[] = [];
    let got: unknown;
    const host = new RoomHost(
      {
        default: defineRoom({
          async onCreate({ room: r }) {
            got = await r
              .collection("maps")
              .put({ id: "m", value: 1, files: { data: new Uint8Array([1, 2, 3]) } })
              .catch((e: DataError) => e.code);
          },
        }),
      },
      (f) => frames.push(f),
      undefined,
      "",
      false,
      {},
      undefined,
      async (url, init) => {
        sent.push({ url, method: init.method, headers: init.headers });
        return { status: 403, arrayBuffer: async () => new ArrayBuffer(0) };
      },
    );
    host.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    host.handle({ type: "start-room", room, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    const answer = async (op: string, result: unknown) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const q = frames.find((f): f is Extract<HostFrame, { type: "query" }> => f.type === "query" && (JSON.parse(f.json) as { op: string }).op === op);
      expect(q).toBeDefined();
      host.handle({ type: "query-reply", room, request: q!.request, json: JSON.stringify({ ok: true, result }) });
      return JSON.parse(q!.json) as Record<string, unknown>;
    };
    const put = await answer("file.put", { key: "k", url: "https://bucket.example/k", headers: { "content-length": "3", "if-none-match": "*", "x-amz-checksum-sha256": "x" } });
    expect(put).toEqual({ op: "file.put", collection: "maps", field: "data", bytes: 3, sha256: "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81" });
    const abort = await answer("file.abort", { aborted: true });
    expect(sent).toEqual([{ url: "https://bucket.example/k", method: "PUT", headers: { "if-none-match": "*", "x-amz-checksum-sha256": "x" } }]);
    expect(abort).toEqual({ op: "file.abort", collection: "maps", key: "k" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(got).toBe("E_UNAVAILABLE");
    host.close();
  });
});

describe("client data calls", () => {
  it("use the guest's one player ID in rooms and data calls", async () => {
    const host = createTestHost(dataRoom, { settings: { data: DATA } });
    const c = await host.room("r").connect();
    const player = c.client.player;
    expect(player).toMatch(/^guest:/);
    await c.client.playerData.set("settings", { volume: 2 });
    expect(await host.playerData(player).get("settings")).toEqual({ value: { volume: 2 }, version: 1 });
    await expect(c.client.playerData.set("save", 1)).rejects.toMatchObject({ code: "E_FORBIDDEN" });
    await c.client.leaderboard("highscores").submit(300);
    expect(await c.client.leaderboard("highscores").around()).toMatchObject({ rank: 1, entries: [{ player, score: 300 }] });
    // @ts-expect-error room code's signature, which a client's around() refuses.
    await expect(c.client.leaderboard("highscores").around(player)).rejects.toThrow(TypeError);
    const { id } = await c.client.collection("levels").put({ value: "mine", owner: "someone else" });
    expect(await host.collection("levels").get(id)).toMatchObject({ owner: player, value: "mine" });
  });

  it("read and write the player's own entries of a player-scoped collection, and others' through of", async () => {
    const host = createTestHost(dataRoom, { settings: { data: DATA } });
    const ada = host.dataClient({ player: "ada" });
    await ada.collection("inventory").put({ id: "shield", value: 1 });
    expect(await host.collection("inventory").of("ada").get("shield")).toMatchObject({ value: 1, owner: "ada" });
    await host.collection("inventory").of("bob").put({ id: "shield", value: 2 });
    expect(await ada.collection("inventory").of("bob").get("shield")).toMatchObject({ value: 2, owner: "bob" });
    await expect(ada.collection("inventory").of("bob").put({ id: "shield", value: 3 })).rejects.toMatchObject({ code: "E_FORBIDDEN" });
    await expect(ada.collection("chunks").list()).rejects.toMatchObject({ code: "E_FORBIDDEN" });
  });

  it("work without a room connection, minting a guest", async () => {
    const host = createTestHost(dataRoom, { settings: { data: DATA } });
    const guest = host.dataClient();
    await guest.playerData.set("settings", "dark");
    const player = await guest.player();
    expect(player).toMatch(/^guest:/);
    expect(await host.playerData(player).list()).toEqual([{ key: "settings", value: "dark", version: 1 }]);
    const ada = host.dataClient({ player: "ada" });
    expect(await ada.playerData.get("settings")).toBeUndefined();
    await expect(ada.collection("nope").list()).rejects.toMatchObject({ code: "E_UNKNOWN" });
  });

  it("reach a self-hosted server's /v1/guest and /v1/data, kept in data.sqlite across restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "irt-data-"));
    let server = await startLocalServer({ room: dataRoom, dataDir: dir, port: 0, settings: { data: DATA } });
    try {
      const guest = dataClient(`${server.url}/demo/`);
      await guest.playerData.set("settings", { volume: 1 });
      const player = await guest.player();
      const res = await fetch(`${server.url}/v1/data/demo`, { method: "POST", body: JSON.stringify({ op: "player.list", player }) });
      expect(res.status).toBe(401);
      expect(res.headers.get("content-type")).toBe("application/problem+json");
      const stale = await fetch(`${server.url}/v1/data/demo`, {
        method: "POST",
        headers: { authorization: `Bearer ${server.parent.token("demo", player, {}, 3600)}` },
        body: JSON.stringify({ op: "player.set", player, key: "settings", value: 2, version: 7 }),
      });
      expect(stale.status).toBe(409);
      expect(stale.headers.get("content-type")).toBe("application/problem+json");
      expect(await stale.json()).toMatchObject({ type: "about:blank", title: "Conflict", status: 409, code: "E_VERSION" });
      await server.close();
      server = await startLocalServer({ room: dataRoom, dataDir: dir, port: 0, settings: { data: DATA } });
      expect(server.parent.query("demo", { kind: "server" }, { op: "player.get", player, key: "settings" })).toEqual({ ok: true, result: { value: { volume: 1 }, version: 1 } });
      const again = dataClient(`${server.url}/demo/`, { token: server.parent.token("demo", player, {}, 3600) });
      expect(await again.playerData.get("settings")).toEqual({ value: { volume: 1 }, version: 1 });
    } finally {
      await server.close();
    }
  });

  /** A fetch that records each request's path and whether it carried a token, apart from the client's one region lookup. */
  function recording(): { fetch: typeof fetch; calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      fetch: (input, init) => {
        const auth = new Headers(init?.headers).has("authorization") ? " token" : "";
        const path = new URL(String(input)).pathname;
        if (path !== "/v1/region") calls.push(`${path}${auth}`);
        return fetch(input, init);
      },
    };
  }

  it("read leaderboards without a token or a guest when the project allows it", async () => {
    const server = await startLocalServer({ room: dataRoom, dataDir: mkdtempSync(join(tmpdir(), "irt-data-")), port: 0, settings: { data: DATA, players: { guests: false, readLeaderboardsWithoutToken: true } } });
    try {
      server.parent.query("demo", { kind: "server" }, { op: "board.submit", collection: "highscores", player: "ada", score: 5 });
      const r = recording();
      const reader = dataClient(`${server.url}/demo/`, { fetch: r.fetch } as DataOptions);
      expect((await reader.leaderboard("highscores").top()).entries).toMatchObject([{ player: "ada", score: 5 }]);
      expect(await reader.leaderboard("highscores").around({ player: "ada" })).toMatchObject({ rank: 1 });
      expect(r.calls).toEqual(["/v1/data/demo", "/v1/data/demo"]);
      await expect(reader.collection("levels").list()).rejects.toMatchObject({ code: "E_FORBIDDEN" });
    } finally {
      await server.close();
    }
  });

  it("read leaderboards without a token or a guest when the project has guests on", async () => {
    const server = await startLocalServer({ room: dataRoom, dataDir: mkdtempSync(join(tmpdir(), "irt-data-")), port: 0, settings: { data: DATA } });
    try {
      server.parent.query("demo", { kind: "server" }, { op: "board.submit", collection: "highscores", player: "ada", score: 5 });
      const r = recording();
      const reader = dataClient(`${server.url}/demo/`, { fetch: r.fetch } as DataOptions);
      const board = reader.leaderboard("highscores");
      expect((await board.top()).entries).toMatchObject([{ player: "ada", score: 5 }]);
      expect(await board.around({ player: "ada" })).toMatchObject({ rank: 1 });
      expect(r.calls).toEqual(["/v1/data/demo", "/v1/data/demo"]);
    } finally {
      await server.close();
    }
  });

  it("need a token to read leaderboards with guests and reading without a token off", async () => {
    const server = await startLocalServer({ room: dataRoom, dataDir: mkdtempSync(join(tmpdir(), "irt-data-")), port: 0, settings: { data: DATA, players: { guests: false } } });
    try {
      const r = recording();
      const reader = dataClient(`${server.url}/demo/`, { fetch: r.fetch } as DataOptions);
      await expect(reader.leaderboard("highscores").top()).rejects.toMatchObject({ code: "E_FORBIDDEN" });
      expect(r.calls).toEqual(["/v1/data/demo", "/v1/guest"]);
    } finally {
      await server.close();
    }
  });

  it("mint one guest for concurrent reads of the client's own rank", async () => {
    const server = await startLocalServer({ room: dataRoom, dataDir: mkdtempSync(join(tmpdir(), "irt-data-")), port: 0, settings: { data: DATA } });
    try {
      const r = recording();
      const reader = dataClient(`${server.url}/demo/`, { fetch: r.fetch } as DataOptions);
      const board = reader.leaderboard("highscores");
      await Promise.all([board.around(), board.around(), board.around()]);
      expect(r.calls.filter((c) => c === "/v1/guest")).toHaveLength(1);
      expect(r.calls.filter((c) => c === "/v1/data/demo token")).toHaveLength(3);
      await board.top();
      expect(r.calls.at(-1)).toBe("/v1/data/demo token");
    } finally {
      await server.close();
    }
  });

  it("read with a guest once the router refuses reads without a token", async () => {
    const server = await startLocalServer({ room: dataRoom, dataDir: mkdtempSync(join(tmpdir(), "irt-data-")), port: 0, settings: { data: DATA } });
    try {
      const r = recording();
      // As the router answers an address over its budget for reads without a token, with guests on.
      const overBudget: typeof fetch = (input, init) =>
        new URL(String(input)).pathname.startsWith("/v1/data/") && !new Headers(init?.headers).has("authorization")
          ? Promise.resolve(Response.json({ code: "unauthorized" }, { status: 401 }))
          : r.fetch(input, init);
      const reader = dataClient(`${server.url}/demo/`, { fetch: overBudget } as DataOptions);
      const board = reader.leaderboard("highscores");
      expect((await board.top()).entries).toEqual([]);
      await board.top();
      expect(r.calls).toEqual(["/v1/guest", "/v1/data/demo token", "/v1/data/demo token"]);
    } finally {
      await server.close();
    }
  });
});
