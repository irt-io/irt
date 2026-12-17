// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Voice, VoiceDevice } from "../voice.js";
import { CountingTarget, FakeClient, part, settle, stubDialog } from "./fakes.js";
import { open, type VoiceChat, type VoiceReportDetail } from "./index.js";

/** A Voice with the state the elements read, which the test moves by hand. */
class FakeVoice extends CountingTarget {
  constructor(readonly project = "p1") {
    super();
  }
  micOn = false;
  pushToTalk = false;
  level = 0;
  input: string | undefined;
  output: string | undefined;
  canSetOutput = false;
  canPlayAudio = true;
  participants = new Set<string>();
  speaking = new Set<string>();
  mutedPlayers = new Set<string>();
  blocked = new Set<string>();
  volumes = new Map<string, number>();
  talking: boolean[] = [];
  inputs: VoiceDevice[] = [{ id: "mic-1", label: "Headset" }, { id: "mic-2", label: "" }];
  outputs: VoiceDevice[] = [{ id: "out-1", label: "Speakers" }];
  enableError: Error | undefined;
  enables = 0;
  kept: [string, number][] = [];
  emit(event: "participants" | "speaking" | "mutedPlayers" | "canPlayAudio") {
    this.dispatchEvent(new CustomEvent(event, { detail: this[event] }));
  }
  /** Fails the microphone as Voice does: off again, reported to micError. */
  failMic(error: Error) {
    this.micOn = false;
    this.dispatchEvent(new CustomEvent("micError", { detail: error }));
  }
  async enableMic() {
    this.enables++;
    this.micOn = true;
    if (this.enableError) {
      this.failMic(this.enableError);
      throw this.enableError;
    }
  }
  async setMuted(muted: boolean) {
    this.micOn = !muted;
  }
  async devices() {
    return { inputs: this.inputs, outputs: this.canSetOutput ? this.outputs : [] };
  }
  async setInput(id: string) {
    this.input = id;
  }
  async setOutput(id: string) {
    this.output = id;
  }
  async setPushToTalk(on: boolean) {
    this.pushToTalk = on;
  }
  async talk(down: boolean) {
    this.talking.push(down);
  }
  volume(player: string) {
    return this.volumes.get(player) ?? 1;
  }
  setVolume(player: string, v: number, keep = true) {
    this.volumes.set(player, v);
    if (keep) this.kept.push([player, v]);
  }
  setBlocked(player: string, blocked: boolean) {
    if (blocked) this.blocked.add(player);
    else this.blocked.delete(player);
  }
}

function client(): FakeClient {
  const c = new FakeClient();
  c.entries = [
    { player: "alice", name: "Alice", status: null, connected: true },
    { player: "bob", name: "Bob", status: null, connected: true },
    { player: "carol", name: "", status: { name: "Caz" }, connected: true },
    { player: "dave", name: "", status: null, connected: true },
    { player: "erin", name: "Erin", status: null, connected: false },
  ];
  return c;
}

const key = (type: "keydown" | "keyup", code: string, target: EventTarget = window) => target.dispatchEvent(new KeyboardEvent(type, { code, bubbles: true, composed: true }));

beforeAll(stubDialog);
afterEach(() => document.body.replaceChildren());

describe("irt-voice-settings", () => {
  let frames: FrameRequestCallback[];

  beforeEach(() => {
    frames = [];
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => frames.push(fn));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    vi.stubGlobal("navigator", { mediaDevices: new EventTarget() });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  async function settings(voice = new FakeVoice()) {
    const el = document.createElement("irt-voice-settings");
    el.voice = voice as unknown as Voice;
    document.body.append(el);
    await settle();
    return { el, voice };
  }

  it("turns the microphone on and off and shows which", async () => {
    const { el, voice } = await settings();
    const mic = part(el, "mic");
    expect([mic.textContent, mic.getAttribute("aria-pressed")]).toEqual(["Microphone off", "false"]);
    mic.click();
    await settle();
    expect(voice.micOn).toBe(true);
    expect([mic.textContent, mic.getAttribute("aria-pressed")]).toEqual(["Microphone on", "true"]);
    mic.click();
    await settle();
    expect(voice.micOn).toBe(false);
  });

  it("says the browser blocked the microphone when permission is refused", async () => {
    const voice = new FakeVoice();
    voice.enableError = Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
    const { el } = await settings(voice);
    const mic = part(el, "mic");
    mic.click();
    await settle();
    expect(part(el, "error").textContent).toBe(el.labels.micBlocked);
    expect([mic.textContent, mic.getAttribute("aria-pressed")]).toEqual(["Microphone off", "false"]);
    voice.enableError = undefined;
    mic.click();
    await settle();
    expect(voice.enables).toBe(2);
    expect([mic.textContent, mic.getAttribute("aria-pressed")]).toEqual(["Microphone on", "true"]);
    expect(part(el, "error").textContent).toBe("");
  });

  it("shows a microphone that failed to start on joining voice as off, with why", async () => {
    const { el, voice } = await settings();
    voice.micOn = true;
    voice.failMic(new Error("Could not start audio source"));
    await settle();
    expect(part(el, "error").textContent).toBe(el.labels.micFailed);
    expect(part(el, "mic").getAttribute("aria-pressed")).toBe("false");
    el.remove();
    expect(voice.listenerCount()).toBe(0);
  });

  it("lists devices, numbers unnamed ones, and hides the speaker where it can't be chosen", async () => {
    const { el, voice } = await settings();
    const input = part<HTMLSelectElement>(el, "input");
    expect(Array.from(input.options).map((o) => o.textContent)).toEqual(["Headset", "Microphone 2"]);
    expect(part(el, "output-field").hidden).toBe(true);
    input.value = "mic-2";
    input.dispatchEvent(new Event("change"));
    await settle();
    expect(voice.input).toBe("mic-2");

    const withOutput = new FakeVoice();
    withOutput.canSetOutput = true;
    const second = await settings(withOutput);
    expect(part(second.el, "output-field").hidden).toBe(false);
    expect(Array.from(part<HTMLSelectElement>(second.el, "output").options).map((o) => o.value)).toEqual(["out-1"]);
  });

  it("shows the input level on animation frames", async () => {
    const { el, voice } = await settings();
    voice.micOn = true;
    voice.level = 0.42;
    frames.shift()!(0);
    expect(part(el, "level-bar").style.width).toBe("42%");
    expect(part(el, "level").getAttribute("aria-valuenow")).toBe("42");
  });

  it("reads the input level only while shown", async () => {
    const el = document.createElement("irt-voice-settings");
    el.setAttribute("dialog", "");
    el.voice = new FakeVoice() as unknown as Voice;
    document.body.append(el);
    expect(frames).toHaveLength(0);
    el.show();
    expect(frames).toHaveLength(1);
    frames.shift()!(0);
    expect(frames).toHaveLength(1);
    el.close();
    frames.shift()!(0);
    expect(frames).toHaveLength(0);
    el.show();
    el.hidden = true;
    frames.shift()!(0);
    expect(frames).toHaveLength(0);
    el.hidden = false;
    expect(frames).toHaveLength(1);
  });

  it("talks while the push-to-talk key is held, but not while typing in a field", async () => {
    const { el, voice } = await settings();
    key("keydown", "KeyV");
    expect(voice.talking).toEqual([]);
    const ptt = el.shadowRoot!.querySelector<HTMLInputElement>('input[value="ptt"]')!;
    ptt.checked = true;
    ptt.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(voice.pushToTalk).toBe(true);
    expect(part(el, "key-field").hidden).toBe(false);
    key("keydown", "KeyV");
    key("keydown", "KeyV");
    key("keyup", "KeyV");
    expect(voice.talking).toEqual([true, false]);

    const field = document.createElement("input");
    document.body.append(field);
    field.focus();
    key("keydown", "KeyV", field);
    expect(voice.talking).toEqual([true, false]);
    field.blur();

    el.remove();
    key("keydown", "KeyV");
    expect(voice.talking).toEqual([true, false]);
  });

  it("takes the next key pressed as the push-to-talk key", async () => {
    const voice = new FakeVoice();
    voice.pushToTalk = true;
    const { el } = await settings(voice);
    const button = part(el, "key");
    expect(button.textContent).toBe("V");
    button.click();
    await settle();
    expect(button.textContent).toBe("Press a key…");
    key("keydown", "KeyB");
    await settle();
    expect([el.key, button.textContent]).toEqual(["KeyB", "B"]);
    expect(voice.talking).toEqual([]);
    key("keydown", "KeyB");
    expect(voice.talking).toEqual([true]);
  });

  it("keeps the key the player picks per project, over the key the page set", async () => {
    const pick = async (voice: FakeVoice, code: string) => {
      voice.pushToTalk = true;
      const { el } = await settings(voice);
      part(el, "key").click();
      await settle();
      key("keydown", code);
      el.remove();
    };
    await pick(new FakeVoice("p1"), "KeyB");
    const { el } = await settings(new FakeVoice("p1"));
    el.key = "KeyT";
    expect(el.key).toBe("KeyB");
    el.voice = new FakeVoice("p2") as unknown as Voice;
    expect(el.key).toBe("KeyT");
    el.voice = new FakeVoice("p1") as unknown as Voice;
    await settle();
    expect([el.key, part(el, "key").textContent]).toEqual(["KeyB", "B"]);
  });

  it("keeps a picked key for the page alone when storage is blocked", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("SecurityError");
      },
    });
    const voice = new FakeVoice();
    voice.pushToTalk = true;
    const { el } = await settings(voice);
    part(el, "key").click();
    await settle();
    key("keydown", "KeyB");
    expect(el.key).toBe("KeyB");
    key("keydown", "KeyB");
    expect(voice.talking).toEqual([true]);
  });

  it("cancels taking a key on Escape, keeping the dialog open, and lets Escape close it otherwise", async () => {
    const voice = new FakeVoice();
    voice.pushToTalk = true;
    const el = open("irt-voice-settings", { voice: voice as unknown as Voice });
    await settle();
    const button = part(el, "key");
    button.click();
    await settle();
    const escape = () => {
      const e = new KeyboardEvent("keydown", { code: "Escape", bubbles: true, cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(escape()).toBe(true);
    expect([el.key, button.textContent]).toEqual(["KeyV", "V"]);
    expect(escape()).toBe(false);

    button.click();
    await settle();
    el.close();
    expect(button.textContent).toBe("V");
    key("keydown", "KeyB");
    expect(el.key).toBe("KeyV");
  });

  it("replaces labels by key", async () => {
    const { el } = await settings();
    el.labels = { micOff: "Micro coupé", input: "Micro" };
    await settle();
    expect(part(el, "mic").textContent).toBe("Micro coupé");
    expect(el.shadowRoot!.querySelector('[data-label="input"]')!.textContent).toBe("Micro");
  });

  it("opens as a dialog and is removed when closed", async () => {
    const voice = new FakeVoice();
    const el = open("irt-voice-settings", { voice: voice as unknown as Voice });
    expect(el.shadowRoot!.querySelector("dialog")!.open).toBe(true);
    part(el, "close").click();
    expect(el.isConnected).toBe(false);
  });
});

describe("irt-voice-chat", () => {
  async function chat() {
    const c = client();
    const voice = new FakeVoice();
    voice.participants = new Set(["bob", "carol", "dave", "erin"]);
    const el = document.createElement("irt-voice-chat");
    el.client = c.asClient();
    el.voice = voice as unknown as Voice;
    document.body.append(el);
    await settle();
    return { el, client: c, voice };
  }

  const row = (el: VoiceChat, player: string) => el.shadowRoot!.querySelector<HTMLElement>(`[data-player="${player}"]`)!;
  const inRow = <T extends Element = HTMLElement>(el: VoiceChat, player: string, name: string) => row(el, player).querySelector(`[part~="${name}"]`) as T;

  const names = (el: VoiceChat) => Array.from(el.shadowRoot!.querySelectorAll('[part~="name"]'), (n) => n.textContent);

  it("lists the other connected players by their presence name", async () => {
    const { el } = await chat();
    expect(names(el)).toEqual(["Bob", "Caz", "Player dave"]);
    expect(part(el, "empty").hidden).toBe(true);
  });

  it("lists only the players on the voice server, following them as they join and leave it", async () => {
    const { el, voice } = await chat();
    voice.participants = new Set(["carol"]);
    voice.emit("participants");
    await settle();
    expect(names(el)).toEqual(["Caz"]);
    voice.participants = new Set(["carol", "bob"]);
    voice.emit("participants");
    await settle();
    expect(names(el)).toEqual(["Bob", "Caz"]);
    voice.participants = new Set();
    voice.emit("participants");
    await settle();
    expect(names(el)).toEqual([]);
    expect(part(el, "empty").hidden).toBe(false);
  });

  it("asks the player to tap while the browser blocks voice", async () => {
    const { el, voice } = await chat();
    const play = part(el, "play");
    expect(play.hidden).toBe(true);
    voice.canPlayAudio = false;
    voice.emit("canPlayAudio");
    await settle();
    expect([play.hidden, play.textContent]).toEqual([false, "Tap to hear voice chat"]);
    voice.canPlayAudio = true;
    voice.emit("canPlayAudio");
    await settle();
    expect(play.hidden).toBe(true);
  });

  it("lists no one without a voice", async () => {
    const el = document.createElement("irt-voice-chat");
    el.client = client().asClient();
    document.body.append(el);
    await settle();
    expect(names(el)).toEqual([]);
    expect(part(el, "empty").textContent).toBe("No one else is in voice");
  });

  it("follows presence and the voice's speaking and muted players", async () => {
    const { el, client, voice } = await chat();
    voice.speaking.add("bob");
    voice.mutedPlayers.add("carol");
    voice.emit("speaking");
    await settle();
    expect(row(el, "bob").hasAttribute("data-speaking")).toBe(true);
    expect(inRow(el, "bob", "speaking").getAttribute("aria-label")).toBe("speaking");
    expect(row(el, "carol").hasAttribute("data-muted")).toBe(true);
    client.entries = client.entries.filter((e) => e.player === "alice");
    client.emit("leave");
    await settle();
    expect(el.shadowRoot!.querySelectorAll('[part~="player"]')).toHaveLength(0);
    expect(part(el, "empty").hidden).toBe(false);
  });

  it("mutes a player for this player only, and unmutes them", async () => {
    const { el, voice } = await chat();
    const block = inRow<HTMLButtonElement>(el, "bob", "block");
    expect([block.textContent, block.getAttribute("aria-pressed")]).toEqual(["Mute", "false"]);
    block.click();
    await settle();
    expect(voice.blocked.has("bob")).toBe(true);
    expect([block.textContent, block.getAttribute("aria-pressed")]).toEqual(["Unmute", "true"]);
    expect(inRow<HTMLInputElement>(el, "bob", "volume").disabled).toBe(true);
    block.click();
    await settle();
    expect(voice.blocked.has("bob")).toBe(false);
  });

  it("sets a player's volume from the slider", async () => {
    const { el, voice } = await chat();
    voice.volumes.set("carol", 0.25);
    voice.emit("speaking");
    await settle();
    const slider = inRow<HTMLInputElement>(el, "carol", "volume");
    expect(slider.value).toBe("25");
    expect(slider.getAttribute("aria-label")).toBe("Volume: Caz");
    slider.value = "40";
    slider.dispatchEvent(new Event("input"));
    expect(voice.volume("carol")).toBe(0.4);
    expect(voice.kept).toEqual([]);
    slider.dispatchEvent(new Event("change"));
    expect(voice.kept).toEqual([["carol", 0.4]]);
  });

  it("keeps rows in place while players speak, so a focused slider keeps focus", async () => {
    const { el, client, voice } = await chat();
    const slider = inRow<HTMLInputElement>(el, "carol", "volume");
    const rows = Array.from(el.shadowRoot!.querySelectorAll('[part~="player"]'));
    slider.focus();
    voice.speaking.add("bob");
    voice.emit("speaking");
    await settle();
    expect(el.shadowRoot!.activeElement).toBe(slider);
    expect(Array.from(el.shadowRoot!.querySelectorAll('[part~="player"]'))).toEqual(rows);
    client.entries = [client.entries[0]!, client.entries[3]!, client.entries[1]!];
    client.emit("change");
    await settle();
    expect(Array.from(el.shadowRoot!.querySelectorAll('[part~="name"]'), (n) => n.textContent)).toEqual(["Player dave", "Bob"]);
  });

  it("follows its client and voice only while in the page", async () => {
    const { el, client, voice } = await chat();
    el.remove();
    expect([client.listenerCount(), voice.listenerCount()]).toEqual([0, 0]);
    voice.speaking.add("bob");
    voice.emit("speaking");
    document.body.append(el);
    expect([client.listenerCount(), voice.listenerCount()]).toEqual([3, 4]);
    await settle();
    expect(row(el, "bob").hasAttribute("data-speaking")).toBe(true);
  });

  it("shows the report button only while the page listens for report", async () => {
    const { el } = await chat();
    expect(inRow(el, "bob", "report").hidden).toBe(true);
    const reports: unknown[] = [];
    const listener = (e: CustomEvent<VoiceReportDetail>) => reports.push(e.detail);
    el.addEventListener("report", listener);
    await settle();
    const report = inRow(el, "carol", "report");
    expect(report.hidden).toBe(false);
    report.click();
    expect(reports).toEqual([{ player: "carol", name: "Caz" }]);
    el.removeEventListener("report", listener);
    await settle();
    expect(report.hidden).toBe(true);
  });

  it("replaces labels by key", async () => {
    const { el } = await chat();
    el.labels = { block: "Couper", title: "Chat vocal" };
    await settle();
    expect(inRow(el, "bob", "block").textContent).toBe("Couper");
    expect(part(el, "title").textContent).toBe("Chat vocal");
  });

  it("opens as a dialog and is removed when closed", () => {
    const el = open("irt-voice-chat", { voice: new FakeVoice() as unknown as Voice });
    expect(el.shadowRoot!.querySelector("dialog")!.open).toBe(true);
    el.close();
    expect(el.isConnected).toBe(false);
  });
});
