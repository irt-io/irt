// @vitest-environment jsdom
import { defineRoom } from "@irtio/room";
import { testRoom } from "@irtio/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { IrtError } from "../index.js";
import { FakeClient, part, settle, stubDialog } from "./fakes.js";
import type { RoomJoinDetail } from "./find.js";
import { RoomPanel } from "./room-panel.js";

function mount(): RoomPanel {
  const panel = document.createElement("irt-room-panel");
  panel.setAttribute("project", "https://rooms.irt.io/demo/");
  document.body.append(panel);
  return panel;
}

function players(panel: RoomPanel): string[] {
  return Array.from(panel.shadowRoot!.querySelectorAll("[part~=player]"), (li) => `${li.getAttribute("part")}: ${li.textContent}`);
}

function answer(status: number, body: unknown) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status }));
  // The nearest-region lookup finds no resolver, as against a router.
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    url.endsWith("/v1/region") ? Promise.resolve(new Response("", { status: 404 })) : fetch(url, init),
  );
  return fetch;
}

beforeAll(stubDialog);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "/play");
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("<irt-room-panel>", () => {
  it("renders the actions with labels and a live status before any room", () => {
    const panel = mount();
    expect(panel).toBeInstanceOf(RoomPanel);
    const status = part(panel, "status");
    expect(status.getAttribute("role")).toBe("status");
    expect(status.textContent).toBe("Not in a room");
    expect(part(panel.invite, "room").hidden).toBe(true);
    expect(part(panel, "actions").hidden).toBe(false);
    expect(part(panel, "create").textContent).toBe("Create room");
    const code = part<HTMLInputElement>(panel, "join-code");
    expect(code.closest("label")!.textContent).toBe("Room code");
  });

  it("takes labels for another language", async () => {
    const panel = mount();
    panel.labels = { create: "Créer une salle", idle: "Hors salle" };
    await settle();
    expect(part(panel, "create").textContent).toBe("Créer une salle");
    expect(part(panel, "status").textContent).toBe("Hors salle");
    expect(part(panel, "quick-join").textContent).toBe("Quick join");
  });

  it("follows the client through connecting, waking, open, reconnecting and closed", async () => {
    const panel = mount();
    const client = new FakeClient();
    panel.client = client.asClient();
    const status = () => [part(panel, "status").dataset.status, part(panel, "status").textContent];
    await settle();
    expect(status()).toEqual(["connecting", "Connecting…"]);
    expect(part(panel, "actions").hidden).toBe(true);

    client.waking();
    await settle();
    expect(status()).toEqual(["waking", "Starting the room…"]);

    client.open();
    await settle();
    expect(status()).toEqual(["open", "Connected"]);

    client.drop();
    await settle();
    expect(status()).toEqual(["reconnecting", "Reconnecting…"]);

    client.closed(new IrtError(4006, "the room kicked this connection"));
    await settle();
    expect(status()).toEqual(["closed", "Disconnected: the room kicked this connection"]);
    expect(part(panel, "actions").hidden).toBe(false);
  });

  it("shows why a client failed before it was ever open", async () => {
    const panel = mount();
    const client = new FakeClient();
    panel.client = client.asClient();
    client.fail(new IrtError(4002, "the room doesn't exist"));
    await settle();
    expect(part(panel, "status").textContent).toBe("Disconnected: the room doesn't exist");
  });

  it("lists players with names, the local player and who is away", async () => {
    const panel = mount();
    const client = new FakeClient();
    client.entries = [
      { player: "alice", name: "", status: { name: "Alice" }, connected: true },
      { player: "bob", name: "Bob", status: { name: "Ignored" }, connected: true },
    ];
    panel.client = client.asClient();
    client.open();
    await settle();
    expect(players(panel)).toEqual(["player you: Alice (you)", "player: Bob"]);

    client.entries[1] = { ...client.entries[1]!, connected: false };
    client.entries.push({ player: "guest:x", name: "", status: null, connected: true });
    client.emit("change", client.entries[1], ["connected"]);
    client.emit("join", client.entries[2]);
    await settle();
    expect(players(panel)).toEqual(["player you: Alice (you)", "player away: Bob (away)", "player: Player x"]);

    client.entries.splice(1, 1);
    client.emit("leave", { player: "bob" });
    await settle();
    expect(players(panel)).toEqual(["player you: Alice (you)", "player: Player x"]);
  });

  it("stops following a client it was given before", async () => {
    const panel = mount();
    const old = new FakeClient();
    panel.client = old.asClient();
    panel.client = new FakeClient().asClient();
    old.closed();
    await settle();
    expect(part(panel, "status").textContent).toBe("Connecting…");
  });

  it("creates a room with a join code, shows its code, link and the QR code asked for, and fires room-join", async () => {
    const fetch = answer(201, { id: "k3j9x2m4q8w1", joinCode: "ABCDEF" });
    const panel = mount();
    panel.setAttribute("qr", "");
    const joins: RoomJoinDetail[] = [];
    panel.addEventListener("room-join", (e) => joins.push(e.detail));
    part(panel, "create").click();
    await vi.waitFor(() => expect(joins).toHaveLength(1));
    expect(joins[0]).toEqual({ room: "k3j9x2m4q8w1", url: "https://rooms.irt.io/demo/k3j9x2m4q8w1", joinCode: "ABCDEF" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://rooms.irt.io/v1/rooms");
    expect(JSON.parse(init.body as string)).toEqual({ project: "demo", joinCode: true });

    expect(part(panel.invite, "room").hidden).toBe(false);
    expect(part(panel.invite, "code").textContent).toBe("ABCDEF");
    expect(part<HTMLInputElement>(panel.invite, "share-link").value).toBe(`${location.origin}/play?code=ABCDEF`);
    const qr = part(panel.invite, "qr");
    expect(qr.getAttribute("role")).toBe("img");
    expect(qr.getAttribute("aria-label")).toBe("QR code for the share link");
    expect(qr.getAttribute("viewBox")).toMatch(/^-4 -4 (\d+) \1$/);
    expect(qr.querySelector("path")!.getAttribute("d")).toMatch(/^M0 0h1v1h-1z/);
  });

  it("links by room ID when the room has no join code, with the page parameters it shares", async () => {
    const panel = mount();
    panel.setAttribute("share-params", "mode");
    panel.room = "duel-7";
    history.replaceState(null, "", "/play?screen=tv-1&mode=duel&code=OLDOLD#top");
    await settle();
    expect(panel.link).toBe(`${location.origin}/play?mode=duel&room=duel-7`);
    expect(part(panel.invite, "code-row").hidden).toBe(true);
  });

  it("joins by code from the form, in any case", async () => {
    const fetch = answer(200, { room: "r1" });
    const panel = mount();
    const joins: RoomJoinDetail[] = [];
    panel.addEventListener("room-join", (e) => joins.push(e.detail));
    part<HTMLInputElement>(panel, "join-code").value = " abcdef ";
    part<HTMLFormElement>(panel, "join-form").requestSubmit();
    await vi.waitFor(() => expect(joins).toEqual([{ room: "r1", url: "https://rooms.irt.io/demo/r1", joinCode: "ABCDEF" }]));
    expect(fetch.mock.calls[0]![0]).toBe("https://rooms.irt.io/v1/codes/demo/ABCDEF");
  });

  it("shows the router's message when a code is unknown, and enables the buttons again", async () => {
    answer(404, { code: "not_found", detail: "no room has that join code" });
    const panel = mount();
    part<HTMLInputElement>(panel, "join-code").value = "ZZZZZZ";
    part<HTMLFormElement>(panel, "join-form").requestSubmit();
    expect(part<HTMLButtonElement>(panel, "join").disabled).toBe(true);
    expect(part(panel, "actions").getAttribute("aria-busy")).toBe("true");
    await vi.waitFor(() => expect(part(panel, "error").textContent).toBe("no room has that join code"));
    expect(part(panel, "error").getAttribute("role")).toBe("alert");
    expect(part<HTMLButtonElement>(panel, "join").disabled).toBe(false);
  });

  it("quick joins, and shows the router's 403 when the project has it off", async () => {
    const panel = mount();
    const joins: RoomJoinDetail[] = [];
    panel.addEventListener("room-join", (e) => joins.push(e.detail));
    answer(403, { code: "forbidden", detail: "the project's players.quickJoin setting is off" });
    part(panel, "quick-join").click();
    await vi.waitFor(() => expect(part(panel, "error").textContent).toBe("the project's players.quickJoin setting is off"));
    expect(joins).toEqual([]);

    const fetch = answer(200, { id: "pub1", joinCode: null });
    part(panel, "quick-join").click();
    await vi.waitFor(() => expect(joins).toEqual([{ room: "pub1", url: "https://rooms.irt.io/demo/pub1", joinCode: null }]));
    expect(fetch.mock.calls[0]![0]).toBe("https://rooms.irt.io/v1/quick-join");
    expect(part(panel, "error").textContent).toBe("");
  });

  it("joins the room a share link names when it opens", async () => {
    const fetch = answer(200, { room: "r9" });
    history.replaceState(null, "", "/play?code=abcdef");
    const panel = mount();
    const joins: RoomJoinDetail[] = [];
    panel.addEventListener("room-join", (e) => joins.push(e.detail));
    await vi.waitFor(() => expect(joins).toEqual([{ room: "r9", url: "https://rooms.irt.io/demo/r9", joinCode: "ABCDEF" }]));
    expect(fetch).toHaveBeenCalledOnce();

    history.replaceState(null, "", "/play?room=duel-7");
    const second = mount();
    const more: RoomJoinDetail[] = [];
    second.addEventListener("room-join", (e) => more.push(e.detail));
    await vi.waitFor(() => expect(more).toEqual([{ room: "duel-7", url: "https://rooms.irt.io/demo/duel-7", joinCode: null }]));
  });

  it("saves the name, fires name-change and puts it in the presence status beside other fields", async () => {
    const panel = mount();
    const client = new FakeClient();
    client.entries = [{ player: "alice", name: "", status: { ready: true }, connected: true }];
    panel.client = client.asClient();
    client.open();
    await settle();
    expect(part(panel, "name-form").hidden).toBe(false);
    const names: string[] = [];
    panel.addEventListener("name-change", (e) => names.push(e.detail.name));
    part<HTMLInputElement>(panel, "name").value = "  Alice  ";
    part<HTMLFormElement>(panel, "name-form").requestSubmit();
    expect(names).toEqual(["Alice"]);
    expect(client.statuses).toEqual([{ ready: true, name: "Alice" }]);
    expect(panel.playerName).toBe("Alice");
    expect(localStorage.getItem("irt.name.demo")).toBe("Alice");
  });

  it("takes the name before the player is in a room, and sends it once they are", async () => {
    const panel = mount();
    expect(part(panel, "name-form").hidden).toBe(false);
    part<HTMLInputElement>(panel, "name").value = "Alice";
    part<HTMLFormElement>(panel, "name-form").requestSubmit();
    expect(panel.playerName).toBe("Alice");
    const client = new FakeClient();
    client.entries = [{ player: "alice", name: "", status: null, connected: true }];
    panel.client = client.asClient();
    client.open();
    await settle();
    expect(client.statuses).toEqual([{ name: "Alice" }]);
  });

  it("keeps a name taken before joining when storage is blocked", async () => {
    const blocked = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    onTestFinished(() => blocked.mockRestore());
    const panel = mount();
    part<HTMLInputElement>(panel, "name").value = "Alice";
    part<HTMLFormElement>(panel, "name-form").requestSubmit();
    const client = new FakeClient();
    client.entries = [{ player: "alice", name: "", status: null, connected: true }];
    panel.client = client.asClient();
    client.open();
    await settle();
    expect(client.statuses).toEqual([{ name: "Alice" }]);
    client.reopen();
    expect(client.statuses).toEqual([{ name: "Alice" }, { name: "Alice" }]);
  });

  it("sends a saved name when the client opens and again after a resync", async () => {
    localStorage.setItem("irt.name.demo", "Alice");
    const panel = mount();
    expect(part<HTMLInputElement>(panel, "name").value).toBe("Alice");
    const client = new FakeClient();
    client.entries = [{ player: "alice", name: "", status: null, connected: true }];
    panel.client = client.asClient();
    client.open();
    await settle();
    expect(client.statuses).toEqual([{ name: "Alice" }]);
    client.reopen();
    expect(client.statuses).toEqual([{ name: "Alice" }, { name: "Alice" }]);
  });

  it("keeps this tab's name when another tab saves one, and starts a new tab with the last one saved", async () => {
    const panel = mount();
    part<HTMLInputElement>(panel, "name").value = "Bob";
    part<HTMLFormElement>(panel, "name-form").requestSubmit();
    // Another tab of the same browser saves its name.
    localStorage.setItem("irt.name.demo", "Carol");
    const client = new FakeClient();
    client.entries = [{ player: "alice", name: "", status: null, connected: true }];
    panel.client = client.asClient();
    client.open();
    await settle();
    client.reopen();
    expect(client.statuses).toEqual([{ name: "Bob" }, { name: "Bob" }]);
    sessionStorage.clear();
    expect(mount().playerName).toBe("Carol");
  });

  it("keeps the name under the project's slug from its project attribute", () => {
    const panel = document.createElement("irt-room-panel");
    panel.setAttribute("project", "https://rooms.irt.io/dots/");
    document.body.append(panel);
    part<HTMLInputElement>(panel, "name").value = "Alice";
    part<HTMLFormElement>(panel, "name-form").requestSubmit();
    expect(localStorage.getItem("irt.name.dots")).toBe("Alice");
  });

  it("shows a name chosen in the panel to every player of a real room, and a name the room sets over it", async () => {
    const room = testRoom(
      defineRoom({
        onJoin(connection, { room }) {
          if (connection.player === "bob") room.presence.set("bob", { name: "Bob the Host" });
        },
      }),
    );
    const alice = await room.connect({ player: "alice" });
    const bob = await room.connect({ player: "bob" });
    localStorage.setItem("irt.name.demo", "Alice");
    const panel = mount();
    panel.client = alice.client;
    const watching = mount();
    watching.project = "https://rooms.irt.io/elsewhere/";
    watching.client = bob.client;
    await settle();
    await room.settle();
    expect(room.live.presence.get("alice")!.status).toEqual({ name: "Alice" });
    expect(players(watching)).toEqual(["player: Alice", "player you: Bob the Host (you)"]);
    expect(players(panel)).toEqual(["player you: Alice (you)", "player: Bob the Host"]);
  });
});
