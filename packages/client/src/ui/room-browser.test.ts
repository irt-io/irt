// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { part, settle, stubDialog } from "./fakes.js";
import type { RoomJoinDetail } from "./find.js";
import { RoomBrowser } from "./room-browser.js";

const rooms = [
  { id: "r1", type: "match", players: 2, maxPlayers: 4, meta: { name: "Friday duel" } },
  { id: "r2", type: "match", players: 4, maxPlayers: 4, meta: null },
];

function answer(...bodies: [number, unknown][]) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
    const [status, body] = bodies.length > 1 ? bodies.shift()! : bodies[0]!;
    return new Response(JSON.stringify(body), { status });
  });
  // The nearest-region lookup finds no resolver, as against a router.
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    url.endsWith("/v1/region") ? Promise.resolve(new Response("", { status: 404 })) : fetch(url, init),
  );
  return fetch;
}

function create(dialog = false): RoomBrowser {
  const el = document.createElement("irt-room-browser");
  el.setAttribute("project", "https://rooms.irt.io/demo/");
  el.setAttribute("type", "match");
  if (dialog) el.setAttribute("dialog", "");
  return el;
}

const listed = (el: RoomBrowser) =>
  Array.from(el.shadowRoot!.querySelectorAll("[part~=room]"), (li) => Array.from(li.children, (c) => c.textContent).join(" | "));

beforeAll(stubDialog);
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("<irt-room-browser>", () => {
  it("lists the type's public rooms with players out of max when added, and marks full ones", async () => {
    const fetch = answer([200, { rooms }]);
    const el = create();
    document.body.append(el);
    await vi.waitFor(() => expect(listed(el)).toEqual(["Friday duel | 2/4 | Join", "r2 | 4/4 | Full"]));
    expect(fetch.mock.calls[0]![0]).toBe("https://rooms.irt.io/v1/rooms/demo?public&type=match");
    const buttons = el.shadowRoot!.querySelectorAll<HTMLButtonElement>("[part~=join-room]");
    expect(Array.from(buttons, (b) => b.disabled)).toEqual([false, true]);
    expect(part(el, "empty").textContent).toBe("");
  });

  it("joins a listed room by ID and fires room-join", async () => {
    answer([200, { rooms }]);
    const el = create();
    document.body.append(el);
    const joins: RoomJoinDetail[] = [];
    el.addEventListener("room-join", (e) => joins.push(e.detail));
    await vi.waitFor(() => expect(listed(el)).toHaveLength(2));
    el.shadowRoot!.querySelector<HTMLButtonElement>("[data-room=r1]")!.click();
    await vi.waitFor(() => expect(joins).toEqual([{ room: "r1", url: "https://rooms.irt.io/demo/r1", joinCode: null }]));
  });

  it("refreshes only on the button and on opening its dialog, and says when there are none", async () => {
    const fetch = answer([200, { rooms: [] }]);
    const el = create(true);
    document.body.append(el);
    await settle();
    expect(fetch).not.toHaveBeenCalled();
    el.show();
    await vi.waitFor(() => expect(part(el, "empty").textContent).toBe("No public rooms right now"));
    part(el, "refresh").click();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(part<HTMLButtonElement>(el, "refresh").disabled).toBe(false));
    el.close();
    el.show();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  });

  it("creates public rooms of its type and quick joins it", async () => {
    const fetch = answer([200, { rooms: [] }], [201, { id: "new1", joinCode: "ABCDEF" }]);
    const el = create();
    document.body.append(el);
    const joins: RoomJoinDetail[] = [];
    el.addEventListener("room-join", (e) => joins.push(e.detail));
    await settle();
    part(el, "create").click();
    await vi.waitFor(() => expect(joins).toEqual([{ room: "new1", url: "https://rooms.irt.io/demo/new1", joinCode: "ABCDEF" }]));
    expect(JSON.parse(fetch.mock.calls[1]![1].body as string)).toEqual({ project: "demo", type: "match", public: true, joinCode: true });
    part(el, "quick-join").click();
    await vi.waitFor(() => expect(joins).toHaveLength(2));
    expect(JSON.parse(fetch.mock.calls[2]![1].body as string)).toEqual({ project: "demo", type: "match" });
  });

  it("shows why the list failed, and takes labels", async () => {
    answer([429, { detail: "too many requests" }]);
    const el = create();
    el.labels = { refresh: "Actualiser", players: "{n} sur {max}" };
    document.body.append(el);
    await vi.waitFor(() => expect(part(el, "error").textContent).toBe("too many requests"));
    expect(part(el, "refresh").textContent).toBe("Actualiser");
  });
});
