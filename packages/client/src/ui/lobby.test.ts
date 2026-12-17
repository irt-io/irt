// @vitest-environment jsdom
import { defineRoom, defineSchema, entity } from "@irtio/room";
import { createTestHost } from "@irtio/testing";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Handoff } from "../client.js";
import { FakeClient, part, settle, stubDialog } from "./fakes.js";
import { LobbyPanel } from "./lobby.js";

const names = (el: Element) => Array.from(el.shadowRoot!.querySelectorAll("[part~=lobby-player] > span"), (s) => s.textContent);

beforeAll(stubDialog);

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("<irt-lobby>", () => {
  it("shows who is ready, counts down and fires handoff", async () => {
    const host = createTestHost({ lobby: { minPlayers: 2, maxPlayers: 4, countdown: 3, to: { type: "match" } } }, {
      types: { match: defineRoom({}) },
    });
    const lobby = host.room("lobby");
    const ada = await lobby.connect({ player: "ada" });
    const bob = await lobby.connect({ player: "bob" });
    const el = document.createElement("irt-lobby");
    expect(el).toBeInstanceOf(LobbyPanel);
    el.setAttribute("project", "http://memory.test/test/");
    document.body.append(el);
    expect(el.invite.getAttribute("project")).toBe("http://memory.test/test/");
    el.client = ada.client;
    expect([el.invite.room, el.invite.code]).toEqual(["lobby", null]);
    el.invite.code = "ABCD";
    el.client = ada.client;
    expect(el.invite.code).toBe("ABCD");
    const other = await host.room("other").connect({ player: "cy" });
    el.client = other.client;
    expect([el.invite.room, el.invite.code]).toEqual(["other", null]);
    el.client = ada.client;
    const handoffs: Handoff[] = [];
    el.addEventListener("handoff", (e) => handoffs.push(e.detail));
    await host.tick();
    await settle();
    expect(part(el, "lobby").hidden).toBe(false);
    expect(part(el, "phase").textContent).toBe("Waiting for players");
    expect(part(el, "start").hidden).toBe(false);

    part(el, "ready").click();
    await bob.client.setLobbyReady(true);
    await host.tick();
    await settle();
    expect(part(el, "ready").textContent).toBe("Not ready");
    expect(names(el)).toEqual(["Player ada (you, leader, ready)", "Player bob (ready)"]);
    expect(part(el, "phase").textContent).toBe("Starting in 3…");
    expect(part(el, "cancel").hidden).toBe(false);

    await host.advance(3000);
    await host.tick(4);
    await settle();
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]!.client?.readyState).toBe("open");
    expect(handoffs[0]!.as(defineSchema({}))).toBe(handoffs[0]!.client);
    expect(() => handoffs[0]!.as(defineSchema({ state: entity("race", { lap: "u8" }) }))).toThrow(/has schema hash 0x[0-9a-f]{16}, not/);
    expect(part(el, "phase").textContent).toBe("Joining the game…");
    host.parent.close();
  });

  it("shows a party's phase again once its people are in the match", async () => {
    const host = createTestHost({ party: { maxPlayers: 4, countdown: 0, to: { type: "match" } } }, {
      types: { match: defineRoom({}) },
    });
    const ada = await host.room("party").connect({ player: "ada" });
    const el = document.createElement("irt-lobby");
    document.body.append(el);
    el.client = ada.client;
    const handoffs: Handoff[] = [];
    el.addEventListener("handoff", (e) => handoffs.push(e.detail));
    part(el, "ready").click();
    await settle();
    await host.tick(4);
    await settle();
    expect(handoffs).toHaveLength(1);
    expect(ada.client.readyState).toBe("open");
    expect(part(el, "phase").textContent).toBe("Waiting for players");
    expect(part(el, "phase").dataset.phase).toBe("waiting");
    host.parent.close();
  });

  it("shows why a handoff failed", async () => {
    const host = createTestHost({ lobby: { maxPlayers: 4, countdown: 0, to: { type: "nowhere" } } });
    const ada = await host.room("lobby").connect({ player: "ada" });
    const el = document.createElement("irt-lobby");
    document.body.append(el);
    el.client = ada.client;
    el.labels = { failed: { unavailable: "Raté" } as never };
    part(el, "ready").click();
    await settle();
    await host.tick(2);
    await settle();
    expect(part(el, "failed").textContent).toBe("Raté");
    host.parent.close();
  });

  it("lets the leader pass the lead to another connected player, and no one else", async () => {
    const client = new FakeClient();
    client.entries = [
      { player: "alice", name: "Alice", status: null, connected: true },
      { player: "bob", name: "Bob", status: null, connected: true },
      { player: "cy", name: "Cy", status: null, connected: false },
    ];
    client.lobby = { phase: "waiting", ready: [], max: 4, startsAt: null, failed: null } as never;
    client.leader = "bob";
    client.open();
    const el = document.createElement("irt-lobby");
    document.body.append(el);
    el.client = client.asClient();
    await settle();
    expect(el.shadowRoot!.querySelectorAll("[part~=make-leader]")).toHaveLength(0);
    expect(names(el)).toEqual(["Alice (you)", "Bob (leader)", "Cy"]);

    client.leader = "alice";
    client.emit("leader");
    await settle();
    const buttons = el.shadowRoot!.querySelectorAll<HTMLButtonElement>("[part~=make-leader]");
    expect(Array.from(buttons, (b) => [b.dataset.player, b.textContent])).toEqual([["bob", "Make leader"]]);
    buttons[0]!.click();
    expect(client.calls).toEqual([["lead", "bob"]]);
  });

  it("keeps the players' rows through the countdown and presence changes, so focus stays put", async () => {
    vi.useFakeTimers();
    const client = new FakeClient();
    client.entries = [
      { player: "alice", name: "Alice", status: null, connected: true },
      { player: "bob", name: "Bob", status: null, connected: true },
    ];
    let now = 0;
    (client as unknown as { serverTime(): number }).serverTime = () => now;
    client.lobby = { phase: "countdown", ready: [], max: 4, startsAt: 5000, failed: null } as never;
    client.leader = "alice";
    client.open();
    const el = document.createElement("irt-lobby");
    document.body.append(el);
    el.client = client.asClient();
    await vi.advanceTimersByTimeAsync(0);
    const button = el.shadowRoot!.querySelector<HTMLButtonElement>("[part~=make-leader]")!;
    button.focus();
    now = 2500;
    await vi.advanceTimersByTimeAsync(500);
    expect(part(el, "phase").textContent).toBe("Starting in 3…");
    client.entries = [...client.entries, { player: "cy", name: "Cy", status: null, connected: true }];
    client.emit("join");
    await vi.advanceTimersByTimeAsync(0);
    expect(names(el)).toEqual(["Alice (you, leader)", "Bob", "Cy"]);
    expect(el.shadowRoot!.activeElement).toBe(button);
    expect(button.isConnected).toBe(true);
    el.remove();
    expect(client.listenerCount()).toBe(0);
  });

  it("opens as a dialog with the invite inside", async () => {
    const el = document.createElement("irt-lobby");
    el.setAttribute("dialog", "");
    el.setAttribute("qr", "");
    document.body.append(el);
    el.invite.room = "r1";
    el.invite.code = "ABCDEF";
    el.show();
    await settle();
    expect(el.shadowRoot!.querySelector("dialog")!.open).toBe(true);
    expect(part(el.invite, "code").textContent).toBe("ABCDEF");
    expect(part(el.invite, "qr").hasAttribute("hidden")).toBe(false);
    el.close();
    expect(el.shadowRoot!.querySelector("dialog")!.open).toBe(false);
  });

  it("shares only the page parameters its share-params names", async () => {
    history.replaceState(null, "", "/party?screen=lobby&mode=duel");
    try {
      const el = document.createElement("irt-lobby");
      el.setAttribute("share-params", "mode");
      document.body.append(el);
      el.invite.room = "lobby";
      await settle();
      expect(el.invite.getAttribute("share-params")).toBe("mode");
      expect(el.invite.link).toBe(`${location.origin}/party?mode=duel&room=lobby`);
      el.removeAttribute("share-params");
      expect(el.invite.link).toBe(`${location.origin}/party?room=lobby`);
    } finally {
      history.replaceState(null, "", "/");
    }
  });
});
