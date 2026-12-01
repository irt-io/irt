import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataClient, type DataOptions } from "@irtio/client";
import { Collection, DataCache, DataError, type DataOp, PlayerData } from "@irtio/protocol";
import { createTestHost } from "@irtio/testing";
import { describe, expect, it } from "vitest";
import { type DataCaller, LocalData, periodName } from "./data.js";
import { decodeFrame, encodeFrame, type HostFrame, ROOM_HOST_VERSION } from "./frames.js";
import { RoomHost } from "./host.js";
import { defineRoom, type Room } from "./index.js";
import { startLocalServer } from "./server.js";

const CASES = new URL("../../../tests/data/", import.meta.url);

interface Case {
  name: string;
  config: unknown;
  refused?: boolean;
  steps: { caller: DataCaller; at?: number; request: unknown; expect: unknown }[];
}

/** Replaces `"$prev.<field>"` with that field of the previous result and `"$fill:<n>"` with n x's. */
function substitute(v: unknown, prev: unknown): unknown {
  if (typeof v === "string") {
    if (v.startsWith("$prev.")) return (prev as Record<string, unknown> | undefined)?.[v.slice(6)];
    if (v.startsWith("$fill:")) return "x".repeat(Number(v.slice(6)));
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => substitute(x, prev));
  if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substitute(x, prev)]));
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
      data.configure("demo", c.config as never, c.refused);
      let prev: unknown;
      c.steps.forEach((s, i) => {
        if (s.at !== undefined) now = s.at;
        const request = substitute(s.request, prev);
        const reply = data.query("demo", s.caller, JSON.parse(JSON.stringify(request)));
        const m = mismatch(reply, substitute(s.expect, undefined), "reply");
        if (m) throw new Error(`step ${i + 1}, ${JSON.stringify(s.request).slice(0, 200)}: ${m}`);
        prev = reply.ok ? reply.result : undefined;
      });
      data.close();
    });
  }
});

describe("the local implementation", () => {
  it("refuses clients' reads under a clientRead it doesn't know, as settings it wasn't given are unchecked", () => {
    const data = new LocalData({ now: () => 0 });
    data.configure("demo", { collections: { games: { clientRead: "all" } } } as never);
    const ada = { kind: "client", player: "ada" } as const;
    expect(data.query("demo", ada, { op: "entry.list", collection: "games" })).toMatchObject({ ok: false, error: { code: "E_FORBIDDEN" } });
    expect(data.query("demo", ada, { op: "entry.get", collection: "games", id: "x" })).toMatchObject({ ok: false, error: { code: "E_FORBIDDEN" } });
    expect(data.query("demo", { kind: "server" }, { op: "entry.list", collection: "games" })).toMatchObject({ ok: true });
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
  const m = message as { do: string; key?: string; value?: unknown; version?: number; by?: number };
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
    const { id } = await c.client.collection("levels").put({ value: "mine", owner: "someone else" });
    expect(await host.collection("levels").get(id)).toMatchObject({ owner: player, value: "mine" });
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
      const guest = dataClient({ project: `${server.url}/demo/` });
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
      const again = dataClient({ project: `${server.url}/demo/`, token: server.parent.token("demo", player, {}, 3600) });
      expect(await again.playerData.get("settings")).toEqual({ value: { volume: 1 }, version: 1 });
    } finally {
      await server.close();
    }
  });

  /** A fetch that records each request's path and whether it carried a token. */
  function recording(): { fetch: typeof fetch; calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      fetch: (input, init) => {
        const auth = new Headers(init?.headers).has("authorization") ? " token" : "";
        calls.push(`${new URL(String(input)).pathname}${auth}`);
        return fetch(input, init);
      },
    };
  }

  it("read leaderboards without a token or a guest when the project allows it", async () => {
    const server = await startLocalServer({ room: dataRoom, dataDir: mkdtempSync(join(tmpdir(), "irt-data-")), port: 0, settings: { data: DATA, players: { guests: false, readLeaderboardsWithoutToken: true } } });
    try {
      server.parent.query("demo", { kind: "server" }, { op: "board.submit", collection: "highscores", player: "ada", score: 5 });
      const r = recording();
      const reader = dataClient({ project: `${server.url}/demo/`, fetch: r.fetch } as DataOptions);
      expect((await reader.leaderboard("highscores").top()).entries).toMatchObject([{ player: "ada", score: 5 }]);
      expect(await reader.leaderboard("highscores").around({ player: "ada" })).toMatchObject({ rank: 1 });
      expect(r.calls).toEqual(["/v1/data/demo", "/v1/data/demo"]);
      await expect(reader.collection("levels").list()).rejects.toMatchObject({ code: "E_FORBIDDEN" });
    } finally {
      await server.close();
    }
  });

  it("mint one guest for concurrent board reads when the project wants a token", async () => {
    const server = await startLocalServer({ room: dataRoom, dataDir: mkdtempSync(join(tmpdir(), "irt-data-")), port: 0, settings: { data: DATA } });
    try {
      const r = recording();
      const reader = dataClient({ project: `${server.url}/demo/`, fetch: r.fetch } as DataOptions);
      const board = reader.leaderboard("highscores");
      await Promise.all([board.top(), board.top(), board.top()]);
      expect(r.calls.filter((c) => c === "/v1/guest")).toHaveLength(1);
      expect(r.calls.filter((c) => c === "/v1/data/demo token")).toHaveLength(3);
      await board.top();
      expect(r.calls.at(-1)).toBe("/v1/data/demo token");
    } finally {
      await server.close();
    }
  });
});
