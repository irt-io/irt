import { problemResponse } from "@irtio/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoom, DataError, dataClient, type DataOptions, IrtError, joinByCode, listPublic, quickJoin } from "./index.js";
import type { ClipSource } from "./replay.js";

/** Answers every call but the nearest-region lookup, which finds no resolver, as a router answers. */
function answer(status: number, body: unknown) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    url.endsWith("/v1/region") ? Promise.resolve(new Response("", { status: 404 })) : fetch(url, init),
  );
  return fetch;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("quickJoin", () => {
  it("posts the project, meta filter and token to the project URL's router, and returns the room's URL", async () => {
    const fetch = answer(200, { id: "r1", joinCode: "ABCDEF" });
    const joined = await quickJoin({ project: "https://rooms.irt.io/demo/", token: "t", meta: { mode: "duel" } });
    expect(joined).toEqual({ id: "r1", url: "https://rooms.irt.io/demo/r1", joinCode: "ABCDEF" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://rooms.irt.io/v1/quick-join");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ authorization: "Bearer t", "content-type": "application/json" });
    expect(JSON.parse(init.body as string)).toEqual({ project: "demo", meta: { mode: "duel" } });
  });

  it("sends maxPlayers for the room it may create", async () => {
    const fetch = answer(200, { id: "r1", joinCode: null });
    await quickJoin({ project: "https://rooms.irt.io/demo/", maxPlayers: 4 });
    expect(JSON.parse(fetch.mock.calls[0]![1].body as string)).toEqual({ project: "demo", maxPlayers: 4 });
  });

  it("rejects with the HTTP status, as a NotAllowedError, when the project has quick join off", async () => {
    answer(403, { code: "forbidden", detail: "the project's players.quickJoin setting is off" });
    const joining = quickJoin({ project: "http://localhost:7350/demo/" });
    await expect(joining).rejects.toBeInstanceOf(IrtError);
    await expect(joining).rejects.toMatchObject({ name: "NotAllowedError", code: 403, message: expect.stringContaining("players.quickJoin") });
  });
});

describe("createRoom", () => {
  it("posts the room's options, maxPlayers included", async () => {
    const fetch = answer(201, { id: "duel", joinCode: "ABCDEF" });
    const created = await createRoom({ project: "https://rooms.irt.io/demo/", id: "duel", joinCode: true, maxPlayers: 2 });
    expect(created).toEqual({ id: "duel", url: "https://rooms.irt.io/demo/duel", joinCode: "ABCDEF" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://rooms.irt.io/v1/rooms");
    expect(JSON.parse(init.body as string)).toEqual({ project: "demo", id: "duel", joinCode: true, maxPlayers: 2 });
  });

  it("rejects with the router's status for a maxPlayers over the room's limit", async () => {
    answer(400, { code: "invalid", detail: "maxPlayers must be 1 to 64, the room size's connection limit" });
    await expect(createRoom({ project: "https://rooms.irt.io/demo/", maxPlayers: 65 })).rejects.toMatchObject({
      name: "OperationError",
      code: 400,
      message: expect.stringContaining("maxPlayers"),
    });
  });

  it("takes a project URL with no trailing slash, or as ws: or wss:, as the same project", async () => {
    const fetch = answer(201, { id: "a b", joinCode: null });
    for (const project of ["https://rooms.irt.io/demo", "wss://rooms.irt.io/demo/", new URL("https://rooms.irt.io/demo/")]) {
      expect(await createRoom({ project })).toEqual({ id: "a b", url: "https://rooms.irt.io/demo/a%20b", joinCode: null });
    }
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(Array(3).fill("https://rooms.irt.io/v1/rooms"));
  });

  it("throws a TypeError with no project URL and no irt-project tag, sending nothing", async () => {
    const fetch = answer(201, { id: "r1", joinCode: null });
    await expect(createRoom()).rejects.toThrow(TypeError);
    await expect(createRoom()).rejects.toThrow(/no project URL: pass `project`/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects with an AbortError when its signal aborts", async () => {
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason))));
    const aborting = new AbortController();
    const creating = createRoom({ project: "https://rooms.irt.io/demo/", signal: aborting.signal });
    aborting.abort("left the menu");
    await expect(creating).rejects.toMatchObject({ name: "AbortError", code: 0, reason: "left the menu" });
  });
});

describe("joinByCode", () => {
  it("resolves to the URL of the room the code names, in any case", async () => {
    const fetch = answer(200, { room: "forest 7" });
    expect(await joinByCode(" k7m2qx ", { project: "https://rooms.irt.io/demo/" })).toBe("https://rooms.irt.io/demo/forest%207");
    expect(fetch.mock.calls[0]![0]).toBe("https://rooms.irt.io/v1/codes/demo/K7M2QX");
  });

  it("rejects with a NotFoundError for a code no room has", async () => {
    answer(404, { code: "not_found", detail: "no room has this code" });
    await expect(joinByCode("ZZZZZZ", { project: "https://rooms.irt.io/demo/" })).rejects.toMatchObject({ name: "NotFoundError", code: 404 });
  });
});

describe("listPublic", () => {
  it("gives each public room its URL", async () => {
    answer(200, { rooms: [{ id: "r1", type: "match", players: 2, maxPlayers: 4, meta: null }] });
    expect(await listPublic({ project: "https://rooms.irt.io/demo/" })).toEqual([
      { id: "r1", url: "https://rooms.irt.io/demo/r1", type: "match", players: 2, maxPlayers: 4, meta: null },
    ]);
  });
});

describe("loadClip", () => {
  it("gets the clip from the room URL's router with the token, and rejects with the status", async () => {
    const { loadClip } = await import("./replay.js");
    const fetch = answer(404, { code: "not_found", detail: "clip not found" });
    const waits: number[] = [];
    const wait = async (ms: number) => void waits.push(ms);
    const loading = loadClip({ room: "https://rooms.irt.io/demo/match-1", clip: "final-2", token: "t", wait } as ClipSource);
    await expect(loading).rejects.toBeInstanceOf(IrtError);
    await expect(loading).rejects.toMatchObject({ code: 404, message: expect.stringContaining("clip not found") });
    expect(waits).toEqual([250, 500, 1000, 2000]);
    expect(fetch).toHaveBeenCalledTimes(5);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://rooms.irt.io/v1/clips/demo/match-1/final-2");
    expect(init.headers).toEqual({ authorization: "Bearer t" });
  });

  it("sends no authorization for a guest without a token", async () => {
    const { loadClip } = await import("./replay.js");
    const fetch = answer(429, { code: "limit", detail: "too many requests from this address" });
    await expect(loadClip({ room: "r", project: "http://localhost:7350/demo/", clip: "c" })).rejects.toMatchObject({ code: 429 });
    expect(fetch.mock.calls[0]![0]).toBe("http://localhost:7350/v1/clips/demo/r/c");
    expect(fetch.mock.calls[0]![1].headers).toEqual({});
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("tries a 404 again until the clip is written", async () => {
    const { loadClip } = await import("./replay.js");
    const fetch = vi.fn(async () => new Response(JSON.stringify({ code: "not_found" }), { status: 404 }));
    fetch.mockResolvedValueOnce(new Response("{}", { status: 404 }));
    fetch.mockResolvedValueOnce(new Response("not a replay", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const loading = loadClip({ room: "http://localhost:7350/demo/r", clip: "c", wait: async () => {} } as ClipSource);
    await expect(loading).rejects.toThrow(/not a replay file/);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("data calls", () => {
  const project = "https://rooms.irt.io/demo/";
  const token = `h.${btoa(JSON.stringify({ sub: "ada" })).replace(/=+$/, "")}.s`;

  it("name a DataError for its code, as IrtError is named", async () => {
    const fetch = vi.fn(async () => problemResponse(403, "E_FORBIDDEN", "not yours"));
    const data = dataClient({ project, token, fetch } as DataOptions);
    await expect(data.playerData.get("save")).rejects.toMatchObject({ name: "NotAllowedError", code: "E_FORBIDDEN", message: "E_FORBIDDEN: not yours" });
    await expect(data.playerData.get("save")).rejects.toBeInstanceOf(DataError);
  });

  it("resolve with a success's result and reject with a refusal's code, whatever its status", async () => {
    const replies = [Response.json({ ok: true, result: { value: 7, version: 1 } }), problemResponse(409, "E_VERSION", "version didn't match"), problemResponse(429, "E_QUOTA", "over 256 keys")];
    const fetch = vi.fn(async () => replies.shift()!);
    const data = dataClient({ project, token, fetch } as DataOptions);
    await expect(data.playerData.get("save")).resolves.toMatchObject({ value: 7 });
    await expect(data.playerData.get("save")).rejects.toMatchObject({ name: "VersionError", code: "E_VERSION" });
    await expect(data.playerData.get("save")).rejects.toMatchObject({ name: "QuotaExceededError", code: "E_QUOTA" });
  });

  it("read the 200 with ok false of a router from before problems", async () => {
    const fetch = vi.fn(async () => Response.json({ ok: false, error: { code: "E_UNKNOWN", message: "no collection" } }));
    const data = dataClient({ project, token, fetch } as DataOptions);
    await expect(data.collection("levels").get("a")).rejects.toMatchObject({ name: "NotFoundError", code: "E_UNKNOWN" });
  });

  it("abort with the call's own signal, as a TimeoutError for AbortSignal.timeout", async () => {
    const fetch = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) => {
          if (init.signal!.aborted) reject(init.signal!.reason);
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
        }),
    );
    const data = dataClient({ project, token, fetch } as DataOptions);
    const aborting = new AbortController();
    const got = data.collection("saves").get("a", { signal: aborting.signal });
    aborting.abort("left");
    await expect(got).rejects.toMatchObject({ name: "AbortError", code: "E_UNAVAILABLE", cause: "left" });
    await expect(data.leaderboard("best").top({ signal: AbortSignal.timeout(1) })).rejects.toMatchObject({ name: "TimeoutError", code: "E_UNAVAILABLE" });
    expect(JSON.parse(fetch.mock.calls[1]![1].body as string)).toEqual({ op: "board.top", collection: "best" });
  });

  it("reject loadClip with a NetworkError when the router can't be reached", async () => {
    const { loadClip } = await import("./replay.js");
    const down = new TypeError("fetch failed");
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(down)));
    const e = await loadClip({ room: "https://rooms.irt.io/demo/r", clip: "c" }).catch((e: unknown) => e);
    expect(e).toBeInstanceOf(IrtError);
    expect(e).toMatchObject({ name: "NetworkError", code: 0, cause: down });
  });
});

describe("nearest region", () => {
  it("sends the client API to the region rooms.irt.io names, asking once", async () => {
    const { apiBase } = await import("./http.js");
    const calls: string[] = [];
    const resolver = async (url: RequestInfo | URL) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ region: "usw", connect: "https://usw.rooms.example.test" }), {
        headers: { "content-type": "application/json" },
      });
    };
    // A base of its own, as earlier tests cached rooms.irt.io's answer.
    const base = "https://rooms.example.test";
    expect(await apiBase(base, resolver as typeof fetch)).toBe("https://usw.rooms.example.test");
    expect(await apiBase(base, resolver as typeof fetch)).toBe("https://usw.rooms.example.test");
    expect(calls).toEqual(["https://rooms.example.test/v1/region"]);
    const elsewhere = async () =>
      new Response(JSON.stringify({ connect: "https://evil.example" }), { headers: { "content-type": "application/json" } });
    expect(await apiBase("https://other.rooms.test", elsewhere as typeof fetch)).toBe("https://other.rooms.test");
  });
});
