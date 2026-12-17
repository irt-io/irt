// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { part, settle, stubDialog } from "./fakes.js";
import type { RoomJoinDetail } from "./find.js";
import { Invite } from "./invite.js";

function mount(): Invite {
  const el = document.createElement("irt-invite");
  el.setAttribute("project", "https://rooms.irt.io/demo/");
  document.body.append(el);
  return el;
}

beforeAll(stubDialog);
beforeEach(() => history.replaceState(null, "", "/play"));
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("<irt-invite>", () => {
  it("shows nothing but the link to irt.io until it has a room", () => {
    const el = mount();
    expect(part(el, "room").hidden).toBe(true);
    expect(part(el, "link").textContent).toBe("irt.io");
  });

  it("shows the code and share link, copies the link, and draws a QR code only with the qr attribute", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const el = mount();
    el.room = "r1";
    el.code = "ABCDEF";
    await settle();
    expect(part(el, "code").textContent).toBe("ABCDEF");
    expect(part(el, "code-row").hidden).toBe(false);
    expect(part<HTMLInputElement>(el, "share-link").value).toBe(`${location.origin}/play?code=ABCDEF`);
    expect(part(el, "qr").hasAttribute("hidden")).toBe(true);
    el.setAttribute("qr", "");
    await settle();
    expect(part(el, "qr").hasAttribute("hidden")).toBe(false);
    expect(part(el, "qr").querySelector("path")!.getAttribute("d")).toMatch(/^M0 0h1v1h-1z/);

    el.labels = { copy: "Copier", copied: "Copié" };
    await settle();
    expect(part(el, "copy").textContent).toBe("Copier");
    part(el, "copy").click();
    await settle();
    expect(writeText).toHaveBeenCalledWith(`${location.origin}/play?code=ABCDEF`);
    expect(part(el, "copy").textContent).toBe("Copié");
  });

  it("links to the page without its own parameters, unless share-params names them", async () => {
    history.replaceState(null, "", "/tv?screen=r1&mode=duel&mode=fast&lang=fr&code=OLDOLD#scores");
    const el = mount();
    el.room = "r1";
    await settle();
    expect(el.link).toBe(`${location.origin}/tv?room=r1`);
    // A room ID isn't a join code, so only the link shows.
    expect(part(el, "code-row").hidden).toBe(true);

    el.setAttribute("share-params", "mode  lang room");
    el.code = "ABCDEF";
    await settle();
    expect(el.link).toBe(`${location.origin}/tv?mode=duel&mode=fast&lang=fr&code=ABCDEF`);
    expect(part<HTMLInputElement>(el, "share-link").value).toBe(el.link);
  });

  it("says when the browser refuses to copy", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: async () => Promise.reject(new DOMException("Document is not focused.", "NotAllowedError")) } });
    const el = mount();
    el.room = "r1";
    await settle();
    part(el, "copy").click();
    await settle();
    expect(part(el, "copy").textContent).toBe("Couldn't copy");
  });

  it("joins the room its share link names, and says why when the code is unknown", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ room: "r9" }), { status: 200 })));
    history.replaceState(null, "", "/play?code=abcdef");
    const el = mount();
    const joins: RoomJoinDetail[] = [];
    el.addEventListener("room-join", (e) => joins.push(e.detail));
    await vi.waitFor(() => expect(joins).toEqual([{ room: "r9", url: "https://rooms.irt.io/demo/r9", joinCode: "ABCDEF" }]));
    expect(el.room).toBe("r9");

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "no room has that join code" } }), { status: 404 })));
    history.replaceState(null, "", "/play?code=zzzzzz");
    const second = mount();
    await vi.waitFor(() => expect(part(second, "error").textContent).toBe("no room has that join code"));
  });
});
