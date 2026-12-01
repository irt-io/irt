import type { Voice, VoiceDevice } from "../voice.js";
import { type BaseLabels, frame, IrtElement, listen } from "./base.js";

/** The voice settings' text, for translating it. */
export interface VoiceSettingsLabels extends BaseLabels {
  title: string;
  micOn: string;
  micOff: string;
  micBlocked: string;
  micFailed: string;
  input: string;
  output: string;
  defaultDevice: string;
  level: string;
  mode: string;
  openMic: string;
  pushToTalk: string;
  key: string;
  pressKey: string;
}

export const defaultVoiceSettingsLabels: VoiceSettingsLabels = {
  close: "Close",
  title: "Voice settings",
  micOn: "Microphone on",
  micOff: "Microphone off",
  micBlocked: "The browser blocked the microphone. Allow it in the address bar and try again.",
  micFailed: "The microphone couldn't start",
  input: "Microphone",
  output: "Speaker",
  defaultDevice: "Default",
  level: "Input level",
  mode: "Talk with",
  openMic: "Open mic",
  pushToTalk: "Push to talk",
  key: "Push-to-talk key",
  pressKey: "Press a key…",
};

declare global {
  interface HTMLElementTagNameMap {
    "irt-voice-settings": VoiceSettings;
  }
}

const style = `
[part~="mic"][aria-pressed="false"] { color: var(--_fg); background: transparent; border: 1px solid var(--_muted); }
fieldset { display: flex; flex-wrap: wrap; gap: var(--_gap); margin: 0; padding: 0; border: 0; }
legend { padding: 0; margin-bottom: 4px; color: var(--_muted); font-size: 0.875em; }
fieldset label { flex: 0 0 auto; flex-direction: row; align-items: center; color: var(--_fg); font-size: 1em; }
[part~="level"] { width: 100%; height: 8px; border-radius: 4px; background: color-mix(in srgb, var(--_muted) 30%, transparent); overflow: hidden; }
[part~="level-bar"] { height: 100%; width: 0; background: var(--_good); }
[part~="key"] { color: var(--_fg); background: transparent; border: 1px solid var(--_muted); }
`;

const html = frame(`
<h2 part="title" data-label="title" style="margin:0;font-size:1.125em"></h2>
<button part="mic" type="button" aria-pressed="false"></button>
<p part="error" role="alert"></p>
<div part="level" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div part="level-bar"></div></div>
<section>
  <label part="input-field"><span data-label="input"></span><select part="input"></select></label>
  <label part="output-field"><span data-label="output"></span><select part="output"></select></label>
</section>
<fieldset part="mode">
  <legend data-label="mode"></legend>
  <label><input type="radio" name="mode" value="open"><span data-label="openMic"></span></label>
  <label><input type="radio" name="mode" value="ptt"><span data-label="pushToTalk"></span></label>
</fieldset>
<section part="key-field"><span data-label="key"></span><button part="key" type="button"></button></section>
`);

/** A key code as a player reads it: `KeyV` as V, `Digit1` as 1, others as they are. */
function keyName(code: string): string {
  return code.replace(/^(Key|Digit)/, "");
}

// KeyboardEvent.code values are letters and digits, such as KeyV, Digit1 and F13.
const KEY_CODE = /^[A-Za-z0-9]{1,32}$/;

function keyStorage(): Storage | undefined {
  // Reading localStorage throws where site data is blocked.
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

function typing(): boolean {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || (el instanceof HTMLElement && el.isContentEditable);
}

/**
 * `<irt-voice-settings>`: the microphone on or off, microphone and speaker devices, an input level
 * meter, and push-to-talk or open mic. While it's in the page and push-to-talk is on, it binds the
 * push-to-talk key, except while focus is in a text field. The key the player picks is kept per
 * project in localStorage.
 */
export class VoiceSettings extends IrtElement<VoiceSettingsLabels> {
  static observedAttributes = [...IrtElement.observedAttributes, "hidden"];
  #voice: Voice | undefined;
  #defaultKey = "KeyV";
  #pickedKey: string | undefined;
  #capturing = false;
  #error = "";
  #devices: { inputs: VoiceDevice[]; outputs: VoiceDevice[] } = { inputs: [], outputs: [] };
  #frame: number | undefined;
  #held = false;
  readonly #onKeyDown = (e: KeyboardEvent) => this.#keyDown(e);
  readonly #onKeyUp = (e: KeyboardEvent) => {
    if (e.code === this.key) this.#release();
  };
  readonly #onBlur = () => this.#release();
  readonly #onDeviceChange = () => void this.#loadDevices();

  constructor() {
    super(style, html, defaultVoiceSettingsLabels);
    this.find("mic").addEventListener("click", () => void this.#toggleMic());
    this.find<HTMLSelectElement>("input").addEventListener("change", (e) => void this.#run(() => this.#voice?.setInput((e.target as HTMLSelectElement).value)));
    this.find<HTMLSelectElement>("output").addEventListener("change", (e) => void this.#run(() => this.#voice?.setOutput((e.target as HTMLSelectElement).value)));
    this.find("mode").addEventListener("change", (e) => void this.#run(() => this.#voice?.setPushToTalk((e.target as HTMLInputElement).value === "ptt")));
    this.find("key").addEventListener("click", () => {
      this.#capturing = true;
      this.update();
    });
    // Capturing ends with focus, so a closed dialog doesn't keep taking the next key.
    this.find("key").addEventListener("blur", () => this.#endCapture());
    this.addEventListener("close", () => this.#endCapture());
    this.renderNow();
  }

  /** The voice whose settings this shows; from `joinVoice`. */
  get voice(): Voice | undefined {
    return this.#voice;
  }
  set voice(voice: Voice | undefined) {
    this.#release();
    this.#voice = voice;
    this.#pickedKey = voice && this.#loadKey(voice.project);
    this.#error = "";
    this.#devices = { inputs: [], outputs: [] };
    this.watch("voice", voice && (() => [listen(voice, ["micError"], (e) => this.#micError((e as CustomEvent<Error>).detail))]));
    if (voice) void this.#loadDevices();
    this.update();
  }

  /**
   * The push-to-talk key, as a `KeyboardEvent.code`: the one the player picked for the voice's
   * project, else the one set here, else `KeyV`.
   */
  get key(): string {
    return this.#pickedKey ?? this.#defaultKey;
  }
  set key(code: string) {
    this.#release();
    this.#defaultKey = code;
    this.update();
  }

  connectedCallback(): void {
    super.connectedCallback();
    addEventListener("keydown", this.#onKeyDown, true);
    addEventListener("keyup", this.#onKeyUp, true);
    addEventListener("blur", this.#onBlur);
    navigator.mediaDevices?.addEventListener("devicechange", this.#onDeviceChange);
    this.#meter();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    removeEventListener("keydown", this.#onKeyDown, true);
    removeEventListener("keyup", this.#onKeyUp, true);
    removeEventListener("blur", this.#onBlur);
    navigator.mediaDevices?.removeEventListener("devicechange", this.#onDeviceChange);
    if (this.#frame !== undefined) cancelAnimationFrame(this.#frame);
    this.#frame = undefined;
    this.#capturing = false;
    this.#release();
  }

  attributeChangedCallback(name: string, old: string | null, value: string | null): void {
    super.attributeChangedCallback(name, old, value);
    this.#meter();
  }

  show(): void {
    super.show();
    this.#meter();
  }

  protected render(): void {
    const l = this.labels;
    const voice = this.#voice;
    const on = !!voice?.micOn;
    const mic = this.find("mic");
    mic.textContent = on ? l.micOn : l.micOff;
    mic.setAttribute("aria-pressed", String(on));
    this.find("error").textContent = this.#error;
    this.find("level").setAttribute("aria-label", l.level);
    this.#fillSelect(this.find("input"), this.#devices.inputs, voice?.input, l.input);
    this.#fillSelect(this.find("output"), this.#devices.outputs, voice?.output, l.output);
    this.find("output-field").hidden = !voice?.canSetOutput;
    const ptt = !!voice?.pushToTalk;
    this.root.querySelectorAll<HTMLInputElement>('[part~="mode"] input').forEach((radio) => (radio.checked = radio.value === (ptt ? "ptt" : "open")));
    this.find("key-field").hidden = !ptt;
    this.find("key").textContent = this.#capturing ? l.pressKey : keyName(this.key);
    this.find("key").setAttribute("aria-label", `${l.key}: ${this.find("key").textContent}`);
    this.root.querySelectorAll<HTMLButtonElement | HTMLSelectElement | HTMLInputElement>('button:not([part~="close"]), select, input').forEach((el) => (el.disabled = !voice));
  }

  /**
   * Fills a device select. Chrome lists the default as a device of its own, `default`; elsewhere
   * the first is the default. Devices are unnamed until the page has microphone permission.
   */
  #fillSelect(select: HTMLSelectElement, devices: VoiceDevice[], chosen: string | undefined, kind: string): void {
    const options = devices.length ? devices.map((d, i) => new Option(d.label || `${kind} ${i + 1}`, d.id)) : [new Option(this.labels.defaultDevice, "")];
    select.replaceChildren(...options);
    const ids = options.map((o) => o.value);
    select.value = chosen && ids.includes(chosen) ? chosen : ids.includes("default") ? "default" : ids[0]!;
  }

  #shown(): boolean {
    return this.isConnected && !this.hidden && this.root.querySelector("dialog")?.open !== false;
  }

  /** Reads the input level on animation frames while the settings are shown, and stops when they aren't. */
  #meter(): void {
    if (this.#frame !== undefined || !this.#shown()) return;
    const tick = () => {
      if (!this.#shown()) {
        this.#frame = undefined;
        return;
      }
      this.#frame = requestAnimationFrame(tick);
      this.#drawLevel();
    };
    this.#frame = requestAnimationFrame(tick);
  }

  #drawLevel(): void {
    const level = this.#voice?.micOn ? this.#voice.level : 0;
    const pct = Math.round(level * 100);
    const meter = this.find("level");
    if (meter.getAttribute("aria-valuenow") === String(pct)) return;
    meter.setAttribute("aria-valuenow", String(pct));
    this.find("level-bar").style.width = `${pct}%`;
  }

  async #loadDevices(): Promise<void> {
    const voice = this.#voice;
    if (!voice || !navigator.mediaDevices) return;
    try {
      const devices = await voice.devices();
      if (this.#voice !== voice) return;
      this.#devices = devices;
      this.update();
    } catch {
      // Listing devices fails where the page may not use media; the selects keep the default.
    }
  }

  async #toggleMic(): Promise<void> {
    const voice = this.#voice;
    if (!voice) return;
    this.#error = "";
    try {
      if (voice.micOn) await voice.setMuted(true);
      else await voice.enableMic();
    } catch (e) {
      this.#micError(e as Error);
    }
    // Device labels appear once the page has microphone permission.
    await this.#loadDevices();
    this.update();
  }

  #micError(e: Error): void {
    this.#error = e.name === "NotAllowedError" ? this.labels.micBlocked : this.labels.micFailed;
    this.update();
  }

  #endCapture(): void {
    if (!this.#capturing) return;
    this.#capturing = false;
    this.renderNow();
  }

  async #run(action: () => Promise<void> | undefined): Promise<void> {
    this.#error = "";
    try {
      await action();
    } catch (e) {
      this.#error = (e as Error).message;
    }
    this.update();
  }

  #keyDown(e: KeyboardEvent): void {
    if (this.#capturing) {
      // Prevented, so Escape cancels the capture without also closing the dialog.
      e.preventDefault();
      e.stopPropagation();
      if (e.code !== "Escape") this.#pick(e.code);
      this.#endCapture();
      return;
    }
    if (e.code !== this.key || e.repeat || this.#held || !this.#voice?.pushToTalk || typing()) return;
    this.#held = true;
    void this.#voice.talk(true).catch(() => {});
  }

  #loadKey(project: string): string | undefined {
    try {
      const code = keyStorage()?.getItem(`irt.pttKey.${project}`);
      return code && KEY_CODE.test(code) ? code : undefined;
    } catch {
      return undefined;
    }
  }

  #pick(code: string): void {
    this.#pickedKey = code;
    if (!this.#voice) return;
    try {
      keyStorage()?.setItem(`irt.pttKey.${this.#voice.project}`, code);
    } catch {
      // Storage is full or blocked; the key lasts for this page only.
    }
  }

  #release(): void {
    if (!this.#held) return;
    this.#held = false;
    void this.#voice?.talk(false).catch(() => {});
  }
}

if (typeof customElements !== "undefined" && !customElements.get("irt-voice-settings")) customElements.define("irt-voice-settings", VoiceSettings);
