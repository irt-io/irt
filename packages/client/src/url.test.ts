// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRoom, RoomClient } from "./index.js";
import type { Dial } from "./transport.js";
import { dev } from "./ui/fakes.js";

/** Starts a client at `input` with a dial that records the URL it's given and never connects. */
function start(input: string | URL, project?: string | URL) {
  const dialled: string[] = [];
  const dial: Dial = (url) => {
    dialled.push(url);
    return new Promise(() => {});
  };
  const client = new RoomClient(input, dev({ project, token: "t", dial }));
  client.close();
  return { url: client.url, id: client.id, project: client.project, dialled };
}

function declareProject(content: string): void {
  const meta = document.createElement("meta");
  meta.name = "irt-project";
  meta.content = content;
  document.head.append(meta);
}

afterEach(() => {
  document.head.replaceChildren();
  vi.unstubAllGlobals();
});

describe("room URLs", () => {
  it("are taken as they are when absolute, and dialled as such", () => {
    expect(start("https://rooms.irt.io/dots/forest-7")).toEqual({
      url: "https://rooms.irt.io/dots/forest-7",
      id: "forest-7",
      project: "https://rooms.irt.io/dots/",
      dialled: ["https://rooms.irt.io/dots/forest-7"],
    });
    expect(start(new URL("http://127.0.0.1:7350/dots/forest-7")).url).toBe("http://127.0.0.1:7350/dots/forest-7");
  });

  it("resolve against the project URL given, with or without its trailing slash", () => {
    expect(start("forest-7", "https://rooms.irt.io/dots/")).toMatchObject({ url: "https://rooms.irt.io/dots/forest-7", id: "forest-7", project: "https://rooms.irt.io/dots/" });
    expect(start("forest-7", "https://rooms.irt.io/dots").url).toBe("https://rooms.irt.io/dots/forest-7");
    expect(start("forest-7", new URL("http://localhost:7350/dots/")).url).toBe("http://localhost:7350/dots/forest-7");
  });

  it("resolve against the page's irt-project tag without a project URL", () => {
    declareProject("https://rooms.irt.io/dots/");
    expect(start("forest-7")).toMatchObject({ url: "https://rooms.irt.io/dots/forest-7", project: "https://rooms.irt.io/dots/" });
  });

  it("resolve against the project URL given over the page's tag", () => {
    declareProject("https://rooms.irt.io/dots/");
    expect(start("forest-7", "https://rooms.irt.io/sketch/").project).toBe("https://rooms.irt.io/sketch/");
  });

  it("are the same room as ws: and wss:, without a query or fragment", () => {
    expect(start("wss://rooms.irt.io/dots/forest-7").url).toBe("https://rooms.irt.io/dots/forest-7");
    expect(start("ws://127.0.0.1:7350/dots/forest-7?x=1#y").url).toBe("http://127.0.0.1:7350/dots/forest-7");
    expect(start("forest-7", "wss://rooms.irt.io/dots/").url).toBe("https://rooms.irt.io/dots/forest-7");
  });

  it("carry a room ID that needs escaping escaped, and give it back unescaped", () => {
    expect(start("https://rooms.irt.io/dots/forest%207")).toMatchObject({ url: "https://rooms.irt.io/dots/forest%207", id: "forest 7" });
  });

  it("throw a TypeError when relative with no project URL and no tag", () => {
    expect(() => start("forest-7")).toThrow(TypeError);
    expect(() => start("forest-7")).toThrow(/no project URL: pass `project`/);
  });

  it("throw a TypeError when they don't end in a project and a room ID, or aren't http(s) or ws(s)", () => {
    expect(() => start("https://rooms.irt.io/dots/")).toThrow(TypeError);
    expect(() => start("https://rooms.irt.io/")).toThrow(/isn't a room URL/);
    expect(() => start("ftp://rooms.irt.io/dots/forest-7")).toThrow(/isn't an http\(s\) or ws\(s\) URL/);
  });
});

describe("project URLs of room-wide requests", () => {
  it("come from the page's irt-project tag when left out", async () => {
    declareProject("https://rooms.irt.io/dots/");
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ id: "r1", joinCode: null }), { status: 201 }));
    vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
      url.endsWith("/v1/region") ? Promise.resolve(new Response("", { status: 404 })) : fetch(url, init),
    );
    expect(await createRoom()).toEqual({ id: "r1", url: "https://rooms.irt.io/dots/r1", joinCode: null });
    expect(fetch.mock.calls[0]![0]).toBe("https://rooms.irt.io/v1/rooms");
    expect(JSON.parse(fetch.mock.calls[0]![1].body as string)).toEqual({ project: "dots" });
  });
});
