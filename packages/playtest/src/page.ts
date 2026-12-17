// The page side of a playtest, which the runner bundles for the browser and starts with
// startPage in each page it opens. It isn't part of @irtio/playtest's exports, so a playtest
// module can't import it.
import type { ClientEntity, Kind, ReadyRoomClient, RoomClient } from "@irtio/client";
import type { ArgSpec, Command, FieldChange, PageInput, Pixels, PlaytestContext, PlaytestDefinition, WatchChanges } from "./index.js";

/** What the runner's init script defines before the page's scripts run; see @irtio/client's playtest.ts. */
export interface Hook {
  exposed: Map<string, unknown>;
  /** Clients whose `ready` resolved, oldest first. */
  rooms: RoomClient<any, any, any>[];
  /** Called with each client as its `ready` resolves. */
  onRoom: ((client: RoomClient<any, any, any>) => void) | undefined;
  /** Each Voice the page constructed, from @irtio/client/voice. */
  voices: VoiceState[];
  /** Each speaker's audio this page hears now, by player ID. */
  speakers: Map<string, MediaStreamTrack>;
  /** Called as a speaker's audio is subscribed, and with null as it's unsubscribed. */
  onSpeaker: ((player: string, track: MediaStreamTrack | null) => void) | undefined;
  /** What the game's microphone plays, from the runner's getUserMedia, once the game asks for it. */
  mic: { ctx: AudioContext; gain: GainNode } | undefined;
}

/** What the runtime reads of a Voice, to say why a line wasn't heard. */
interface VoiceState {
  readonly livekit: { localParticipant: { isMicrophoneEnabled: boolean; permissions?: { canPublish?: boolean } } } | undefined;
  readonly micOn: boolean;
  readonly muted: boolean;
  readonly pushToTalk: boolean;
}

/** Calls into the runner, in Node. */
export type Bridge = (op: "input" | "release" | "event" | "capture" | "audio" | "say", arg?: unknown) => Promise<any>;

export const COMMAND_TIMEOUT = 30_000;
export const MAX_COMMAND_TIMEOUT = 120_000;
const CLAIM_CAP = 5_000;
const SAY_GAP = 2_000;
const SAY_FLOOR = 500;
const NOTIFY_GAP = 5_000;
const NOTIFY_FLOOR = 2_000;
const MERGED = 20;
const SCREEN_BUDGET = 20;
const SCREEN_MIN = 50;
const SCREEN_DEFAULT = 250;

/** The built-in commands, which every game has, for menus and for modules that define nothing yet. */
const BUILT_INS: { [name: string]: Command<any> } = {
  click: {
    description: "Click an element by CSS or Playwright selector, or a point in CSS pixels",
    args: { selector: "string?", x: "number?", y: "number?" },
    async run(ctx, { selector, x, y }: { selector?: string; x?: number; y?: number }) {
      if (selector !== undefined) await ctx.page.click(selector);
      else if (x !== undefined && y !== undefined) await ctx.page.click({ x, y });
      else throw new Error("click needs selector, or x and y");
    },
  },
  press: { description: "Press a key, such as Enter or ArrowUp", args: { key: "string" }, run: (ctx, { key }: { key: string }) => ctx.page.press(key) },
  type: { description: "Type text into whatever has focus", args: { text: "string" }, run: (ctx, { text }: { text: string }) => ctx.page.type(text) },
  hold: {
    description: "Hold keys down for ms milliseconds; keys are comma-separated, such as ArrowUp,Space",
    args: { keys: "string", ms: "number" },
    run: (ctx, { keys, ms }: { keys: string; ms: number }) => ctx.hold(keys.split(",").map((k) => k.trim()), ms),
  },
  move: { description: "Move the mouse to a point in CSS pixels", args: { x: "number", y: "number" }, run: (ctx, { x, y }: { x: number; y: number }) => ctx.page.move(x, y) },
};

/** The ctx members sent code can use, for play_catalog. */
export const CTX_MEMBERS: Record<string, string> = {
  room: "The page's newest connected RoomClient; entities methods take kinds from ctx.kind or the module's own imports",
  rooms: "Every connected RoomClient that isn't closed",
  "kind(name)": "The schema's entity kind by name",
  exposed: "What the game passed to expose()",
  page: "click(selector | {x, y}), fill(selector, text), press(key), type(text), hold(keys, ms), move(x, y), mouseDown(button?), mouseUp(button?): trusted input through the runner",
  "hold(keys, ms)": "Shorthand for page.hold",
  "run(command, args)": "Runs one of the module's commands inside this code, without replacing the player's command",
  "frame(), wait(ms), until(test, ms?)": "Wait for the next animation frame, a time, or a condition",
  "everyFrame(fn)": "Calls fn every animation frame until this code stops",
  "on(event, fn)": "The game's ctx.emit events and the runner's presence and connection events, until this code stops",
  "claim(fn)": "Takes the input while fn runs, at most 5 s; false at once when another reflex holds it",
  "say(text, { gap? })": "Speaks a line on voice chat at once, at most once every 2 s (gap at least 500 ms); a said event says whether it was heard, and why not",
  "notify(text, data?, { look?, gap? })": "Wakes the coding agent, at most once every 5 s (gap at least 2 s); look takes a screenshot",
  "watch(select, { settle?, ignore?, onChange })": "Reports entities that entered, left or changed, once they've settled",
  "watchScreen({ region?, every?, test, onMatch, settle? })": "Runs a test on captured pixels of a region; a player's watches share 20 captures a second",
  pixels: "changed(a, b, { threshold? }), brightness(image), meanColour(image), count(image, fn)",
  "emit(name, data)": "Adds an event to the queue without waking the coding agent",
  "heard(text, from)": "Reports a line of the game's text chat from another player as a speech event, which wakes the coding agent",
  signal: "Aborted when this code stops",
};

type Origin = "module" | "sent" | "built-in";
type Role = "command" | "reflex" | "join" | "events" | "chat";

interface Run {
  name: string;
  role: Role;
  origin: Origin;
  controller: AbortController;
  /** The command or reflex this run is part of: itself, or for ctx.run, its caller's owner. */
  owner: Run;
  ended: boolean;
  cleanups: Set<() => void>;
  say: Limiter;
  notify: Limiter;
}

class StopError extends Error {
  override name = "AbortError";
}

function stopped(run: Run): StopError {
  const reason = run.controller.signal.reason;
  return new StopError(typeof reason === "string" ? reason : `${run.name} stopped`);
}

function message(e: unknown): string {
  if (e instanceof Error) return `${e.name === "Error" ? "" : `${e.name}: `}${e.message}`;
  return String(e);
}

function stack(e: unknown): string | undefined {
  return e instanceof Error && e.stack ? e.stack.split("\n").slice(0, 6).join("\n") : undefined;
}

/** Checks arguments against a declaration, returning them or an error that names the bad one. */
export function checkArgs(what: string, spec: ArgSpec | undefined, args: unknown): Record<string, unknown> {
  const given = (args ?? {}) as Record<string, unknown>;
  if (typeof given !== "object" || Array.isArray(given)) throw new Error(`${what}'s args must be an object`);
  const decl = spec ?? {};
  for (const k of Object.keys(given)) {
    if (!(k in decl)) {
      const names = Object.keys(decl);
      throw new Error(`${what} has no argument ${k}; ${names.length ? `its arguments are ${names.join(", ")}` : "it takes none"}`);
    }
  }
  for (const [k, t] of Object.entries(decl)) {
    const optional = t.endsWith("?");
    const type = optional ? t.slice(0, -1) : t;
    const v = given[k];
    if (v === undefined || v === null) {
      if (!optional) throw new Error(`${what} needs argument ${k}, a ${type}`);
      continue;
    }
    if (typeof v !== type || (type === "number" && !Number.isFinite(v))) throw new Error(`${what}'s argument ${k} is ${JSON.stringify(v)}; it must be a ${type}`);
  }
  return given;
}

type Line = { text: string; data?: unknown; look?: () => Promise<string | undefined> };

/**
 * Calls inside a window of `gap` are merged into the next one allowed, up to MERGED of them. A
 * batch takes one screenshot, at its first call that asks for one.
 */
class Limiter {
  private last = -Infinity;
  private pending: Line[] = [];
  private shot: Promise<string | undefined> | undefined;
  private more = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private gap: number;

  constructor(
    private readonly defaultGap: number,
    private readonly floor: number,
    private readonly send: (batch: Line[], more: number, shot: Promise<string | undefined> | undefined) => void,
  ) {
    this.gap = defaultGap;
  }

  push(line: Line, gap: number | undefined): void {
    this.gap = Math.max(this.floor, gap ?? this.defaultGap);
    const now = performance.now();
    if (this.pending.length === 0 && now - this.last >= this.gap) {
      this.last = now;
      this.send([line], 0, line.look?.());
      return;
    }
    if (this.pending.length < MERGED) this.pending.push(line);
    else this.more++;
    if (line.look && !this.shot) this.shot = line.look();
    this.timer ??= setTimeout(() => this.flush(), Math.max(0, this.last + this.gap - now));
  }

  private flush(): void {
    this.timer = undefined;
    if (this.pending.length === 0) return;
    this.last = performance.now();
    const [batch, more, shot] = [this.pending, this.more, this.shot];
    this.pending = [];
    this.more = 0;
    this.shot = undefined;
    this.send(batch, more, shot);
  }
}

const HEARING_RATE = 16_000;
const VOICE_THRESHOLD = 0.01;
const PREROLL_FRAMES = 15;
const HANGOVER_FRAMES = 50;
const BATCH_FRAMES = 8;

// Turns the audio thread's 128-sample quanta into 20 ms frames of 320 samples at 16 kHz.
const REFRAMER = `registerProcessor("irt-reframe", class extends AudioWorkletProcessor {
  constructor() { super(); this.frame = new Float32Array(320); this.at = 0; }
  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input) return true;
    for (let i = 0; i < input.length; i++) {
      this.frame[this.at++] = input[i];
      if (this.at === 320) { this.port.postMessage(this.frame); this.frame = new Float32Array(320); this.at = 0; }
    }
    return true;
  }
});`;

/**
 * Passes on only frames around speech: 300 ms before a frame loud enough to be speech, and
 * everything until a second of quiet after, in batches of 160 ms as base64 16-bit PCM.
 */
class Gate {
  private readonly preroll: Float32Array[] = [];
  private batch: Float32Array[] = [];
  private quiet = HANGOVER_FRAMES;

  constructor(private readonly send: (pcm: string) => void) {}

  frame(f: Float32Array): void {
    let sum = 0;
    for (let i = 0; i < f.length; i++) sum += f[i]! * f[i]!;
    const loud = Math.sqrt(sum / f.length) > VOICE_THRESHOLD;
    if (loud) {
      if (this.quiet >= HANGOVER_FRAMES) this.batch.push(...this.preroll.splice(0));
      this.quiet = 0;
    } else this.quiet++;
    if (this.quiet >= HANGOVER_FRAMES) {
      this.flush();
      this.preroll.push(f);
      if (this.preroll.length > PREROLL_FRAMES) this.preroll.shift();
      return;
    }
    this.batch.push(f);
    if (this.batch.length >= BATCH_FRAMES) this.flush();
  }

  private flush(): void {
    if (this.batch.length === 0) return;
    const ints = new Int16Array(this.batch.length * this.batch[0]!.length);
    let at = 0;
    for (const f of this.batch) for (let i = 0; i < f.length; i++) ints[at++] = Math.max(-32768, Math.min(32767, Math.round(f[i]! * 32767)));
    this.batch = [];
    const bytes = new Uint8Array(ints.buffer);
    let text = "";
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    this.send(btoa(text));
  }
}

/** A command, reflex or built-in by name, never one of Object's own members. */
function named<T>(defs: { [name: string]: T } | undefined, name: string): T | undefined {
  return defs && Object.hasOwn(defs, name) ? defs[name] : undefined;
}

function joinLines(texts: string[]): string {
  return texts.map((t) => (/[.!?]$/.test(t.trim()) ? t.trim() : `${t.trim()}.`)).join(" ");
}

/** Capture rates for screen watches that want `everys` ms between captures, shared fairly within the budget. */
export function shareCaptures(everys: number[]): number[] {
  const wanted = everys.map((e) => 1000 / e);
  const order = wanted.map((_, i) => i).sort((a, b) => wanted[a]! - wanted[b]!);
  const rates = new Array<number>(everys.length);
  let left = SCREEN_BUDGET;
  order.forEach((i, n) => {
    const rate = Math.min(wanted[i]!, left / (order.length - n));
    rates[i] = rate;
    left -= rate;
  });
  return rates.map((r) => Math.round(1000 / r));
}

export const pixels: Pixels = {
  changed(a, b, opts) {
    const t = opts?.threshold ?? 16;
    const n = Math.min(a.data.length, b.data.length) / 4;
    let diff = 0;
    for (let i = 0; i < n * 4; i += 4) {
      if (Math.abs(a.data[i]! - b.data[i]!) > t || Math.abs(a.data[i + 1]! - b.data[i + 1]!) > t || Math.abs(a.data[i + 2]! - b.data[i + 2]!) > t) diff++;
    }
    return n === 0 ? 0 : diff / n;
  },
  brightness(image) {
    const d = image.data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += 0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!;
    return d.length === 0 ? 0 : sum / (d.length / 4) / 255;
  },
  meanColour(image) {
    const d = image.data;
    const n = d.length / 4 || 1;
    let r = 0;
    let g = 0;
    let b = 0;
    for (let i = 0; i < d.length; i += 4) {
      r += d[i]!;
      g += d[i + 1]!;
      b += d[i + 2]!;
    }
    return { r: r / n, g: g / n, b: b / n };
  },
  count(image, fn) {
    const d = image.data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (fn(d[i]!, d[i + 1]!, d[i + 2]!, d[i + 3]!)) n++;
    return n;
  },
};

function fieldValue(v: unknown): unknown {
  return v !== null && typeof v === "object" ? JSON.parse(JSON.stringify(v)) : v;
}

type Seen = Map<number, { kind: string; values: Record<string, unknown> }>;

function look(entities: Iterable<ClientEntity>, ignore: Set<string>): Seen {
  const seen: Seen = new Map();
  for (const e of entities) {
    const values: Record<string, unknown> = {};
    for (const f of e.kind.fields) if (!ignore.has(f.name)) values[f.name] = fieldValue((e as unknown as Record<string, unknown>)[f.name]);
    seen.set(e.id, { kind: e.kind.name, values });
  }
  return seen;
}

function same(a: unknown, b: unknown): boolean {
  return a === b || (typeof a === "object" && JSON.stringify(a) === JSON.stringify(b));
}

/** What changed from `before` to `after`, or undefined for nothing. */
export function diffEntities(before: Seen, after: Seen): WatchChanges | undefined {
  const changes: WatchChanges = { entered: [], left: [], changed: [] };
  for (const [id, e] of after) {
    const was = before.get(id);
    if (!was) {
      changes.entered.push({ id, kind: e.kind, values: e.values });
      continue;
    }
    const fields: Record<string, FieldChange> = {};
    for (const [k, v] of Object.entries(e.values)) if (!same(was.values[k], v)) fields[k] = { before: was.values[k], after: v };
    if (Object.keys(fields).length > 0) changes.changed.push({ id, kind: e.kind, fields });
  }
  for (const [id, e] of before) if (!after.has(id)) changes.left.push({ id, kind: e.kind, values: e.values });
  return changes.entered.length + changes.left.length + changes.changed.length === 0 ? undefined : changes;
}

function decodePng(base64: string): Promise<ImageData> {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return createImageBitmap(new Blob([bytes], { type: "image/png" })).then((bitmap) => {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const c = canvas.getContext("2d")!;
    c.drawImage(bitmap, 0, 0);
    bitmap.close();
    return c.getImageData(0, 0, canvas.width, canvas.height);
  });
}

const KIND_METHODS = new Set(["all", "mine", "get", "onEnter", "onChange", "onCorrect", "onOwner", "onLeave", "spawn"]);

/** The runtime's calls, for the runner. */
export interface PageRuntime {
  load(definition: PlaytestDefinition | undefined, reinjected: boolean): void;
  join(opts: { name: string; timeout: number }): Promise<{ player: string; room: string }>;
  events(): void;
  describe(): Promise<unknown>;
  labels(): { x: number; y: number; text: string }[];
  catalog(): { commands: Record<string, { description: string; args: ArgSpec }>; reflexes: Record<string, { description: string; args: ArgSpec }> };
  command(spec: { id: number; command?: string; args?: unknown; source?: string; timeout: number }): void;
  reflex(spec: { name: string; args?: unknown; source?: string }): Promise<void>;
  reflexOff(name?: string): string[];
  state(): unknown;
  overlay(opts: { labels?: boolean; grid?: boolean }): Promise<void>;
  removeOverlay(): void;
  stop(reason: string): void;
  /** Why a line wouldn't be heard now, or undefined. */
  micOff(): string | undefined;
  /** Whether play_say sends `text` with the module's chat hook, and else why a spoken line wouldn't be heard. */
  sayRoute(): { chat: boolean; micOff: string | undefined; joinedVoice: boolean; hasChat: boolean };
  chat(text: string): Promise<void>;
  /** Ends a chat hook still running, which play_say stopped waiting for. */
  endChat(reason: string): void;
  /** Plays 16-bit PCM into the game's microphone; resolves when it has played or was cut off. */
  speak(line: { pcm: string; rate: number; agent: boolean }): Promise<{ spoken: boolean; cut?: boolean; reason?: string }>;
}

/** Starts the playtest runtime in this page, once; later calls return the one already running. */
export function startPage(hook: Hook, bridge: Bridge): PageRuntime {
  const w = globalThis as { __irtPlaytestPage?: PageRuntime };
  if (w.__irtPlaytestPage) return w.__irtPlaytestPage;

  let definition: PlaytestDefinition | undefined;
  let command: { run: Run; id: number } | undefined;
  const reflexes = new Map<string, Run>();
  let eventsRun: Run | undefined;
  const chats = new Set<Run>();
  const nested = new Set<Run>();
  let claim: { owner: Run; done: Promise<void> } | undefined;
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  // A watch's share of the captures, and the interval it really gets, which a page that renders
  // slowly makes longer, since a capture waits for a frame.
  const screens = new Set<{ from: string; every: number; share: number; interval: number | undefined }>();
  const views = new WeakMap<object, unknown>();
  let overlay: HTMLCanvasElement | undefined;

  const send = (event: Record<string, unknown>) => void bridge("event", event).catch(() => {});
  const report = () => send({ type: "running", command: command?.run.name ?? null, reflexes: [...reflexes.keys()] });

  const liveRooms = () => hook.rooms.filter((c) => c.readyState !== "closed");
  const kinds = (client: RoomClient<any, any, any>) => client.schema.entities as readonly Kind[];
  const kindByName = (client: RoomClient<any, any, any>, name: string): Kind => {
    const found = kinds(client).find((k) => k.name === name);
    if (!found) throw new Error(`the page's schema has no kind ${name}; its kinds are ${kinds(client).map((k) => k.name).join(", ") || "none"}`);
    return found;
  };
  // The module is bundled apart from the page, so its imported kinds are other objects than the
  // page schema's; the store keys on the object, so kinds are swapped for the page's by name.
  const view = (client: RoomClient<any, any, any>): ReadyRoomClient<any, any, any> => {
    let v = views.get(client) as ReadyRoomClient<any, any, any> | undefined;
    if (v) return v;
    const entities = new Proxy(client.entities, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        if (typeof key === "string" && KIND_METHODS.has(key)) {
          return (kind: unknown, ...rest: unknown[]) => value.call(target, kind !== null && typeof kind === "object" && "name" in kind ? kindByName(client, (kind as Kind).name) : kind, ...rest);
        }
        return value.bind(target);
      },
    });
    v = new Proxy(client, {
      get(target, key) {
        if (key === "entities") return entities;
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ReadyRoomClient<any, any, any>;
    views.set(client, v);
    return v;
  };

  const dispatch = (name: string, data: unknown) => {
    for (const fn of [...(listeners.get(name) ?? [])]) {
      try {
        fn(data);
      } catch (e) {
        send({ type: "error", message: `on("${name}") threw: ${message(e)}`, stack: stack(e) });
      }
    }
  };
  const runnerEvent = (name: "presence" | "connection", data: Record<string, unknown>) => {
    send({ type: name, ...data });
    dispatch(name, data);
  };
  const watchRoom = (client: RoomClient<any, any, any>) => {
    const room = client.id;
    const closed = (state: string) => (e: Event) => {
      const c = e as Event & { code?: number; reason?: string };
      runnerEvent("connection", { room, state, code: c.code, reason: c.reason || undefined });
    };
    client.addEventListener("open", (e) => (e as Event & { reconnected: boolean }).reconnected && runnerEvent("connection", { room, state: "reconnected", generation: client.generation }));
    client.addEventListener("reconnecting", closed("reconnecting"));
    client.addEventListener("close", closed("closed"));
    client.presence.addEventListener("join", (e) => runnerEvent("presence", { room, player: (e as any).entry.player, name: (e as any).entry.name, joined: true }));
    client.presence.addEventListener("leave", (e) => runnerEvent("presence", { room, player: (e as any).entry.player, name: (e as any).entry.name, joined: false }));
  };
  hook.rooms.forEach(watchRoom);
  hook.onRoom = watchRoom;

  // Hearing: each speaker's audio, at 16 kHz in a context Chromium resamples into, reframed by a
  // worklet into 20 ms frames, gated so only what's around speech goes to the runner.
  let ear: Promise<{ ctx: AudioContext; sink: GainNode }> | undefined;
  const ears = new Map<string, { source: MediaStreamAudioSourceNode; node: AudioWorkletNode }>();
  // Bumped by each tap and untap, so a tap still waiting for the worklet to load gives way to a later one.
  const taps = new Map<string, number>();
  const hearing = () =>
    (ear ??= (async () => {
      const ctx = new AudioContext({ sampleRate: HEARING_RATE });
      const url = URL.createObjectURL(new Blob([REFRAMER], { type: "text/javascript" }));
      await ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      // Pulls the worklets through the graph without playing anything.
      const sink = ctx.createGain();
      sink.gain.value = 0;
      sink.connect(ctx.destination);
      return { ctx, sink };
    })());
  const untap = (player: string) => {
    taps.set(player, (taps.get(player) ?? 0) + 1);
    const e = ears.get(player);
    if (!e) return;
    ears.delete(player);
    e.source.disconnect();
    e.node.port.close();
    e.node.disconnect();
    void bridge("audio", { player, end: true }).catch(() => {});
  };
  const tap = async (player: string, track: MediaStreamTrack) => {
    untap(player);
    const generation = taps.get(player);
    const { ctx, sink } = await hearing();
    if (taps.get(player) !== generation || hook.speakers.get(player) !== track) return;
    const source = ctx.createMediaStreamSource(new MediaStream([track]));
    const node = new AudioWorkletNode(ctx, "irt-reframe");
    source.connect(node).connect(sink);
    ears.set(player, { source, node });
    const gate = new Gate((pcm) => void bridge("audio", { player, pcm }).catch(() => {}));
    node.port.onmessage = (e: MessageEvent<Float32Array>) => gate.frame(e.data);
  };
  for (const [player, track] of hook.speakers) void tap(player, track);
  hook.onSpeaker = (player, track) => (track ? void tap(player, track) : untap(player));

  // Why a line the playtest player says wouldn't be heard, or undefined when it would.
  const micOff = (): string | undefined => {
    const voice = hook.voices.at(-1);
    if (!voice) return "the game never joined voice (joinVoice from @irtio/client/voice)";
    const room = liveRooms().at(-1);
    if (room && !room.voice) return "the room has no voice server: the router granted this connection no voice";
    if (!voice.livekit) return "voice is still connecting to the voice server";
    if (!voice.micOn) return voice.muted ? "the game muted the microphone with setMuted" : "the game never turned the microphone on with enableMic";
    const local = voice.livekit.localParticipant;
    if (local.permissions?.canPublish === false) return "the room mutes this player on voice";
    if (!local.isMicrophoneEnabled) return voice.pushToTalk ? "push-to-talk isn't held" : "the microphone isn't published yet";
    if (!hook.mic) return "the game's microphone didn't come from getUserMedia, so the runner can't play into it";
    return undefined;
  };
  // A new line cuts off one still playing, except that the code's lines wait for the agent's.
  let playing: { source: AudioBufferSourceNode; agent: boolean; cut: boolean; done: Promise<void> } | undefined;

  const cleanup = (run: Run) => {
    for (const c of run.cleanups) {
      try {
        c();
      } catch {
        // A subscription that fails to end has nothing left to end.
      }
    }
    run.cleanups.clear();
  };

  const end = (run: Run, reason: string) => {
    if (run.ended) return;
    run.ended = true;
    run.controller.abort(reason);
    cleanup(run);
    nested.delete(run);
  };

  const newRun = (name: string, role: Role, origin: Origin, parent?: Run): Run => {
    const controller = new AbortController();
    const run = { name, role, origin, controller, ended: false, cleanups: new Set() } as unknown as Run;
    run.owner = parent?.owner ?? run;
    // The limits are the command's or reflex's, so lines from a module command it runs count
    // against its own; pending lines still wait out the gap after it ends.
    if (parent) {
      run.say = parent.owner.say;
      run.notify = parent.owner.notify;
    } else {
      // The runner speaks the line, then adds the said event with what happened.
      run.say = new Limiter(SAY_GAP, SAY_FLOOR, (batch, more) =>
        void bridge("say", { from: name, text: joinLines(batch.map((b) => b.text)), lines: batch.map((b) => b.text), more: more || undefined }).catch(() => {}),
      );
      run.notify = new Limiter(NOTIFY_GAP, NOTIFY_FLOOR, (batch, more, shot) => {
        const event = (image: string | undefined) =>
          send({ type: "notify", from: name, texts: batch.map((b) => b.text), data: batch.some((b) => b.data !== undefined) ? batch.map((b) => b.data ?? null) : undefined, more: more || undefined, image });
        // Without a screenshot to wait for, at once, so the notify keeps its place among events.
        if (shot) void shot.then(event);
        else event(undefined);
      });
    }
    if (parent) {
      const stop = () => end(run, `${parent.name} stopped`);
      parent.controller.signal.addEventListener("abort", stop, { once: true });
      run.cleanups.add(() => parent.controller.signal.removeEventListener("abort", stop));
    }
    return run;
  };

  const abortable = <T>(run: Run, start: (resolve: (v: T) => void, reject: (e: unknown) => void) => () => void): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (run.ended) return reject(stopped(run));
      let cancel = () => {};
      const onAbort = () => {
        cancel();
        reject(stopped(run));
      };
      run.controller.signal.addEventListener("abort", onAbort, { once: true });
      cancel = start(
        (v) => {
          run.controller.signal.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e) => {
          run.controller.signal.removeEventListener("abort", onAbort);
          reject(e);
        },
      );
    });

  const fail = (run: Run, e: unknown) => {
    if (run.ended) return;
    const owner = run.owner;
    if (owner.role === "reflex") stopReflex(owner, { error: message(e), stack: stack(e) });
    else if (owner.role === "command" && command?.run === owner) finishCommand({ error: message(e), stack: stack(e) });
    else {
      send({ type: "error", message: `${owner.name}: ${message(e)}`, stack: stack(e) });
      end(owner, "it threw");
    }
  };

  const input = async (run: Run, action: Record<string, unknown>): Promise<any> => {
    if (run.ended) throw stopped(run);
    const owner = run.owner;
    if (owner.role === "reflex" || owner.role === "events") {
      if (claim?.owner !== owner) throw new Error(`${owner.name} is a reflex, which has the input only inside ctx.claim`);
    } else {
      while (claim && claim.owner !== owner) await claim.done;
      if (run.ended) throw stopped(run);
    }
    return bridge("input", action);
  };

  const ctxFor = (run: Run): PlaytestContext => {
    const page: PageInput = {
      click: (target) => input(run, typeof target === "string" ? { action: "click", selector: target } : { action: "click", x: target.x, y: target.y }),
      fill: (selector, text) => input(run, { action: "fill", selector, text }),
      press: (key) => input(run, { action: "press", key }),
      type: (text) => input(run, { action: "type", text }),
      hold: (keys, ms) => input(run, { action: "hold", keys: typeof keys === "string" ? [keys] : keys, ms }),
      move: (x, y) => input(run, { action: "move", x, y }),
      mouseDown: (button = "left") => input(run, { action: "mouseDown", button }),
      mouseUp: (button = "left") => input(run, { action: "mouseUp", button }),
    };
    const ctx: PlaytestContext = {
      get room() {
        const rooms = liveRooms();
        return (rooms.length ? view(rooms[rooms.length - 1]!) : undefined) as ReadyRoomClient<any, any, any>;
      },
      get rooms() {
        return liveRooms().map(view);
      },
      kind(name) {
        const rooms = liveRooms();
        if (!rooms.length) throw new Error("the page hasn't connected to a room yet, so there's no schema to find kinds in");
        return kindByName(rooms[rooms.length - 1]!, name);
      },
      get exposed() {
        return Object.fromEntries(hook.exposed);
      },
      page,
      hold: page.hold,
      async run(name, args) {
        const cmd = named(definition?.commands, name);
        if (!cmd) throw new Error(`the module has no command ${name}; its commands are ${Object.keys(definition?.commands ?? {}).join(", ") || "none"}`);
        const child = newRun(name, run.role, "module", run);
        nested.add(child);
        try {
          return await Promise.race([cmd.run(ctxFor(child), checkArgs(name, cmd.args, args) as never), abortable<never>(child, () => () => {})]);
        } finally {
          end(child, "it ended");
        }
      },
      frame: () =>
        abortable(run, (resolve) => {
          const id = requestAnimationFrame(resolve);
          return () => cancelAnimationFrame(id);
        }),
      wait: (ms) =>
        abortable(run, (resolve) => {
          const id = setTimeout(resolve, ms);
          return () => clearTimeout(id);
        }),
      until: (test, ms = 10_000) =>
        abortable(run, (resolve, reject) => {
          const deadline = performance.now() + ms;
          let id = 0;
          const check = () => {
            let ok: unknown;
            try {
              ok = test();
            } catch (e) {
              return reject(e);
            }
            if (ok) return resolve();
            if (performance.now() > deadline) return reject(new Error(`until: the condition wasn't met within ${ms} ms`));
            id = requestAnimationFrame(check);
          };
          check();
          return () => cancelAnimationFrame(id);
        }),
      everyFrame(fn) {
        if (run.ended) throw stopped(run);
        let id = 0;
        const tick = (t: number) => {
          if (run.ended) return;
          try {
            fn(t);
          } catch (e) {
            return fail(run, e);
          }
          id = requestAnimationFrame(tick);
        };
        id = requestAnimationFrame(tick);
        run.cleanups.add(() => cancelAnimationFrame(id));
      },
      on(event, fn) {
        if (run.ended) throw stopped(run);
        let set = listeners.get(event);
        if (!set) listeners.set(event, (set = new Set()));
        const wrapped = (data: unknown) => {
          if (!run.ended) fn(data);
        };
        set.add(wrapped);
        run.cleanups.add(() => set.delete(wrapped));
      },
      async claim(fn) {
        if (run.ended) throw stopped(run);
        const owner = run.owner;
        if (claim) return false;
        let done!: () => void;
        claim = { owner, done: new Promise<void>((r) => (done = r)) };
        try {
          await bridge("release");
          let cap: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([Promise.resolve().then(fn), new Promise<void>((r) => (cap = setTimeout(r, CLAIM_CAP)))]).finally(() => clearTimeout(cap));
          return true;
        } finally {
          claim = undefined;
          await bridge("release").catch(() => {});
          done();
        }
      },
      say(text, opts) {
        if (!run.ended) run.say.push({ text: String(text) }, opts?.gap);
      },
      notify(text, data, opts) {
        if (run.ended) return;
        run.notify.push({ text: String(text), data, look: opts?.look ? () => bridge("capture", { look: true }).catch(() => undefined) : undefined }, opts?.gap);
      },
      watch(select, opts) {
        const ignore = new Set(opts.ignore ?? []);
        const settle = opts.settle ?? 500;
        let baseline: Seen | undefined;
        let last: Seen | undefined;
        let changedAt = 0;
        ctx.everyFrame((t) => {
          const now = look(select(), ignore);
          if (!baseline) {
            baseline = last = now;
            return;
          }
          if (diffEntities(last!, now)) changedAt = t;
          last = now;
          if (t - changedAt < settle) return;
          const changes = diffEntities(baseline, now);
          if (!changes) return;
          baseline = now;
          opts.onChange(changes);
        });
      },
      watchScreen(opts) {
        if (run.ended) throw stopped(run);
        const region = opts.region ?? { x: 0, y: 0, width: innerWidth, height: innerHeight };
        const every = Math.max(SCREEN_MIN, opts.every ?? SCREEN_DEFAULT);
        const entry = { from: run.owner.name, every, share: every, interval: undefined as number | undefined };
        screens.add(entry);
        const share = () => {
          const all = [...screens];
          shareCaptures(all.map((s) => s.every)).forEach((share, i) => (all[i]!.share = share));
        };
        share();
        run.cleanups.add(() => {
          screens.delete(entry);
          share();
        });
        let before: ImageData | undefined;
        let matchedAt: number | undefined;
        let last: number | undefined;
        void (async () => {
          while (!run.ended) {
            const started = performance.now();
            if (last !== undefined) entry.interval = Math.round(entry.interval === undefined ? started - last : 0.8 * entry.interval + 0.2 * (started - last));
            last = started;
            const now = await decodePng(await bridge("capture", { region }));
            if (run.ended) return;
            const result = opts.test(now, before);
            before = now;
            const t = performance.now();
            if (result) {
              if (matchedAt === undefined || t - matchedAt >= (opts.settle ?? 0)) opts.onMatch(result, now);
              matchedAt = t;
            }
            await ctx.wait(Math.max(0, entry.share - (performance.now() - started)));
          }
        })().catch((e) => {
          if (!(e instanceof StopError)) fail(run, e);
        });
      },
      pixels,
      emit(name, data) {
        if (run.ended) return;
        send({ type: "emit", name, from: run.owner.name, data });
        dispatch(name, data);
      },
      heard(text, from) {
        const line = String(text).trim();
        // The playtest player's own lines would come back as the coding agent hearing itself.
        if (run.ended || !line || String(from) === liveRooms().at(-1)?.player) return;
        send({ type: "speech", player: String(from), text: line, chat: true });
      },
      get signal() {
        return run.controller.signal;
      },
    };
    return ctx;
  };

  const finishCommand = (outcome: Record<string, unknown>) => {
    const current = command;
    if (!current) return;
    command = undefined;
    end(current.run, typeof outcome.aborted === "string" ? outcome.aborted : "it ended");
    if (!claim) void bridge("release").catch(() => {});
    send({ type: "command-end", id: current.id, command: current.run.name, ...outcome });
    report();
  };

  const stopReflex = (run: Run, outcome: Record<string, unknown>) => {
    if (reflexes.get(run.name) !== run) return;
    reflexes.delete(run.name);
    end(run, typeof outcome.stopped === "string" ? outcome.stopped : "it stopped");
    send({ type: "reflex", reflex: run.name, ...outcome });
    report();
  };

  const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => (ctx: PlaytestContext, args: unknown) => Promise<unknown>;

  const runtime: PageRuntime = {
    load(next, reinjected) {
      if (reinjected) {
        if (command?.run.origin === "module") finishCommand({ aborted: "the module was injected again" });
        for (const r of [...reflexes.values()]) if (r.origin === "module") stopReflex(r, { stopped: "the module was injected again" });
        for (const r of [...nested]) end(r, "the module was injected again");
        if (eventsRun) end(eventsRun, "the module was injected again");
        for (const r of [...chats]) end(r, "the module was injected again");
        if (!claim) void bridge("release").catch(() => {});
      }
      definition = next;
    },

    async join({ name, timeout }) {
      const run = newRun("join", "join", "module");
      try {
        const ctx = ctxFor(run);
        if (definition?.join) {
          try {
            await definition.join(ctx, { name });
          } catch (e) {
            throw new Error(`the module's join failed on ${location.href}: ${message(e)}`);
          }
        }
        try {
          await ctx.until(() => liveRooms().length > 0, timeout);
        } catch (e) {
          const after = definition?.join ? "after the module's join" : "and the module has no join to take it there";
          throw new Error(`${location.href} didn't connect to a room within ${timeout / 1000} s ${after}: ${message(e)}`);
        }
        const room = liveRooms().at(-1)!;
        return { player: room.player, room: room.id };
      } finally {
        end(run, "it ended");
      }
    },

    events() {
      if (eventsRun) end(eventsRun, "events ran again");
      eventsRun = undefined;
      if (!definition?.events) return;
      const run = (eventsRun = newRun("events", "events", "module"));
      Promise.resolve()
        .then(() => definition!.events!(ctxFor(run)))
        .catch((e) => fail(run, e));
    },

    async describe() {
      if (!definition?.describe) {
        const room = liveRooms().at(-1);
        return room ? { room: room.id, player: room.player, readyState: room.readyState, entities: room.entities.count } : { room: null };
      }
      const run = newRun("describe", "events", "module");
      try {
        return JSON.parse(JSON.stringify((await definition.describe(ctxFor(run))) ?? null));
      } finally {
        end(run, "it ended");
      }
    },

    labels() {
      if (!definition?.labels) return [];
      const run = newRun("labels", "events", "module");
      try {
        return definition.labels(ctxFor(run));
      } finally {
        end(run, "it ended");
      }
    },

    catalog() {
      const list = (defs: { [name: string]: { description: string; args?: ArgSpec } } | undefined) =>
        Object.fromEntries(Object.entries(defs ?? {}).map(([n, d]) => [n, { description: d.description, args: d.args ?? {} }]));
      return { commands: list(definition?.commands), reflexes: list(definition?.reflexes) };
    },

    command({ id, command: name, args, source, timeout }) {
      let body: (ctx: PlaytestContext) => unknown;
      let origin: Origin;
      try {
        if (source !== undefined) {
          const fn = new AsyncFunction("ctx", "args", source);
          body = (ctx) => fn(ctx, args ?? {});
          origin = "sent";
        } else {
          const cmd = named(definition?.commands, name!) ?? named(BUILT_INS, name!);
          if (!cmd) {
            const names = [...Object.keys(definition?.commands ?? {}), ...Object.keys(BUILT_INS)];
            throw new Error(`there's no command ${name}; the commands are ${names.join(", ")}`);
          }
          const checked = checkArgs(name!, cmd.args, args);
          body = (ctx) => cmd.run(ctx, checked as never);
          origin = named(definition?.commands, name!) ? "module" : "built-in";
        }
      } catch (e) {
        send({ type: "command-end", id, command: name ?? "sent code", error: message(e) });
        return;
      }
      if (command) finishCommand({ aborted: "a new command replaced it" });
      const run = newRun(name ?? "sent code", "command", origin);
      command = { run, id };
      report();
      const timer = setTimeout(() => command?.run === run && finishCommand({ timedOut: true, error: `timed out after ${timeout / 1000} s` }), timeout);
      run.cleanups.add(() => clearTimeout(timer));
      // On a later task, so the runner's call returns before code that never yields can freeze the page.
      new Promise((r) => setTimeout(r, 0))
        .then(() => body(ctxFor(run)))
        .then(
          (result) => {
            if (command?.run !== run) return;
            let json: unknown;
            try {
              json = result === undefined ? null : JSON.parse(JSON.stringify(result));
            } catch (e) {
              return finishCommand({ error: `the command's result can't be sent as JSON: ${message(e)}` });
            }
            finishCommand({ result: json });
          },
          (e) => command?.run === run && finishCommand(e instanceof StopError ? { aborted: e.message } : { error: message(e), stack: stack(e) }),
        );
    },

    async reflex({ name, args, source }) {
      let body: (ctx: PlaytestContext) => unknown;
      let origin: Origin;
      if (source !== undefined) {
        const fn = new AsyncFunction("ctx", "args", source);
        body = (ctx) => fn(ctx, args ?? {});
        origin = "sent";
      } else {
        const def = named(definition?.reflexes, name);
        if (!def) throw new Error(`the module has no reflex ${name}; its reflexes are ${Object.keys(definition?.reflexes ?? {}).join(", ") || "none"}`);
        const checked = checkArgs(name, def.args, args);
        body = (ctx) => def.start(ctx, checked as never);
        origin = "module";
      }
      const old = reflexes.get(name);
      if (old) stopReflex(old, { stopped: "a new reflex with its name replaced it" });
      const run = newRun(name, "reflex", origin);
      reflexes.set(name, run);
      report();
      // A reflex whose start throws at once fails the tool call; one that throws later is an event.
      let started = false;
      const settled = Promise.resolve()
        .then(() => body(ctxFor(run)))
        .catch((e) => {
          if (e instanceof StopError) return;
          if (started) return fail(run, e);
          stopReflex(run, { error: message(e) });
          throw e;
        });
      await Promise.race([settled, new Promise((r) => setTimeout(r, 0))]);
      started = true;
    },

    reflexOff(name) {
      const runs = name === undefined ? [...reflexes.values()] : [reflexes.get(name)].filter((r): r is Run => r !== undefined);
      if (name !== undefined && runs.length === 0) throw new Error(`there's no reflex ${name} running; the running reflexes are ${[...reflexes.keys()].join(", ") || "none"}`);
      for (const r of runs) stopReflex(r, { stopped: "turned off" });
      return runs.map((r) => r.name);
    },

    micOff,

    sayRoute() {
      const hasChat = Boolean(definition?.chat);
      const joinedVoice = hook.voices.length > 0;
      return { chat: hasChat && (definition!.chatAlways === true || !joinedVoice), micOff: micOff(), joinedVoice, hasChat };
    },

    async chat(text) {
      if (!definition?.chat) throw new Error("the playtest module has no chat hook");
      const run = newRun("chat", "chat", "module");
      chats.add(run);
      try {
        await definition.chat(ctxFor(run), text);
      } finally {
        chats.delete(run);
        end(run, "it ended");
      }
    },

    endChat(reason) {
      for (const r of [...chats]) end(r, reason);
    },

    async speak({ pcm, rate, agent }) {
      if (!agent) while (playing?.agent) await playing.done;
      const why = micOff();
      if (why) return { spoken: false, reason: why };
      const mic = hook.mic!;
      const bytes = Uint8Array.from(atob(pcm), (c) => c.charCodeAt(0));
      const ints = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
      const buffer = mic.ctx.createBuffer(1, ints.length, rate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < ints.length; i++) data[i] = ints[i]! / 32768;
      if (playing) {
        playing.cut = true;
        playing.source.stop();
      }
      const source = mic.ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(mic.gain);
      const line = { source, agent, cut: false, done: new Promise<void>((resolve) => (source.onended = () => resolve())) };
      playing = line;
      if (mic.ctx.state === "suspended") await mic.ctx.resume().catch(() => {});
      source.start();
      await line.done;
      if (playing === line) playing = undefined;
      return line.cut ? { spoken: true, cut: true } : { spoken: true };
    },

    state() {
      const room = liveRooms().at(-1);
      return {
        connection: room ? { room: room.id, player: room.player, readyState: room.readyState, generation: room.generation } : null,
        command: command ? { name: command.run.name, from: command.run.origin } : null,
        reflexes: [...reflexes.values()].map((r) => ({ name: r.name, from: r.origin })),
        screenWatches: [...screens].map((s) => ({ from: s.from, every: s.every, share: s.share, interval: s.interval ?? null })),
        claim: claim ? claim.owner.name : null,
        voice: hook.voices.length > 0 ? { server: Boolean(room?.voice), hearing: [...ears.keys()], microphone: micOff() ?? "on" } : null,
      };
    },

    async overlay({ labels, grid }) {
      runtime.removeOverlay();
      const canvas = document.createElement("canvas");
      canvas.width = innerWidth;
      canvas.height = innerHeight;
      canvas.style.cssText = "position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483647";
      const c = canvas.getContext("2d")!;
      c.font = "11px monospace";
      c.textBaseline = "top";
      const tag = (x: number, y: number, text: string, colour: string) => {
        const w = c.measureText(text).width + 6;
        c.fillStyle = "rgba(0,0,0,0.7)";
        c.fillRect(x, y, w, 14);
        c.fillStyle = colour;
        c.fillText(text, x + 3, y + 2);
      };
      if (grid) {
        for (let x = 0; x <= canvas.width; x += 50) {
          c.strokeStyle = x % 100 === 0 ? "rgba(255,0,255,0.6)" : "rgba(255,0,255,0.25)";
          c.beginPath();
          c.moveTo(x + 0.5, 0);
          c.lineTo(x + 0.5, canvas.height);
          c.stroke();
        }
        for (let y = 0; y <= canvas.height; y += 50) {
          c.strokeStyle = y % 100 === 0 ? "rgba(255,0,255,0.6)" : "rgba(255,0,255,0.25)";
          c.beginPath();
          c.moveTo(0, y + 0.5);
          c.lineTo(canvas.width, y + 0.5);
          c.stroke();
        }
        for (let x = 0; x < canvas.width; x += 100) for (let y = 0; y < canvas.height; y += 100) tag(x + 2, y + 2, `${x},${y}`, "#f0f");
      }
      if (labels) {
        for (const l of runtime.labels()) {
          c.fillStyle = "#ff0";
          c.beginPath();
          c.arc(l.x, l.y, 3, 0, Math.PI * 2);
          c.fill();
          tag(l.x + 5, l.y - 7, l.text, "#ff0");
        }
      }
      document.documentElement.appendChild(canvas);
      overlay = canvas;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    },

    removeOverlay() {
      overlay?.remove();
      overlay = undefined;
    },

    stop(reason) {
      if (command) finishCommand({ aborted: reason });
      for (const r of [...reflexes.values()]) stopReflex(r, { stopped: reason });
      if (eventsRun) end(eventsRun, reason);
      for (const r of [...chats]) end(r, reason);
    },
  };
  Object.defineProperty(globalThis, "__irtPlaytestPage", { value: runtime, configurable: true });
  return runtime;
}
