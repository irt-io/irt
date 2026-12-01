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
  request(name: string, fn: () => unknown): Promise<unknown> {
    this.asked.push(name);
    const run = (this.held.get(name) ?? Promise.resolve()).then(fn);
    this.held.set(name, run.catch(() => {}));
    return run;
  }
}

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
    const opts = { project: "https://rooms.irt.io/p/", guest: "browser" as const, fetch: fetch as typeof globalThis.fetch };
    const players = Promise.all([dataClient(opts).player(), dataClient(opts).player()]);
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
    const data = dataClient({ project: "https://rooms.irt.io/p/", guest: "tab", fetch: fetch as typeof globalThis.fetch } as DataOptions);
    expect(await data.player()).toBe("guest:1");
    expect(session.getItem("irt.guest.p")).toBe(guestToken("guest:1"));

    session.setItem("irt.guest.p", guestToken("guest:expired"));
    await data.playerData.get("save");
    expect(minted).toBe(2);
    expect(session.getItem("irt.guest.p")).toBe(guestToken("guest:2"));
    expect(local.items.size).toBe(0);
  });
});
