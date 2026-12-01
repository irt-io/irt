// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomClient } from "../client.js";
import { type DevPanel, devPanel, PREVIOUS_SESSIONS } from "../dev.js";
import { part, settle } from "./fakes.js";

const shortcut = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "`", code: "Backquote", ctrlKey: true, bubbles: true }));
const press = (target: Element, key: string) => target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, composed: true, cancelable: true }));
const focused = (panel: DevPanel) => panel.shadowRoot!.activeElement as HTMLElement | null;
const visibleMenu = (panel: DevPanel) => Array.from(panel.shadowRoot!.querySelectorAll<HTMLElement>('[part~="menu"]')).find((m) => !m.hidden)!;

/** The visible row whose text starts with `text`. */
function row(panel: DevPanel, text: string): HTMLElement {
  const found = Array.from(visibleMenu(panel).querySelectorAll<HTMLElement>('[part~="row"]')).find((r) => r.textContent!.trim().startsWith(text));
  if (!found) throw new Error(`no row ${text}`);
  return found;
}

function input<T extends HTMLElement = HTMLInputElement>(panel: DevPanel, label: string): T {
  return row(panel, label).querySelector<T>('input, select, textarea, button:not([part~="reset"])')! as T;
}

function change(el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) {
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

/** A new page load: the panel there is a new session. */
async function reload(): Promise<DevPanel> {
  await vi.advanceTimersByTimeAsync(300);
  document.body.replaceChildren();
  vi.setSystemTime(Date.now() + 60_000);
  return devPanel();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("<irt-dev-panel>", () => {
  it("shows a badge with the shortcut, which opens the panel and focuses its first row; Escape closes it and returns focus", () => {
    const game = document.createElement("button");
    document.body.append(game);
    game.focus();
    const panel = devPanel();
    expect(part(panel, "badge").textContent).toContain("Ctrl+`");
    expect(panel.isOpen).toBe(false);
    shortcut();
    expect(panel.isOpen).toBe(true);
    expect(part(panel, "badge").hidden).toBe(true);
    expect(focused(panel)!.textContent).toBe("Network");
    press(focused(panel)!, "Escape");
    expect(panel.isOpen).toBe(false);
    expect(document.activeElement).toBe(game);
    part(panel, "badge").click();
    expect(panel.isOpen).toBe(true);
    shortcut();
    expect(panel.isOpen).toBe(false);
  });

  it("shows an icon on the bar for each network effect in play, until it's turned off", async () => {
    const panel = devPanel();
    const effects = () => Array.from(part(panel, "effects").querySelectorAll<HTMLElement>('[part~="effect"]'), (e) => `${e.dataset.effect} ${e.textContent}`);
    expect(effects()).toEqual([]);
    panel.open();
    row(panel, "Network").click();
    change(input<HTMLSelectElement>(panel, "Preset"), "3");
    input(panel, "Offline").click();
    await vi.advanceTimersByTimeAsync(0);
    expect(effects()).toEqual(["offline Offline", "latency 150 ms", "jitter ±40", "loss 2%"]);
    expect(part(panel, "badge").getAttribute("aria-label")).toMatch(/simulating offline, 150 ms added round trip, 40 ms jitter, 2% packet loss/);
    input(panel, "Offline").click();
    change(input<HTMLSelectElement>(panel, "Preset"), "0");
    await vi.advanceTimersByTimeAsync(0);
    expect(effects()).toEqual([]);
    expect(part(panel, "badge").title).toBe("");
  });

  it("returns the panel already in the page", () => {
    expect(devPanel()).toBe(devPanel());
    expect(document.querySelectorAll("irt-dev-panel")).toHaveLength(1);
  });

  it("keeps keys and clicks in the panel from the game's listeners", () => {
    const panel = devPanel();
    const heard: string[] = [];
    for (const type of ["keydown", "click"]) window.addEventListener(type, () => heard.push(type));
    panel.text("Name");
    panel.open();
    press(input(panel, "Name"), "w");
    input(panel, "Name").click();
    expect(heard).toEqual([]);
  });

  it("gives each kind of control its value, calling onChange as it changes", () => {
    const panel = devPanel();
    const changes: unknown[] = [];
    const onChange = (v: unknown) => changes.push(v);
    const speed = panel.slider("Speed", { min: 0, max: 20, step: 0.5, value: 6, onChange });
    const lives = panel.number("Lives", { value: 3, min: 1, onChange });
    const name = panel.text("Name", { value: "Ada", onChange });
    const notes = panel.text("Notes", { multiline: true, onChange });
    const mode = panel.select("Mode", { options: ["easy", "hard"], onChange });
    const team = panel.radio("Team", { options: [{ value: 1, label: "Red" }, { value: 2, label: "Blue" }], value: 2, onChange });
    const god = panel.checkbox("God mode", { onChange });
    panel.open();

    expect(row(panel, "Speed").querySelector("output")!.textContent).toBe("6");
    change(input(panel, "Speed"), "7.5");
    expect(speed.value).toBe(7.5);
    expect(row(panel, "Speed").querySelector("output")!.textContent).toBe("7.5");
    change(input(panel, "Lives"), "0");
    expect(lives.value).toBe(3);
    change(input(panel, "Lives"), "5");
    change(input(panel, "Name"), "Grace");
    change(input<HTMLTextAreaElement>(panel, "Notes"), "line 1\nline 2");
    change(input<HTMLSelectElement>(panel, "Mode"), "1");
    const red = row(panel, "Team").querySelector<HTMLInputElement>("input")!;
    red.checked = true;
    red.dispatchEvent(new Event("input", { bubbles: true }));
    input(panel, "God mode").click();

    expect([lives.value, name.value, notes.value, mode.value, team.value, god.value]).toEqual([5, "Grace", "line 1\nline 2", "hard", 1, true]);
    expect(changes).toEqual([7.5, 5, "Grace", "line 1\nline 2", "hard", 1, true]);
    speed.value = 2;
    expect(input(panel, "Speed").value).toBe("2");
    expect(changes.at(-1)).toBe(2);
    expect(() => (speed.value = 30)).toThrow(RangeError);
    speed.reset();
    expect(speed.value).toBe(6);
  });

  it("binds an object's fields, picking each one's control from its value and options", () => {
    const panel = devPanel();
    const tuning = { gravity: 9.8, jumps: 2, weapon: "sword", fly: false, title: "" };
    panel.bind(tuning, "gravity", { min: 0, max: 20 });
    panel.bind(tuning, "jumps");
    panel.bind(tuning, "weapon", { options: ["sword", "bow"], radio: true });
    panel.bind(tuning, "fly", { label: "Can fly" });
    panel.bind(tuning, "title");
    panel.open();
    expect(input(panel, "gravity").type).toBe("range");
    expect(input(panel, "jumps").type).toBe("number");
    expect(input(panel, "weapon").type).toBe("radio");
    expect(input(panel, "title").type).toBe("text");
    change(input(panel, "gravity"), "3.2");
    input(panel, "Can fly").click();
    expect(tuning).toMatchObject({ gravity: 3.2, fly: true });
  });

  it("adds buttons with a caption above, as a list of items to give", () => {
    const panel = devPanel();
    const given: string[] = [];
    const items = panel.menu("Items");
    for (const item of ["Sword", "Shield"]) items.button(item, { text: "Add to inventory", onClick: () => void given.push(item) });
    panel.button("Respawn", { onClick: () => void given.push("respawn") });
    panel.open();
    input(panel, "Respawn").click();
    row(panel, "Items").click();
    expect(row(panel, "Shield").querySelector('[part~="label"]')!.textContent).toBe("Shield");
    expect(input(panel, "Shield").textContent).toBe("Add to inventory");
    input(panel, "Shield").click();
    expect(given).toEqual(["respawn", "Shield"]);
  });

  it("shows only a submenu and its back button while it's open, and goes back with Escape or Back", () => {
    const panel = devPanel();
    panel.slider("Speed", { min: 0, max: 10 });
    const items = panel.menu("Items");
    items.checkbox("Infinite ammo");
    items.menu("Rare").button("Crown", { onClick: () => {} });
    panel.open();
    row(panel, "Items").click();
    expect(visibleMenu(panel).getAttribute("aria-label")).toBe("Items");
    expect(part(panel, "back").hidden).toBe(false);
    expect(part(panel, "title").textContent).toBe("Items");
    expect(focused(panel)).toBe(input(panel, "Infinite ammo"));
    row(panel, "Rare").click();
    expect(part(panel, "title").textContent).toBe("Items › Rare");
    press(focused(panel)!, "Escape");
    expect(focused(panel)!.textContent).toBe("Rare");
    part(panel, "back").click();
    expect(part(panel, "back").hidden).toBe(true);
    expect(focused(panel)!.textContent).toBe("Items");
    expect(input(panel, "Speed")).toBeDefined();
  });

  it("moves between rows with the arrow keys, opens submenus with Right and changes selects with Left and Right", () => {
    const panel = devPanel();
    const mode = panel.select("Mode", { options: ["easy", "normal", "hard"] });
    panel.checkbox("Fog");
    panel.menu("Items").button("Sword", { onClick: () => {} });
    panel.open();
    expect(focused(panel)!.textContent).toBe("Network");
    press(focused(panel)!, "ArrowDown");
    expect(focused(panel)!.textContent).toBe("Room");
    press(focused(panel)!, "End");
    expect(focused(panel)!.textContent).toBe("Items");
    press(focused(panel)!, "ArrowUp");
    expect(focused(panel)).toBe(input(panel, "Fog"));
    press(focused(panel)!, "Enter");
    expect(input(panel, "Fog").checked).toBe(true);
    press(focused(panel)!, "ArrowUp");
    press(focused(panel)!, "ArrowRight");
    press(focused(panel)!, "ArrowRight");
    expect(mode.value).toBe("hard");
    press(focused(panel)!, "ArrowRight");
    expect(mode.value).toBe("hard");
    press(focused(panel)!, "End");
    press(focused(panel)!, "ArrowRight");
    expect(part(panel, "title").textContent).toBe("Items");
    press(focused(panel)!, "ArrowUp");
    expect(focused(panel)).toBe(part(panel, "back"));
    press(focused(panel)!, "ArrowLeft");
    expect(part(panel, "title").textContent).toBe("Dev");
  });

  it("replaces a control added again with the same label, as setup code run twice does", () => {
    const panel = devPanel();
    panel.slider("Speed", { min: 0, max: 10, value: 1 });
    const second = panel.slider("Speed", { min: 0, max: 50, value: 20 });
    panel.open();
    expect(Array.from(visibleMenu(panel).querySelectorAll("input[type=range]"))).toHaveLength(1);
    expect(input(panel, "Speed").max).toBe("50");
    expect(second.value).toBe(20);
  });

  it("removes a control, and clears a menu to build its list again", () => {
    const panel = devPanel();
    const fog = panel.checkbox("Fog");
    const items = panel.menu("Items");
    items.button("Sword", { onClick: () => {} });
    fog.remove();
    items.clear();
    items.button("Bow", { onClick: () => {} });
    panel.open();
    expect(() => row(panel, "Fog")).toThrow();
    row(panel, "Items").click();
    expect(() => row(panel, "Sword")).toThrow();
    expect(row(panel, "Bow")).toBeDefined();
  });

  it("keeps the values a session edited, and restores an earlier session's, in controls added later too", async () => {
    let panel = devPanel();
    let speed = panel.slider("Speed", { min: 0, max: 20, value: 6 });
    panel.menu("Enemies").number("Count", { value: 4 });
    panel.open();
    change(input(panel, "Speed"), "12");
    row(panel, "Enemies").click();
    change(input(panel, "Count"), "9");
    expect(panel.edits).toEqual({ Speed: 12, "Enemies/Count": 9 });

    panel = await reload();
    speed = panel.slider("Speed", { min: 0, max: 20, value: 6 });
    expect(speed.value).toBe(6);
    const [earlier] = panel.previousSessions();
    expect(earlier!.values).toEqual({ Speed: 12, "Enemies/Count": 9 });
    panel.restoreSession(earlier!);
    expect(speed.value).toBe(12);
    const count = panel.menu("Enemies").number("Count", { value: 4 });
    expect(count.value).toBe(9);
    expect(panel.edits).toEqual({ Speed: 12, "Enemies/Count": 9 });
  });

  it("lists earlier sessions under Saved values, restoring one with a click, and skips values a control no longer takes", async () => {
    let panel = devPanel();
    panel.slider("Speed", { min: 0, max: 20 });
    panel.text("Name");
    panel.open();
    change(input(panel, "Speed"), "15");
    change(input(panel, "Name"), "Ada");

    panel = await reload();
    const speed = panel.slider("Speed", { min: 0, max: 10 });
    const name = panel.text("Name");
    panel.open();
    row(panel, "Saved values").click();
    const session = visibleMenu(panel).querySelector('[part~="session"]')!;
    expect(Array.from(session.querySelectorAll("dt, dd"), (el) => el.textContent)).toEqual(["Speed", "15", "Name", '"Ada"']);
    session.querySelector("button")!.click();
    expect(speed.value).toBe(0);
    expect(name.value).toBe("Ada");
  });

  it(`keeps the ${PREVIOUS_SESSIONS} sessions before this one that edited something, leaving out the panel's own settings`, async () => {
    let panel = devPanel();
    for (let i = 0; i < PREVIOUS_SESSIONS + 2; i++) {
      panel.number("Seed").value = i + 1;
      panel = await reload();
    }
    panel.open();
    row(panel, "Network").click();
    change(input(panel, "Latency"), "200");
    await vi.advanceTimersByTimeAsync(300);
    const sessions = panel.previousSessions();
    expect(sessions.map((s) => s.values.Seed)).toEqual([7, 6, 5, 4, 3]);
    expect(panel.edits).toEqual({});
  });

  it("downloads a session's values as JSON", async () => {
    const panel = devPanel();
    panel.slider("Speed", { min: 0, max: 20 }).value = 3;
    let blob: Blob | undefined;
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: (b: Blob) => ((blob = b), "blob:x"), revokeObjectURL: () => {} }));
    let name = "";
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      name = this.download;
    });
    panel.open();
    row(panel, "Saved values").click();
    row(panel, "This session").querySelectorAll("button")[1]!.click();
    expect(name).toMatch(/^irt-dev-values-\d{4}-\d\d-\d\d-\d\d-\d\d\.json$/);
    expect(JSON.parse(await blob!.text())).toEqual({ started: expect.any(String), values: { Speed: 3 } });
    click.mockRestore();
  });

  it("resets every control the game added to its default", () => {
    const panel = devPanel();
    const speed = panel.slider("Speed", { min: 0, max: 20, value: 5 });
    speed.value = 9;
    panel.open();
    row(panel, "Saved values").click();
    input(panel, "Every value").click();
    expect(speed.value).toBe(5);
  });

  it("saves the client's room's state through irt dev and restores a saved one", async () => {
    vi.useRealTimers();
    const calls: string[] = [];
    let saves: { id: string; at: number; tick: number }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url}`);
      if (init.method === "POST" && url.endsWith("/saves")) saves.push({ id: "000001", at: 0, tick: 42 });
      return new Response(JSON.stringify(url.endsWith("/restore") ? { restored: "000001" } : { saves }), { status: 200 });
    });
    const panel = devPanel();
    panel.client = { url: "ws://127.0.0.1:7350/my-game/main", readyState: "open", rtt: 12, addEventListener() {}, removeEventListener() {} } as unknown as RoomClient;
    panel.open();
    row(panel, "Room").click();
    await settle();
    expect(row(panel, "None yet")).toBeDefined();
    input(panel, "Save room state").click();
    await vi.waitFor(() => expect(row(panel, "#1 at tick 42 ·")).toBeDefined());
    input(panel, "#1 at tick 42").click();
    await settle();
    expect(calls).toEqual([
      "GET http://127.0.0.1:7350/v1/dev/rooms/my-game/main/saves",
      "POST http://127.0.0.1:7350/v1/dev/rooms/my-game/main/saves",
      "GET http://127.0.0.1:7350/v1/dev/rooms/my-game/main/saves",
      "POST http://127.0.0.1:7350/v1/dev/rooms/my-game/main/saves/000001/restore",
    ]);
    saves = [];
  });

  it("says why saving room state failed", async () => {
    vi.useRealTimers();
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ detail: "room my-game/main doesn't exist" }), { status: 404 }));
    const panel = devPanel();
    panel.open();
    row(panel, "Room").click();
    await vi.waitFor(() => expect(part(panel, "error").textContent).toMatch(/set its client/));
    panel.client = { url: "http://localhost:7350/my-game/main", readyState: "open", rtt: 0, addEventListener() {}, removeEventListener() {} } as unknown as RoomClient;
    input(panel, "Save room state").click();
    await vi.waitFor(() => expect(part(panel, "error").textContent).toMatch(/doesn't exist/));
  });

  it("marks a changed control, and resets it with its reset button or Delete", () => {
    const panel = devPanel();
    const speed = panel.slider("Speed", { min: 0, max: 20, value: 6 });
    const fog = panel.checkbox("Fog");
    panel.open();
    expect(row(panel, "Speed").hasAttribute("data-changed")).toBe(false);
    change(input(panel, "Speed"), "9");
    expect(row(panel, "Speed").hasAttribute("data-changed")).toBe(true);
    row(panel, "Speed").querySelector<HTMLButtonElement>('[part~="reset"]')!.click();
    expect(speed.value).toBe(6);
    expect(row(panel, "Speed").hasAttribute("data-changed")).toBe(false);
    input(panel, "Fog").click();
    input(panel, "Fog").focus();
    press(input(panel, "Fog"), "Delete");
    expect(fog.value).toBe(false);
  });

  it("shows a monitor's value, read again as it renders, and what it threw", async () => {
    const panel = devPanel();
    let x = 1.23456;
    panel.monitor("Player x", () => x);
    panel.monitor("Health", () => ({ hp: 3 }));
    panel.monitor("Broken", () => {
      throw new Error("no player yet");
    });
    panel.open();
    expect(row(panel, "Player x").querySelector("output")!.textContent).toBe("1.235");
    x = 7;
    await vi.advanceTimersByTimeAsync(600);
    expect(row(panel, "Player x").querySelector("output")!.textContent).toBe("7");
    expect(row(panel, "Health").querySelector("output")!.textContent).toBe('{"hp":3}');
    expect(row(panel, "Broken").querySelector("output")!.textContent).toBe("Error: no player yet");
  });

  it("copies this session's values as code, nested by menu", async () => {
    const panel = devPanel();
    panel.slider("Speed", { min: 0, max: 20 }).value = 7.5;
    panel.menu("Camera").slider("Zoom", { min: 1, max: 4 }).value = 2;
    panel.menu("Camera").text("Mode name").value = "free";
    expect(panel.valuesAsCode()).toBe('{\n  Speed: 7.5,\n  Camera: {\n    Zoom: 2,\n    "Mode name": "free"\n  }\n}');
    const written: string[] = [];
    vi.stubGlobal("navigator", { clipboard: { writeText: async (t: string) => void written.push(t) } });
    panel.open();
    row(panel, "Saved values").click();
    row(panel, "This session").querySelector("button")!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(written).toEqual([panel.valuesAsCode()]);
    expect(visibleMenu(panel).querySelector('[part~="note"]')!.textContent).toBe("Copied 3 values as code");
  });

  it("saves this session's values as a named preset, applies it later and deletes it", async () => {
    let panel = devPanel();
    panel.slider("Speed", { min: 0, max: 20 }).value = 12;
    panel.open();
    row(panel, "Saved values").click();
    change(input(panel, "Preset name"), "fast");
    input(panel, "This session's values").click();
    expect(row(panel, "fast · 1 values")).toBeDefined();
    panel.close();

    panel = await reload();
    const speed = panel.slider("Speed", { min: 0, max: 20 });
    panel.open();
    row(panel, "Saved values").click();
    input(panel, "fast").click();
    expect(speed.value).toBe(12);
    row(panel, "fast").querySelectorAll("button")[1]!.click();
    expect(() => row(panel, "fast")).toThrow();
    panel.close();
    panel = await reload();
    panel.open();
    row(panel, "Saved values").click();
    input(panel, "This session's values").click();
    expect(visibleMenu(panel).querySelector('[part~="note"]')!.textContent).toBe("Nothing edited yet, so there's nothing to save");
    expect(() => row(panel, "Preset 1")).toThrow();
  });

  it("imports a values file, as Download saves it or as copied code's JSON", async () => {
    const panel = devPanel();
    const speed = panel.slider("Speed", { min: 0, max: 20 });
    const zoom = panel.menu("Camera").slider("Zoom", { min: 1, max: 4 });
    panel.open();
    row(panel, "Saved values").click();
    const file = panel.shadowRoot!.querySelector<HTMLInputElement>("input[type=file]")!;
    const load = async (name: string, body: unknown) => {
      Object.defineProperty(file, "files", { value: [new File([JSON.stringify(body)], name)], configurable: true });
      file.dispatchEvent(new Event("change"));
      await vi.waitFor(() => expect(visibleMenu(panel).querySelector('[part~="note"]')!.textContent).toContain(name));
    };
    await load("a.json", { started: "2026-11-27T10:00:00Z", values: { Speed: 4 } });
    expect(speed.value).toBe(4);
    await load("b.json", { Speed: 5, Camera: { Zoom: 3 } });
    expect([speed.value, zoom.value]).toEqual([5, 3]);
    await load("c.json", "not values");
    expect(visibleMenu(panel).querySelector('[part~="note"]')!.textContent).toBe("Couldn't import c.json: it holds no object of values");
  });

  it("filters the menu's rows as you search, keeping submenus whose rows match", () => {
    const panel = devPanel();
    panel.slider("Speed", { min: 0, max: 20 });
    panel.checkbox("Fog");
    panel.menu("Camera").slider("Zoom", { min: 1, max: 4 });
    panel.open();
    press(focused(panel)!, "/");
    const search = part<HTMLInputElement>(panel, "search").querySelector("input")!;
    expect(focused(panel)).toBe(search);
    change(search, "zoom");
    const shown = Array.from(visibleMenu(panel).querySelectorAll<HTMLElement>('[part~="row"]:not([data-filtered])'), (r) => r.textContent!.trim());
    expect(shown).toEqual(["Camera"]);
    press(search, "ArrowDown");
    expect(focused(panel)!.textContent).toBe("Camera");
    press(search, "Escape");
    expect(search.value).toBe("");
    expect(visibleMenu(panel).querySelectorAll("[data-filtered]")).toHaveLength(0);
  });

  it("presses a button by its key while the panel is closed, but not while typing in a field", async () => {
    const panel = devPanel();
    const given: string[] = [];
    panel.menu("Items").button("Sword", { text: "Add", key: "1", onClick: () => void given.push("sword") });
    const field = document.createElement("input");
    document.body.append(field);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }));
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true, composed: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", ctrlKey: true, bubbles: true }));
    expect(given).toEqual(["sword"]);
    panel.open();
    row(panel, "Items").click();
    expect(row(panel, "Sword").querySelector("kbd")!.textContent).toBe("1");
  });

  it("opens again at the same menu after a reload, without taking focus", async () => {
    let panel = devPanel();
    panel.menu("Camera").slider("Zoom", { min: 1, max: 4 });
    panel.open();
    row(panel, "Camera").click();
    document.body.replaceChildren();
    const game = document.createElement("button");
    document.body.append(game);
    game.focus();
    panel = devPanel();
    expect(panel.isOpen).toBe(true);
    panel.menu("Camera").slider("Zoom", { min: 1, max: 4 });
    expect(part(panel, "title").textContent).toBe("Camera");
    expect(document.activeElement).toBe(game);
    part(panel, "back").click();
    row(panel, "Saved values").click();
    document.body.replaceChildren();
    panel = devPanel();
    expect(part(panel, "title").textContent).toBe("Saved values");
    panel.close();
    document.body.replaceChildren();
    expect(devPanel().isOpen).toBe(false);
  });

  it("lists, sets and presses the game's controls for code and agents", async () => {
    const panel = devPanel();
    const given: string[] = [];
    panel.slider("Speed", { min: 0, max: 20, step: 0.5, value: 6 });
    panel.menu("Camera").radio("Mode", { options: ["follow", "free"] });
    panel.menu("Items").button("Sword", { text: "Add", onClick: () => void given.push("sword") });
    panel.monitor("Coins", () => 3);
    expect(panel.controls()).toEqual([
      { key: "Speed", kind: "slider", min: 0, max: 20, step: 0.5, value: 6, default: 6 },
      { key: "Camera/Mode", kind: "radio", options: ["follow", "free"], value: "follow", default: "follow" },
      { key: "Items/Sword", kind: "button", text: "Add" },
      { key: "Coins", kind: "monitor", text: "3" },
    ]);
    panel.set("Camera/Mode", "free");
    expect(panel.controls()[1]!.value).toBe("free");
    expect(() => panel.set("Network/Offline", true)).toThrow(/no control Network\/Offline/);
    expect(() => panel.set("Speed", 99)).toThrow(RangeError);
    await panel.press("Items/Sword");
    expect(given).toEqual(["sword"]);
    await expect(panel.press("Items/Shield")).rejects.toThrow(/no button/);
  });

  it("sleeps, hibernates, wakes and crashes the room, inspects it and manages its bots through irt dev", async () => {
    vi.useRealTimers();
    const calls: string[] = [];
    let bots: { player: string; behaviour: string; name: string }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const path = url.replace("http://127.0.0.1:7350", "");
      calls.push(`${init.method} ${path}`);
      if (path.endsWith("/bots?behaviour=guard")) bots = [{ player: "bot:1", behaviour: "guard", name: "Bot 1" }];
      if (path.endsWith("/remove")) bots = [];
      const body = path.endsWith("/bots") || path.includes("/bots?") || path.endsWith("/remove") ? { behaviours: ["guard"], bots } : path.endsWith("/main") ? { status: "active", tick: 9, state: { round: 2 }, private: { ada: { cards: 7 } }, entities: [{ id: 3, kind: "piece", owner: "ada", values: { x: 1 } }], connections: [], profile: null } : { saves: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    const panel = devPanel();
    panel.client = { url: "ws://127.0.0.1:7350/my-game/main", player: "ada", readyState: "open", rtt: 1, addEventListener() {}, removeEventListener() {} } as unknown as RoomClient;
    panel.open();
    row(panel, "Room").click();
    for (const label of ["Sleep", "Hibernate", "Wake", "Crash"]) input(panel, label).click();
    row(panel, "Inspect").click();
    await vi.waitFor(() => expect(JSON.parse(part(panel, "json").textContent!)).toEqual({ status: "active", tick: 9, state: { round: 2 }, private: { cards: 7 }, entities: [{ id: 3, kind: "piece", owner: "ada", x: 1 }], connections: [] }));
    part(panel, "back").click();
    row(panel, "Bots").click();
    await vi.waitFor(() => expect(row(panel, "Add a guard bot")).toBeDefined());
    input(panel, "Add a guard bot").click();
    await vi.waitFor(() => expect(row(panel, "Bot 1 · guard")).toBeDefined());
    input(panel, "Bot 1").click();
    await vi.waitFor(() => expect(() => row(panel, "Bot 1")).toThrow());
    expect(calls).toEqual(
      expect.arrayContaining([
        "POST /v1/dev/rooms/my-game/main/sleep",
        "POST /v1/dev/rooms/my-game/main/hibernate",
        "POST /v1/dev/rooms/my-game/main/wake",
        "POST /v1/dev/host/restart",
        "GET /v1/dev/rooms/my-game/main",
        "POST /v1/dev/rooms/my-game/main/bots?behaviour=guard",
        "POST /v1/dev/rooms/my-game/main/bots/bot%3A1/remove",
      ]),
    );
  });

  it("sends a declared call with JSON args and shows the reply or the error", async () => {
    vi.useRealTimers();
    const sent: unknown[] = [];
    const panel = devPanel();
    panel.client = {
      url: "ws://127.0.0.1:7350/my-game/main",
      readyState: "open",
      rtt: 1,
      schema: { calls: { parse: { give: () => {}, roll: () => {} } } },
      calls: {
        give: async (args: unknown) => (sent.push(args), { coins: 3 }),
        roll: async () => {
          throw new Error("not your turn");
        },
      },
      addEventListener() {},
      removeEventListener() {},
    } as unknown as RoomClient;
    panel.open();
    row(panel, "Calls").click();
    expect(Array.from(panel.shadowRoot!.querySelectorAll("datalist option"), (o) => o.getAttribute("value"))).toEqual(["give", "roll"]);
    change(input(panel, "Call"), "give");
    change(input<HTMLTextAreaElement>(panel, "Args"), '{"coins": 3}');
    input(panel, "Send").click();
    await vi.waitFor(() => expect(JSON.parse(visibleMenu(panel).querySelector('[part~="json"]')!.textContent!)).toEqual({ coins: 3 }));
    expect(sent).toEqual([{ coins: 3 }]);
    change(input<HTMLTextAreaElement>(panel, "Args"), "{oops");
    input(panel, "Send").click();
    await vi.waitFor(() => expect(visibleMenu(panel).querySelector('[part~="error"]')!.textContent).toMatch(/aren't JSON/));
    change(input(panel, "Call"), "roll");
    change(input<HTMLTextAreaElement>(panel, "Args"), "");
    input(panel, "Send").click();
    await vi.waitFor(() => expect(visibleMenu(panel).querySelector('[part~="error"]')!.textContent).toBe("not your turn"));
  });

  it("shows stats and the client's prediction drift", async () => {
    const panel = devPanel();
    panel.client = { url: "ws://127.0.0.1:7350/my-game/main", readyState: "open", rtt: 42, jitter: 3, predictions: new Set(), stats: { bytesIn: 0, bytesOut: 0, messagesIn: 0, messagesOut: 0 }, addEventListener() {}, removeEventListener() {} } as unknown as RoomClient;
    panel.open();
    row(panel, "Stats").click();
    expect(row(panel, "Round trip").querySelector("output")!.textContent).toBe("42 ms");
    expect(row(panel, "Jitter").querySelector("output")!.textContent).toBe("3 ms");
    expect(visibleMenu(panel).querySelector("irt-drift")!.client).toBe(panel.client);
  });

  it("records what this tab sends from a saved state, keeps it in irt dev, and steps aside while it plays as this player", async () => {
    vi.useRealTimers();
    const sockets: { sent: number[]; closed: boolean }[] = [];
    class FakeSocket {
      binaryType = "";
      onopen = () => {};
      onmessage = () => {};
      onclose = (_e: { code: number; reason: string }) => {};
      onerror = () => {};
      readonly log = { sent: [] as number[], closed: false };
      constructor() {
        sockets.push(this.log);
        setTimeout(() => this.onopen(), 0);
      }
      send(data: Uint8Array) {
        this.log.sent.push(data[0]!);
      }
      close() {
        this.log.closed = true;
      }
    }
    vi.stubGlobal("WebSocket", FakeSocket);
    let kept: { player: string; startTick: number; save: string; duration: number; frames: { t: number; data: string }[] } | undefined;
    let playing = 0;
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const path = url.replace("http://127.0.0.1:7350/v1/dev/rooms/my-game/main", "");
      calls.push(`${init.method} ${path}`);
      const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
      if (path === "/saves") return answer({ id: "000004", at: 0, tick: 40, bytes: 9 }, 201);
      if (path === "/recordings" && init.method === "POST") {
        kept = JSON.parse(init.body as string);
        return answer({ id: "000001" }, 201);
      }
      if (path === "/recordings") return answer({ recordings: kept ? [{ id: "000001", at: 0, duration: kept.duration, frames: kept.frames.length, player: kept.player, save: kept.save }] : [] });
      if (path.startsWith("/recordings/000001/play")) {
        playing = 2;
        return answer({ playing: "000001" });
      }
      if (path === "/playback") return answer(playing-- > 0 ? { recording: "000001", elapsed: 100, duration: 300 } : { ended: null });
      return answer({});
    });
    const panel = devPanel();
    panel.client = { url: "ws://127.0.0.1:7350/my-game/main", player: "guest:me", readyState: "open", rtt: 1, addEventListener() {}, removeEventListener() {} } as unknown as RoomClient;
    await expect(panel.room("record")).rejects.toThrow(/pass dev.dial to connect/);
    const t = await panel.dial("ws://127.0.0.1:7350/my-game/main");
    expect(await panel.room("record")).toEqual({ recording: true, save: "000004" });
    await new Promise((r) => setTimeout(r, 20));
    t.send(new Uint8Array([2, 1, 2, 3]), false);
    t.send(new Uint8Array([5, 0]), true);
    t.send(new Uint8Array([4, 9]), true);
    panel.open();
    row(panel, "Recorder").click();
    await vi.waitFor(() => expect(part(panel, "effects").querySelector('[data-effect="recording"]')).not.toBeNull());
    expect(visibleMenu(panel).querySelector('[part~="recorder-status"]')!.textContent).toMatch(/Recording: .* s, 2 messages/);
    input(panel, "Stop recording").click();
    await vi.waitFor(() => expect(kept).toBeDefined());
    expect(kept).toMatchObject({ player: "guest:me", startTick: 40, save: "000004", duration: expect.any(Number) });
    expect(kept!.frames.map((f) => atob(f.data).charCodeAt(0))).toEqual([2, 4]);
    expect(kept!.frames[0]!.t).toBeGreaterThanOrEqual(15);
    await vi.waitFor(() => expect(row(panel, "#1 ·")).toBeDefined());

    row(panel, "#1 ·").querySelectorAll("button")[1]!.click();
    await vi.waitFor(() => expect(calls).toContain("POST /recordings/000001/play?from=start"));
    expect(sockets[0]!.closed).toBe(true);
    await expect(panel.dial("ws://127.0.0.1:7350/my-game/main")).rejects.toThrow(/stepped aside/);
    await vi.waitFor(() => expect(part(panel, "effects").querySelector('[data-effect="playing"]')).not.toBeNull());
    await vi.waitFor(() => expect(part(panel, "effects").querySelector('[data-effect="playing"]')).toBeNull(), { timeout: 3000 });
    await expect(panel.dial("ws://127.0.0.1:7350/my-game/main")).resolves.toBeDefined();
  });
});
