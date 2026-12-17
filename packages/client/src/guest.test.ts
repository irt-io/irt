import { decodeClient, encodeServer, PROTOCOL_VERSION, type ServerMessage } from "@irtio/protocol";
import { TestClock } from "@irtio/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dataClient, type DataOptions, RoomClient } from "./index.js";
import type { Dial, Transport } from "./transport.js";
import { dev } from "./ui/fakes.js";

class MemoryStorage {
  readonly items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

let local: MemoryStorage;
let session: MemoryStorage;

beforeEach(() => {
  local = new MemoryStorage();
  session = new MemoryStorage();
  vi.stubGlobal("localStorage", local);
  vi.stubGlobal("sessionStorage", session);
});

afterEach(() => vi.unstubAllGlobals());

function guestToken(player: string): string {
  return `h.${btoa(JSON.stringify({ sub: player })).replace(/=+$/, "")}.s`;
}

/** A router that welcomes each connection as `player`, recording the token each hello sent. */
function router(player: string) {
  const hellos: string[] = [];
  const transports: Transport[] = [];
  const dial: Dial = async () => {
    const t: Transport = {
      send: (data) => {
        const m = decodeClient(data);
        if (m.type !== "hello") return;
        hellos.push(m.token);
        queueMicrotask(() => t.onmessage(encodeServer({ type: "welcome", connection: hellos.length, player, guestToken: guestToken(player), generation: 1, tickRate: 20, tick: 0, version: PROTOCOL_VERSION })));
      },
      close: () => {},
      onmessage: () => {},
      onclose: () => {},
    };
    transports.push(t);
    return t;
  };
  return { hellos, dial, deliver: (m: ServerMessage) => transports.at(-1)!.onmessage(encodeServer(m)) };
}

/**
 * A router that mints a new guest for each hello without a token and welcomes a token's own
 * player. `refuse` dials fail, and `silent` connections get no welcome.
 */
function mintingRouter() {
  const hellos: string[] = [];
  let minted = 0;
  const r = { hellos, refuse: 0, silent: 0, dial: undefined as unknown as Dial };
  r.dial = async () => {
    if (r.refuse > 0) {
      r.refuse--;
      throw new Error("refused");
    }
    const silent = r.silent > 0;
    if (silent) r.silent--;
    const t: Transport = {
      send: (data) => {
        const m = decodeClient(data);
        if (m.type !== "hello") return;
        hellos.push(m.token);
        if (silent) return;
        const player = m.token ? JSON.parse(atob(m.token.split(".")[1]!)).sub : `guest:${++minted}`;
        queueMicrotask(() => t.onmessage(encodeServer({ type: "welcome", connection: hellos.length, player, guestToken: guestToken(player), generation: 1, tickRate: 20, tick: 0, version: PROTOCOL_VERSION })));
      },
      close: () => {},
      onmessage: () => {},
      onclose: () => {},
    };
    return t;
  };
  return r;
}

/** Web Locks as the browser grants them: one holder of a name at a time, in the order asked. */
class FakeLocks {
  readonly asked: string[] = [];
  private readonly held = new Map<string, Promise<unknown>>();
  private readonly busy = new Set<string>();
  request(name: string, opts: { ifAvailable?: boolean } | (() => unknown), cb?: (lock: object | null) => unknown): Promise<unknown> {
    const fn = typeof opts === "function" ? opts : cb!;
    if (typeof opts !== "function" && opts.ifAvailable) {
      if (this.busy.has(name)) return Promise.resolve(fn(null));
      this.busy.add(name);
      const run = Promise.resolve(fn({ name }));
      void run.finally(() => this.busy.delete(name));
      return run;
    }
    this.asked.push(name);
    const run = (this.held.get(name) ?? Promise.resolve()).then(() => fn({ name }));
    this.held.set(name, run.catch(() => {}));
    return run;
  }
}

describe("duplicated tabs", () => {
  /** A fresh copy of the client SDK, as another tab loads it, with its own sessionStorage. */
  async function tab(storage: MemoryStorage) {
    vi.stubGlobal("sessionStorage", storage);
    vi.resetModules();
    return (await import("./index.js")).RoomClient;
  }

  function copy(storage: MemoryStorage): MemoryStorage {
    const c = new MemoryStorage();
    for (const [k, v] of storage.items) c.setItem(k, v);
    return c;
  }

  it("mint a new guest when another live tab holds the copied token", async () => {
    vi.stubGlobal("navigator", { locks: new FakeLocks() });
    const clock = new TestClock();
    const r = mintingRouter();
    const Original = await tab(session);
    const first = new Original("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial }));
    await clock.advance(10);
    expect(first.player).toBe("guest:1");

    const duplicated = copy(session);
    const Duplicate = await tab(duplicated);
    const a = new Duplicate("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial }));
    const b = new Duplicate("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial }));
    await clock.advance(10);
    expect([a.player, b.player]).toEqual(["guest:2", "guest:2"]);
    expect(r.hellos).toEqual(["", "", guestToken("guest:2")]);
    expect(duplicated.getItem("irt.guest.p")).toBe(guestToken("guest:2"));
    expect(session.getItem("irt.guest.p")).toBe(guestToken("guest:1"));
    first.close();
    a.close();
    b.close();
  });

  it("keep the tab's guest when no other live tab holds it, as after a reload", async () => {
    vi.stubGlobal("navigator", { locks: new FakeLocks() });
    session.setItem("irt.guest.p", guestToken("guest:kept"));
    const clock = new TestClock();
    const r = mintingRouter();
    const Reloaded = await tab(session);
    const client = new Reloaded("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial }));
    await clock.advance(10);
    expect(r.hellos).toEqual([guestToken("guest:kept")]);
    expect(client.player).toBe("guest:kept");
    client.close();
  });

  it("stay one player with guest: browser", async () => {
    vi.stubGlobal("navigator", { locks: new FakeLocks() });
    const clock = new TestClock();
    const r = mintingRouter();
    const First = await tab(session);
    const first = new First("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "browser" }));
    await clock.advance(10);
    const Second = await tab(copy(session));
    const second = new Second("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "browser" }));
    await clock.advance(10);
    expect([first.player, second.player]).toEqual(["guest:1", "guest:1"]);
    first.close();
    second.close();
  });
});

describe("concurrent guests", () => {
  it("take a Web Lock to mint a browser's guest, so tabs connecting together are one guest", async () => {
    const locks = new FakeLocks();
    vi.stubGlobal("navigator", { locks });
    const clock = new TestClock();
    const r = mintingRouter();
    const first = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "browser" }));
    const second = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "browser" }));
    await clock.advance(10);
    expect(locks.asked).toEqual(["irt.guest.p", "irt.guest.p"]);
    expect(r.hellos).toEqual(["", guestToken("guest:1")]);
    expect([first.player, second.player]).toEqual(["guest:1", "guest:1"]);
    first.close();
    second.close();
  });


  it("connect as one guest when two connects start together with no token kept", async () => {
    const clock = new TestClock();
    const r = mintingRouter();
    const first = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "browser" }));
    const second = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "browser" }));
    await clock.advance(10);
    expect(r.hellos).toEqual(["", guestToken("guest:1")]);
    expect([first.player, second.player]).toEqual(["guest:1", "guest:1"]);
    expect([...local.items.entries()]).toEqual([["irt.guest.p", guestToken("guest:1")]]);
    first.close();
    second.close();
  });

  it("mint separate guests for separate tabs", async () => {
    const clock = new TestClock();
    const r = mintingRouter();
    const tab = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "tab" }));
    const browser = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "browser" }));
    await clock.advance(10);
    expect(r.hellos).toEqual(["", ""]);
    expect(tab.player).not.toBe(browser.player);
    tab.close();
    browser.close();
  });

  it("let a waiting connect mint the guest when the first one can't reach the router", async () => {
    const clock = new TestClock();
    const r = mintingRouter();
    r.refuse = 1;
    const first = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "browser" }));
    const second = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "browser" }));
    await expect(first.ready).rejects.toThrow("can't reach room https://rooms.irt.io/p/r");
    await clock.advance(10);
    expect(second.readyState).toBe("open");
    expect(r.hellos).toEqual([""]);
    expect(local.getItem("irt.guest.p")).toBe(guestToken("guest:1"));
    second.close();
  });

  it("let a waiting connect mint the guest when the first one is closed before its welcome", async () => {
    const clock = new TestClock();
    const r = mintingRouter();
    r.silent = 1;
    const first = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "browser" }));
    const second = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "browser" }));
    await clock.advance(10);
    expect(r.hellos).toEqual([""]);
    expect(second.readyState).toBe("connecting");
    first.close();
    await clock.advance(10);
    expect(second.readyState).toBe("open");
    expect(r.hellos).toEqual(["", ""]);
    expect(second.player).toBe("guest:1");
    second.close();
  });

  it("mint one guest for data clients and a connect that start together", async () => {
    const clock = new TestClock();
    const r = mintingRouter();
    let posts = 0;
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/v1/guest")) return Response.json({ token: guestToken(`data:${++posts}`) });
      return Response.json({ ok: true, result: null });
    });
    const opts = { guest: "browser" as const, fetch: fetch as typeof globalThis.fetch };
    const players = Promise.all([dataClient("https://rooms.irt.io/p/", opts).player(), dataClient("https://rooms.irt.io/p/", opts).player()]);
    const room = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "browser" }));
    expect(await players).toEqual(["data:1", "data:1"]);
    await clock.advance(10);
    expect(posts).toBe(1);
    expect(r.hellos).toEqual([guestToken("data:1")]);
    expect(room.player).toBe("data:1");
    room.close();
  });
});

describe("guests", () => {
  it("keeps a guest per browser in localStorage with guest: browser", async () => {
    const clock = new TestClock();
    const r = router("guest:a");
    const first = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "browser" }));
    await clock.advance(10);
    expect(local.getItem("irt.guest.p")).toBe(guestToken("guest:a"));
    expect(session.items.size).toBe(0);
    first.close();

    const otherTab = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "browser" }));
    await clock.advance(10);
    expect(r.hellos).toEqual(["", guestToken("guest:a")]);
    otherTab.close();
  });

  it("keeps a guest per tab in sessionStorage by default", async () => {
    const clock = new TestClock();
    local.setItem("irt.guest.p", guestToken("guest:browser"));
    const r = router("guest:tab");
    const client = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial }));
    await clock.advance(10);
    expect(r.hellos).toEqual([""]);
    expect(session.getItem("irt.guest.p")).toBe(guestToken("guest:tab"));
    expect(local.getItem("irt.guest.p")).toBe(guestToken("guest:browser"));
    client.close();

    const reload = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial }));
    await clock.advance(10);
    expect(r.hellos.at(-1)).toBe(guestToken("guest:tab"));
    reload.close();
  });

  it("sends an explicit token over a kept guest", async () => {
    const clock = new TestClock();
    session.setItem("irt.guest.p", guestToken("guest:tab"));
    const r = router("ada");
    const client = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "tab", token: "signed" }));
    await clock.advance(10);
    expect(r.hellos).toEqual(["signed"]);
    client.close();
  });

  it("follows a handoff as the tab's guest", async () => {
    const clock = new TestClock();
    const r = router("guest:tab");
    const client = new RoomClient("https://rooms.irt.io/p/r", dev({ clock, dial: r.dial, guest: "tab" }));
    await clock.advance(10);
    r.deliver({ type: "handoff", room: "match-1", roomType: "", stay: true });
    await clock.advance(10);
    expect(r.hellos).toEqual(["", guestToken("guest:tab")]);
    expect(local.items.size).toBe(0);
    client.close();
  });

  it("mints a data client's guest into sessionStorage with guest: tab, and again when it expires", async () => {
    let minted = 0;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/v1/guest")) return Response.json({ token: guestToken(`guest:${++minted}`) });
      const auth = new Headers(init?.headers).get("authorization");
      if (auth === `Bearer ${guestToken("guest:expired")}`) return Response.json({ code: "unauthorized" }, { status: 401 });
      return Response.json({ ok: true, result: { value: 1, version: 1 } });
    });
    const data = dataClient("https://rooms.irt.io/p/", { guest: "tab", fetch: fetch as typeof globalThis.fetch } as DataOptions);
    expect(await data.player()).toBe("guest:1");
    expect(session.getItem("irt.guest.p")).toBe(guestToken("guest:1"));

    session.setItem("irt.guest.p", guestToken("guest:expired"));
    await data.playerData.get("save");
    expect(minted).toBe(2);
    expect(session.getItem("irt.guest.p")).toBe(guestToken("guest:2"));
    expect(local.items.size).toBe(0);
  });
  it("sends data calls to the nearest region, with the token", async () => {
    const calls: string[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${url} ${new Headers(init?.headers).get("authorization") ?? ""}`.trim());
      if (url.endsWith("/v1/region")) return Response.json({ region: "eu", connect: "https://eu.rooms.data.test" });
      if (url.endsWith("/v1/guest")) return Response.json({ token: guestToken("guest:near") });
      return Response.json({ ok: true, result: { value: 1, version: 1 } });
    });
    const data = dataClient("https://rooms.data.test/p/", { fetch: fetch as typeof globalThis.fetch } as DataOptions);
    await data.playerData.get("save");
    expect(calls).toEqual([
      "https://rooms.data.test/v1/region",
      "https://eu.rooms.data.test/v1/guest",
      `https://eu.rooms.data.test/v1/data/p Bearer ${guestToken("guest:near")}`,
    ]);
  });

  it("doesn't mint guest after guest when the router refuses a fresh one", async () => {
    let minted = 0;
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/v1/guest")) return Response.json({ token: guestToken(`refused:${++minted}`) });
      return Response.json({ code: "unauthorized" }, { status: 401 });
    });
    const data = dataClient("https://rooms.irt.io/p/", { guest: "tab", fetch: fetch as typeof globalThis.fetch } as DataOptions);
    await expect(data.playerData.get("save")).rejects.toThrow("the router refused the guest token this page was given");
    await expect(data.playerData.get("save")).rejects.toThrow();
    expect(minted).toBe(1);
  });
});
