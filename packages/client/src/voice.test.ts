// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { attenuation, inputLevel, joinVoice, mutedPlayers, speakerVolume, subscriptionChanges } from "./voice.js";

// vi.mock is hoisted above the imports, so what its factory uses must be too.
const { FakeRoom, FakeParticipant, rooms } = vi.hoisted(() => {
  const rooms: FakeRoom[] = [];
  class FakeRoom {
    state = "disconnected";
    permissions: unknown[] = [];
    remoteParticipants = new Map<string, FakeParticipant>();
    /** The microphone as LiveKit has it: on means published. */
    mic = false;
    /** What the browser throws when asked for the microphone, if it refuses. */
    micRefusal: Error | undefined;
    switched: [string, string][] = [];
    static devices: { kind: string; deviceId: string; label: string }[] = [];
    static async getLocalDevices() {
      return FakeRoom.devices;
    }
    async switchActiveDevice(kind: string, id: string) {
      this.switched.push([kind, id]);
      return true;
    }
    emit(event: string, ...args: unknown[]) {
      this.handlers.get(event)?.(...args);
    }
    private connected!: () => void;
    private readonly handlers = new Map<string, (...args: unknown[]) => void>();
    readonly localParticipant = {
      permissions: { canPublish: true } as { canPublish: boolean } | undefined,
      setTrackSubscriptionPermissions: (allowAll: boolean, list: unknown[]) => {
        if (this.state !== "connected") throw new Error("cannot send signal request before connected, type: subscriptionPermission");
        this.permissions.push({ allowAll, list });
      },
      setMicrophoneEnabled: async (on: boolean) => {
        if (on && !this.localParticipant.permissions?.canPublish) throw new Error("failed to publish track, insufficient permissions");
        if (on && this.micRefusal) throw this.micRefusal;
        this.mic = on;
      },
    };
    constructor(readonly options: Record<string, unknown>) {
      rooms.push(this);
    }
    on(event: string, fn: (...args: unknown[]) => void) {
      this.handlers.set(event, fn);
      return this;
    }
    /** The voice server changes this player's permission, as UpdateParticipant does. */
    setCanPublish(canPublish: boolean): void {
      const prev = this.localParticipant.permissions;
      this.localParticipant.permissions = { canPublish };
      // The server unpublishes a player's tracks when it takes the permission away.
      if (!canPublish) this.mic = false;
      this.handlers.get("participantPermissionsChanged")?.(prev, this.localParticipant);
    }
    connect(): Promise<void> {
      return new Promise((done) => {
        this.connected = () => {
          this.state = "connected";
          done();
        };
      });
    }
    finishConnecting(): void {
      this.connected();
    }
    async disconnect(): Promise<void> {}
  }
  /** A remote player with one microphone publication, whose subscription the test reads. */
  class FakeParticipant {
    readonly audioTrackPublications = new Map<string, { isDesired: boolean; isMuted: boolean; setSubscribed(on: boolean): void }>();
    constructor(readonly identity: string) {
      const pub = {
        isDesired: false,
        isMuted: false,
        setSubscribed: (on: boolean) => {
          pub.isDesired = on;
        },
      };
      this.audioTrackPublications.set("mic", pub);
    }
    get subscribed(): boolean {
      return this.audioTrackPublications.get("mic")!.isDesired;
    }
  }
  return { FakeRoom, FakeParticipant, rooms };
});

vi.mock("livekit-client", () => ({
  ConnectionState: { Connected: "connected" },
  DisconnectReason: {},
  Room: FakeRoom,
  // Each event is named by its key, as LiveKit's are by a string.
  RoomEvent: new Proxy({}, { get: (_, key) => (key === "ParticipantPermissionsChanged" ? "participantPermissionsChanged" : String(key)) }),
  Track: { Kind: { Audio: "audio" }, Source: { Microphone: "microphone" } },
}));

/**
 * Web Audio as voice uses it, with the gains, panners and contexts it makes for the test to read.
 * A context starts in `state` and runs once resumed while `allowed` is set, as after a gesture.
 */
function stubWebAudio(state: AudioContextState = "running") {
  const param = () => ({ value: 0 });
  const node = () => ({ connect: (next: unknown) => next, disconnect() {} });
  const gains: { gain: { value: number } }[] = [];
  const panners: Record<string, { value: number }>[] = [];
  const contexts: (EventTarget & { state: AudioContextState; allowed: boolean })[] = [];
  vi.stubGlobal("MediaStream", class {});
  vi.stubGlobal(
    "PannerNode",
    class {
      positionX = param();
      positionY = param();
      positionZ = param();
      connect = (next: unknown) => next;
      disconnect() {}
      constructor() {
        panners.push(this as never);
      }
    },
  );
  vi.stubGlobal(
    "AudioContext",
    class extends EventTarget {
      state = state;
      allowed = false;
      listener = { positionX: param(), positionY: param(), positionZ: param() };
      createMediaStreamDestination = () => ({ stream: null });
      createMediaStreamSource = node;
      createGain = () => {
        const gain = { ...node(), gain: param() };
        gains.push(gain);
        return gain;
      };
      constructor() {
        super();
        contexts.push(this);
      }
      async resume() {
        if (!this.allowed || this.state === "running") return;
        this.state = "running";
        this.dispatchEvent(new Event("statechange"));
      }
      async close() {}
    },
  );
  return { gains, panners, contexts };
}

function roomClient(project = "p1") {
  const client = Object.assign(new EventTarget(), {
    voice: { url: "ws://voice", token: "t" },
    peers: { speakers: [], listeners: [] },
    player: "alice",
    project,
    readyState: "open",
    emit: (event: string, detail: unknown) => client.dispatchEvent(new CustomEvent(event, { detail })),
  });
  return client;
}

describe("joining voice", () => {
  afterEach(() => {
    rooms.length = 0;
  });

  it("signals on LiveKit's /rtc path, which the voice server serves", async () => {
    const client = roomClient();
    const voice = joinVoice(client as never, { position: () => undefined });
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    expect(rooms[0]!.options.singlePeerConnection).toBe(false);
    await voice.disconnect();
  });

  it("holds the listeners' track permissions until LiveKit is connected", async () => {
    const client = roomClient();
    const voice = joinVoice(client as never, { position: () => undefined });
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    client.emit("peers", { speakers: [], listeners: ["bob"] });
    expect(rooms[0]!.permissions).toEqual([]);
    rooms[0]!.finishConnecting();
    await vi.waitFor(() => expect(rooms[0]!.permissions).toEqual([{ allowAll: false, list: [{ participantIdentity: "bob", allowAll: true }] }]));
    await voice.disconnect();
  });
});

describe("the microphone under a room's voice mute", () => {
  afterEach(() => {
    rooms.length = 0;
  });

  async function joined(canPublish = true) {
    const voice = joinVoice(roomClient() as never, { position: () => undefined });
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    const lk = rooms[0]!;
    lk.localParticipant.permissions = { canPublish };
    lk.finishConnecting();
    await vi.waitFor(() => expect(voice.livekit).toBe(lk));
    return { voice, lk };
  }

  it("turns the microphone back on when the room unmutes a player who had it on", async () => {
    const { voice, lk } = await joined();
    await voice.enableMic();
    expect(lk.mic).toBe(true);
    lk.setCanPublish(false);
    expect(lk.mic).toBe(false);
    lk.setCanPublish(true);
    await vi.waitFor(() => expect(lk.mic).toBe(true));
    await voice.disconnect();
  });

  it("leaves the microphone off after an unmute when the player muted it", async () => {
    const { voice, lk } = await joined();
    await voice.enableMic();
    lk.setCanPublish(false);
    await voice.setMuted(true);
    lk.setCanPublish(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(lk.mic).toBe(false);
    await voice.setMuted(false);
    expect(lk.mic).toBe(true);
    await voice.disconnect();
  });

  it("waits for the unmute when the player turns the microphone on while muted", async () => {
    const { voice, lk } = await joined(false);
    await voice.enableMic();
    expect(lk.mic).toBe(false);
    lk.setCanPublish(true);
    await vi.waitFor(() => expect(lk.mic).toBe(true));
    await voice.disconnect();
  });

  it("turns a refused microphone off again and reports it, so turning it on retries", async () => {
    const { voice, lk } = await joined();
    const errors: Error[] = [];
    voice.addEventListener("micError", (e) => errors.push(e.detail));
    const refusal = Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
    lk.micRefusal = refusal;
    await expect(voice.enableMic()).rejects.toBe(refusal);
    expect(voice.micOn).toBe(false);
    expect(errors).toEqual([refusal]);
    lk.micRefusal = undefined;
    await voice.enableMic();
    expect([voice.micOn, lk.mic]).toEqual([true, true]);
    await voice.disconnect();
  });

  it("reports a microphone refused on joining, when it was turned on before", async () => {
    const voice = joinVoice(roomClient() as never, { position: () => undefined });
    const errors: Error[] = [];
    voice.addEventListener("micError", (e) => errors.push(e.detail));
    await voice.enableMic();
    expect(voice.micOn).toBe(true);
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    const lk = rooms[0]!;
    lk.micRefusal = Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
    lk.finishConnecting();
    await vi.waitFor(() => expect(errors).toEqual([lk.micRefusal]));
    expect(voice.micOn).toBe(false);
    await voice.disconnect();
  });

  it("leaves a microphone the player never turned on off after an unmute", async () => {
    const { voice, lk } = await joined(false);
    lk.setCanPublish(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(lk.mic).toBe(false);
    await voice.disconnect();
  });
});

describe("voice", () => {
  it("attenuates speakers linearly to silence at the range", () => {
    expect([0, 5, 10, 30].map((d) => attenuation(d, 20))).toEqual([1, 0.75, 0.5, 0]);
  });

  it("subscribes only to the room's speakers and drops everyone else", () => {
    const changes = subscriptionChanges(new Set(["bob"]), [
      { identity: "bob", audio: [{ subscribed: false }] },
      { identity: "carol", audio: [{ subscribed: true }] },
      { identity: "dave", audio: [{ subscribed: false }] },
    ]);
    expect(changes).toEqual([
      { identity: "bob", subscribe: true },
      { identity: "carol", subscribe: false },
    ]);
  });

  it("plays every speaker at full volume without position", () => {
    expect(speakerVolume({}, "alice", "bob")).toBe(1);
  });

  it("attenuates by distance with position, and mutes a speaker it can't place", () => {
    const at: Record<string, { x: number; y: number }> = { alice: { x: 0, y: 0 }, bob: { x: 5, y: 0 } };
    const opts = { position: (p: string) => at[p], range: 10 };
    expect(speakerVolume(opts, "alice", "bob")).toBe(0.5);
    expect(speakerVolume(opts, "alice", "carol")).toBe(0);
  });

  it("counts players with no microphone track or only muted ones as muted", () => {
    const muted = mutedPlayers([
      { identity: "bob", audio: [{ muted: false }] },
      { identity: "carol", audio: [{ muted: true }] },
      { identity: "dave", audio: [] },
    ]);
    expect([...muted].sort()).toEqual(["carol", "dave"]);
  });
});

describe("local volume and blocking", () => {
  afterEach(() => {
    rooms.length = 0;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  async function joined(project = "p1", opts = {}) {
    const client = roomClient(project);
    const voice = joinVoice(client as never, opts);
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    const lk = rooms[0]!;
    lk.finishConnecting();
    await vi.waitFor(() => expect(voice.livekit).toBe(lk));
    return { client, voice, lk };
  }

  it("keeps a blocked player's subscription dropped through peers and participant events", async () => {
    const { client, voice, lk } = await joined();
    const bob = new FakeParticipant("bob");
    lk.remoteParticipants.set("bob", bob);
    client.emit("peers", { speakers: ["bob"], listeners: [] });
    expect(bob.subscribed).toBe(true);
    voice.setBlocked("bob", true);
    expect(bob.subscribed).toBe(false);
    client.emit("peers", { speakers: ["bob"], listeners: [] });
    lk.emit("ParticipantConnected");
    lk.emit("TrackPublished");
    expect(bob.subscribed).toBe(false);
    voice.setBlocked("bob", false);
    expect(bob.subscribed).toBe(true);
    await voice.disconnect();
  });

  it("follows who is on the voice server, whether heard or not, and empties when voice drops", async () => {
    const { voice, lk } = await joined();
    const seen: string[][] = [];
    voice.addEventListener("participants", (e) => seen.push([...e.detail]));
    lk.remoteParticipants.set("bob", new FakeParticipant("bob"));
    lk.emit("ParticipantConnected");
    lk.remoteParticipants.set("carol", new FakeParticipant("carol"));
    lk.emit("ParticipantConnected");
    lk.emit("TrackMuted");
    lk.remoteParticipants.delete("bob");
    lk.emit("ParticipantDisconnected");
    expect([...voice.participants]).toEqual(["carol"]);
    lk.emit("Disconnected");
    expect(voice.participants.size).toBe(0);
    expect(seen).toEqual([["bob"], ["bob", "carol"], ["carol"], []]);
    await voice.disconnect();
  });

  it("remembers volumes and blocks per project", async () => {
    const first = await joined("p1");
    first.voice.setBlocked("bob", true);
    first.voice.setVolume("carol", 0.3);
    await first.voice.disconnect();
    rooms.length = 0;
    const same = await joined("p1");
    expect([...same.voice.blocked]).toEqual(["bob"]);
    expect(same.voice.volume("carol")).toBe(0.3);
    expect(same.voice.volume("dave")).toBe(1);
    await same.voice.disconnect();
    rooms.length = 0;
    const other = await joined("p2");
    expect(other.voice.blocked.size).toBe(0);
    expect(other.voice.volume("carol")).toBe(1);
    await other.voice.disconnect();
  });

  it("works for the page alone when storage is blocked", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("SecurityError");
      },
    });
    const { voice } = await joined();
    voice.setVolume("bob", 0.5);
    expect(voice.volume("bob")).toBe(0.5);
    await voice.disconnect();
  });

  it("multiplies the local volume into the distance attenuation on the speaker's gain, as iOS ignores an element's volume", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    const { gains } = stubWebAudio();
    const at: Record<string, { x: number; y: number }> = { alice: { x: 0, y: 0 }, bob: { x: 5, y: 0 } };
    const { voice, lk } = await joined("p1", { position: (p: string) => at[p], range: 10 });
    const element = document.createElement("audio");
    lk.emit("TrackSubscribed", { kind: "audio", attach: () => element, mediaStreamTrack: {} }, {}, { identity: "bob" });
    expect(element.muted).toBe(true);
    expect(gains[0]!.gain.value).toBe(0.5);
    voice.setVolume("bob", 0.5);
    expect(gains[0]!.gain.value).toBe(0.25);
    at.bob = { x: 20, y: 0 };
    voice.setVolume("bob", 2);
    expect(voice.volume("bob")).toBe(1);
    expect(gains[0]!.gain.value).toBe(0);
    await voice.disconnect();
  });

  it("keeps a volume only when asked, as when a slider is let go", async () => {
    const { voice } = await joined();
    voice.setVolume("bob", 0.4, false);
    expect(voice.volume("bob")).toBe(0.4);
    expect(localStorage.getItem("irt.voice.p1")).toBeNull();
    voice.setVolume("bob", 0.4);
    expect(JSON.parse(localStorage.getItem("irt.voice.p1")!).volumes).toEqual({ bob: 0.4 });
    await voice.disconnect();
  });

  it("sets the local volume on the speaker's gain with spatial audio, and its position on the panner", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    const { gains, panners } = stubWebAudio();
    const at: Record<string, { x: number; y: number }> = { alice: { x: 0, y: 0 }, bob: { x: 5, y: 2 } };
    const { voice, lk } = await joined("p1", { spatial: true, position: (p: string) => at[p], range: 10 });
    const element = document.createElement("audio");
    lk.emit("TrackSubscribed", { kind: "audio", attach: () => element, mediaStreamTrack: {} }, {}, { identity: "bob" });
    expect(element.muted).toBe(true);
    expect(gains[0]!.gain.value).toBe(1);
    expect([panners[0]!.positionX!.value, panners[0]!.positionY!.value]).toEqual([5, 2]);
    voice.setVolume("bob", 0.3);
    expect(gains[0]!.gain.value).toBe(0.3);
    delete at.bob;
    voice.setVolume("bob", 0.3);
    expect(gains[0]!.gain.value).toBe(0);
    await voice.disconnect();
  });
});

describe("audio the browser blocks until a gesture", () => {
  afterEach(() => {
    rooms.length = 0;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function hearingBob() {
    const voice = joinVoice(roomClient() as never);
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    const lk = rooms[0]!;
    lk.finishConnecting();
    await vi.waitFor(() => expect(voice.livekit).toBe(lk));
    const seen: boolean[] = [];
    voice.addEventListener("canPlayAudio", (e) => seen.push(e.detail));
    lk.emit("TrackSubscribed", { kind: "audio", attach: (e: HTMLAudioElement) => e, mediaStreamTrack: {} }, {}, { identity: "bob" });
    return { voice, seen };
  }

  it("reports a refused play and plays every element again on the next gesture", async () => {
    stubWebAudio();
    let allowed = false;
    const played: HTMLMediaElement[] = [];
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
      // Browsers let a muted element play without a gesture.
      if (!allowed && !this.muted) return Promise.reject(new DOMException("play() needs a gesture", "NotAllowedError"));
      played.push(this);
      return Promise.resolve();
    });
    const { voice, seen } = await hearingBob();
    await vi.waitFor(() => expect(voice.canPlayAudio).toBe(false));
    played.length = 0;
    allowed = true;
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    await vi.waitFor(() => expect(voice.canPlayAudio).toBe(true));
    expect(played.map((e) => e.muted).sort()).toEqual([false, true]);
    expect(seen).toEqual([false, true]);
    await voice.disconnect();
  });

  it("reports a suspended context and resumes it on the next gesture", async () => {
    const { contexts } = stubWebAudio("suspended");
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    const { voice, seen } = await hearingBob();
    await vi.waitFor(() => expect(voice.canPlayAudio).toBe(false));
    contexts[0]!.allowed = true;
    document.body.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true }));
    await vi.waitFor(() => expect(voice.canPlayAudio).toBe(true));
    expect(seen).toEqual([false, true]);
    await voice.disconnect();
  });

  it("can play audio while the browser allows it", async () => {
    stubWebAudio();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    const { voice, seen } = await hearingBob();
    await new Promise((r) => setTimeout(r, 20));
    expect([voice.canPlayAudio, seen]).toEqual([true, []]);
    await voice.disconnect();
  });
});

describe("devices and push-to-talk", () => {
  afterEach(() => {
    rooms.length = 0;
  });

  it("joins with the chosen microphone and switches it once joined", async () => {
    const voice = joinVoice(roomClient() as never);
    await voice.setInput("mic-2");
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    const lk = rooms[0]!;
    lk.finishConnecting();
    await vi.waitFor(() => expect(voice.livekit).toBe(lk));
    expect(voice.input).toBe("mic-2");
    await voice.setInput("mic-3");
    expect(lk.switched).toEqual([["audioinput", "mic-3"]]);
    await voice.disconnect();
  });

  it("lists microphones, and speakers only where the browser can choose them", async () => {
    FakeRoom.devices = [
      { kind: "audioinput", deviceId: "mic-1", label: "Headset" },
      { kind: "audiooutput", deviceId: "out-1", label: "Speakers" },
      { kind: "videoinput", deviceId: "cam-1", label: "Camera" },
    ];
    const voice = joinVoice(roomClient() as never);
    expect(voice.canSetOutput).toBe(false);
    expect(await voice.devices()).toEqual({ inputs: [{ id: "mic-1", label: "Headset" }], outputs: [] });
    await expect(voice.setOutput("out-1")).rejects.toThrow();
    await voice.disconnect();
  });

  it("sends the microphone under push-to-talk only while talking", async () => {
    const voice = joinVoice(roomClient() as never);
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    const lk = rooms[0]!;
    lk.finishConnecting();
    await vi.waitFor(() => expect(voice.livekit).toBe(lk));
    await voice.enableMic();
    expect(lk.mic).toBe(true);
    await voice.setPushToTalk(true);
    expect(lk.mic).toBe(false);
    await voice.talk(true);
    expect(lk.mic).toBe(true);
    await voice.talk(false);
    expect(lk.mic).toBe(false);
    await voice.setPushToTalk(false);
    expect(lk.mic).toBe(true);
    expect(voice.micOn).toBe(true);
    await voice.disconnect();
  });

  it("reads the input level from silence to full scale", () => {
    expect(inputLevel(new Float32Array(64))).toBe(0);
    expect(inputLevel(new Float32Array(64).fill(1))).toBe(1);
    expect(inputLevel(new Float32Array(64).fill(10 ** (-30 / 20)))).toBeCloseTo(0.5);
    expect(inputLevel(new Float32Array(64).fill(1e-5))).toBe(0);
  });
});

describe("in a page the playtest runner opened", () => {
  afterEach(() => {
    rooms.length = 0;
    delete (globalThis as { __irtPlaytest?: unknown }).__irtPlaytest;
    vi.unstubAllGlobals();
  });

  it("hands the runner the Voice and each speaker's audio as it's subscribed and unsubscribed", async () => {
    const voices: unknown[] = [];
    const taps: [string, unknown][] = [];
    (globalThis as { __irtPlaytest?: unknown }).__irtPlaytest = {
      expose() {},
      room() {},
      voice: (v: unknown) => voices.push(v),
      speaker: (player: string, track: unknown) => taps.push([player, track]),
    };
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    stubWebAudio();
    const voice = joinVoice(roomClient() as never, {});
    expect(voices).toEqual([voice]);
    await vi.waitFor(() => expect(rooms).toHaveLength(1));
    const mediaStreamTrack = { id: "bob's microphone" };
    const track = { kind: "audio", mediaStreamTrack, attach: () => document.createElement("audio") };
    rooms[0]!.emit("TrackSubscribed", track, {}, { identity: "bob" });
    rooms[0]!.emit("TrackUnsubscribed", track, {}, { identity: "bob" });
    expect(taps).toEqual([
      ["bob", mediaStreamTrack],
      ["bob", null],
    ]);
    await voice.disconnect();
  });
});
