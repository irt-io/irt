// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoom, RoomClient } from "./index.js";
import type { Dial } from "./transport.js";
import { dev } from "./ui/fakes.js";

/** Starts a client at `input` with a dial that records the URL it's given and never connects. */
function start(input: string | URL) {
  const dialled: string[] = [];
  const dial: Dial = (url) => {
    dialled.push(url);
    return new Promise(() => {});
  };
  const client = new RoomClient(input, dev({ token: "t", dial }));
  client.close();
  return { url: client.url, id: client.id, project: client.project, dialled };
}

afterEach(() => {
  document.head.replaceChildren();
  vi.unstubAllGlobals();
});

describe("room URLs", () => {
  it("are taken as they are, and dialled as such", () => {
    expect(start("https://rooms.irt.io/dots/forest-7")).toEqual({
      url: "https://rooms.irt.io/dots/forest-7",
      id: "forest-7",
      project: "https://rooms.irt.io/dots/",
      dialled: ["https://rooms.irt.io/dots/forest-7"],
    });
    expect(start(new URL("http://127.0.0.1:7350/dots/forest-7")).url).toBe("http://127.0.0.1:7350/dots/forest-7");
  });

  it("are the same room as ws: and wss:, without a query or fragment", () => {
    expect(start("wss://rooms.irt.io/dots/forest-7").url).toBe("https://rooms.irt.io/dots/forest-7");
    expect(start("ws://127.0.0.1:7350/dots/forest-7?x=1#y").url).toBe("http://127.0.0.1:7350/dots/forest-7");
  });

  it("carry a room ID that needs escaping escaped, and give it back unescaped", () => {
    expect(start("https://rooms.irt.io/dots/forest%207")).toMatchObject({ url: "https://rooms.irt.io/dots/forest%207", id: "forest 7" });
  });

  it("throw a TypeError when relative, even on a page with an irt-project tag", () => {
    const meta = document.createElement("meta");
    meta.name = "irt-project";
    meta.content = "https://rooms.irt.io/dots/";
    document.head.append(meta);
    expect(() => start("forest-7")).toThrow(TypeError);
    expect(() => start("forest-7")).toThrow(/isn't a room URL: pass the whole URL/);
  });

  it("throw a TypeError when they don't end in a project and a room ID, or aren't http(s) or ws(s)", () => {
    expect(() => start("https://rooms.irt.io/dots/")).toThrow(TypeError);
    expect(() => start("https://rooms.irt.io/")).toThrow(/isn't a room URL/);
    expect(() => start("ftp://rooms.irt.io/dots/forest-7")).toThrow(/isn't an http\(s\) or ws\(s\) URL/);
  });
});

describe("project URLs of room-wide requests", () => {
  function created() {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ id: "r1", joinCode: null }), { status: 201 }));
    vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
      url.endsWith("/v1/region") ? Promise.resolve(new Response("", { status: 404 })) : fetch(url, init),
    );
    return fetch;
  }

  it("are taken with or without their trailing slash", async () => {
    const fetch = created();
    expect(await createRoom("https://rooms.irt.io/dots")).toEqual({ id: "r1", url: "https://rooms.irt.io/dots/r1", joinCode: null });
    expect(await createRoom(new URL("wss://rooms.irt.io/dots/"))).toEqual({ id: "r1", url: "https://rooms.irt.io/dots/r1", joinCode: null });
    expect(fetch.mock.calls[0]![0]).toBe("https://rooms.irt.io/v1/rooms");
    expect(JSON.parse(fetch.mock.calls[0]![1].body as string)).toEqual({ project: "dots" });
  });

  it("reject with a TypeError when relative, sending nothing", async () => {
    const fetch = created();
    await expect(createRoom("dots")).rejects.toThrow(/isn't a project URL: pass the whole URL/);
    expect(fetch).not.toHaveBeenCalled();
  });
});
