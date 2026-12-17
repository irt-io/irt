import {
  ConnectionState,
  DisconnectReason,
  Room as LiveKitRoom,
  type Participant,
  type RemoteParticipant,
  type RemoteTrack,
  RoomEvent,
  Track,
} from "livekit-client";
import type { RoomClient, VoicePeers } from "./client.js";
import { TypedEventTarget } from "./events.js";
import { registerVoice, tapSpeaker } from "./playtest.js";

export interface Position {
  x: number;
  y: number;
  z?: number;
}

export interface VoiceOptions {
  /**
   * Where a player is, for volume and panning; undefined mutes that speaker. Without it every
   * speaker plays at full volume, unpanned, as on a call.
   */
  position?(player: string): Position | undefined;
  /** Pans speakers in 3D. Default false: speakers are only attenuated by distance. */
  spatial?: boolean;
  /** The distance at which a speaker falls silent. Default 20. */
  range?: number;
}

const DEFAULT_RANGE = 20;
const UPDATE_MS = 100;

/** Volume from 1 at distance 0 to 0 at `range`, linearly. */
export function attenuation(distance: number, range: number): number {
  return Math.min(1, Math.max(0, 1 - distance / range));
}

function distance(a: Position, b: Position): number {
  return Math.hypot(a.x - b.x, a.y - b.y, (a.z ?? 0) - (b.z ?? 0));
}

/** The volume, from 0 to 1, at which `listener` hears `speaker` without spatial audio. */
export function speakerVolume(opts: VoiceOptions, listener: string, speaker: string): number {
  if (!opts.position) return 1;
  const me = opts.position(listener);
  const at = opts.position(speaker);
  return me && at ? attenuation(distance(me, at), opts.range ?? DEFAULT_RANGE) : 0;
}

/** The players among `participants` sending no audio: no microphone track, or only muted ones. */
export function mutedPlayers(participants: Iterable<{ identity: string; audio: Iterable<{ muted: boolean }> }>): Set<string> {
  const out = new Set<string>();
  for (const p of participants) if ([...p.audio].every((pub) => pub.muted)) out.add(p.identity);
  return out;
}

/** The input level from 0 to 1 of one analyser frame of samples, from -60 dB of RMS to 0 dB. */
export function inputLevel(samples: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i]! * samples[i]!;
  const rms = Math.sqrt(sum / Math.max(1, samples.length));
  return rms > 0 ? Math.min(1, Math.max(0, 1 + (20 * Math.log10(rms)) / 60)) : 0;
}

/** The audio publications to subscribe to or drop so that only `speakers` are heard. */
export function subscriptionChanges(
  speakers: ReadonlySet<string>,
  participants: Iterable<{ identity: string; audio: Iterable<{ subscribed: boolean }> }>,
): { identity: string; subscribe: boolean }[] {
  const out: { identity: string; subscribe: boolean }[] = [];
  for (const p of participants) {
    const want = speakers.has(p.identity);
    for (const pub of p.audio) if (pub.subscribed !== want) out.push({ identity: p.identity, subscribe: want });
  }
  return out;
}

interface Playing {
  element: HTMLMediaElement;
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  panner?: PannerNode;
}

interface Graph {
  ctx: AudioContext;
  dest: MediaStreamAudioDestinationNode;
  element: HTMLAudioElement;
  started: boolean;
}

/** The local settings kept per project: volumes other than 1 and blocked players, by player ID. */
interface Kept {
  volumes: Record<string, number>;
  blocked: string[];
}

function storage(): Storage | undefined {
  // Reading localStorage throws where site data is blocked.
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

function loadKept(key: string): { volumes: Map<string, number>; blocked: Set<string> } {
  const volumes = new Map<string, number>();
  const blocked = new Set<string>();
  try {
    const kept = JSON.parse(storage()?.getItem(key) ?? "null") as Partial<Kept> | null;
    for (const [id, v] of Object.entries(kept?.volumes ?? {})) if (typeof v === "number" && v >= 0 && v < 1) volumes.set(id, v);
    for (const id of kept?.blocked ?? []) if (typeof id === "string") blocked.add(id);
  } catch {
    // A value another version wrote, or none readable; start from the defaults.
  }
  return { volumes, blocked };
}

/** A microphone or speaker the browser offers; `label` is empty until the page has microphone permission. */
export interface VoiceDevice {
  id: string;
  label: string;
}

/** The events voice fires, by type, for `addEventListener`. */
export interface VoiceEventMap {
  /** `participants` changed; the new set is in `detail`. */
  participants: CustomEvent<ReadonlySet<string>>;
  /** `speaking` changed; the new set is in `detail`. */
  speaking: CustomEvent<ReadonlySet<string>>;
  /** `mutedPlayers` changed; the new set is in `detail`. */
  mutedPlayers: CustomEvent<ReadonlySet<string>>;
  /** The microphone failed to start and was turned off; the error is in `detail`. */
  micError: CustomEvent<Error>;
  /** `canPlayAudio` changed; the new value is in `detail`. */
  canPlayAudio: CustomEvent<boolean>;
}

// The events by which browsers count a user gesture, after which they let a page play audio.
const GESTURES = ["pointerdown", "keydown", "touchend"] as const;

function same(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((x) => b.has(x));
}

/**
 * The room connection's voice: joins the voice server with the router's token, hears only the
 * speakers the room picks, and lets only the room's chosen listeners subscribe to this player's
 * microphone. Follows the room connection through reconnects and ends with it.
 */
export class Voice extends TypedEventTarget<VoiceEventMap> {
  private lk: LiveKitRoom | undefined;
  private participantSet: ReadonlySet<string> = new Set();
  private speakingSet: ReadonlySet<string> = new Set();
  private mutedSet: ReadonlySet<string> = new Set();
  private readonly playing = new Map<string, Playing>();
  private speakers = new Set<string>();
  private listeners: readonly string[] = [];
  private micWanted = false;
  private mutedState = false;
  private ptt = false;
  private talking = false;
  private readonly keptKey: string;
  private readonly volumes: Map<string, number>;
  private readonly blockedSet: Set<string>;
  private inputId: string | undefined;
  private outputId: string | undefined;
  private meter:
    | { ctx: AudioContext; analyser: AnalyserNode; samples: Float32Array<ArrayBuffer>; track?: MediaStreamTrack; source?: MediaStreamAudioSourceNode; resuming?: Promise<void> }
    | undefined;
  private audio: Graph | undefined;
  private playRefused = false;
  private canPlay = true;
  private gestures: AbortController | undefined;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly listening = new AbortController();
  private rejoin: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;
  private closed = false;

  /** @internal */
  constructor(
    private readonly room: RoomClient<any, any>,
    private readonly opts: VoiceOptions,
  ) {
    super();
    this.keptKey = `irt.voice.${room.project}`;
    ({ volumes: this.volumes, blocked: this.blockedSet } = loadKept(this.keptKey));
    const signal = this.listening.signal;
    room.addEventListener("voice", (e) => this.start(e.detail), { signal });
    room.addEventListener("peers", (e) => this.applyPeers(e.detail), { signal });
    room.addEventListener("reconnecting", () => void this.leave(), { signal });
    room.addEventListener("close", () => void this.disconnect(), { signal });
    if (room.voice) this.start(room.voice);
    this.applyPeers(room.peers);
    this.timer = setInterval(() => this.updateVolumes(), UPDATE_MS);
    registerVoice(this);
  }

  /** The LiveKit room while voice is joined, for LiveKit features this class doesn't cover. It is replaced on each reconnect. */
  get livekit(): LiveKitRoom | undefined {
    return this.lk;
  }

  /** The room connection's project URL, by which the player's voice settings are kept. */
  get project(): string {
    return this.room.project;
  }

  /**
   * Whether the browser lets voice play. A browser may block audio in a page until the player
   * clicks, taps or presses a key on it; this is false while it does, from the first speaker,
   * so the page can ask for a tap. Voice plays from that gesture on.
   */
  get canPlayAudio(): boolean {
    return this.canPlay;
  }

  /** Whether this player's microphone is muted by setMuted. */
  get muted(): boolean {
    return this.mutedState;
  }

  /** The other players on the voice server, whether or not this player hears them; empty while voice is down. */
  get participants(): ReadonlySet<string> {
    return this.participantSet;
  }

  /** The players speaking now, this one included, as the voice server detects; empty while voice is down. */
  get speaking(): ReadonlySet<string> {
    return this.speakingSet;
  }

  /**
   * The other players on the voice server sending no audio, muted or with no microphone on.
   * A player not on the voice server is in neither this nor `speaking`.
   */
  get mutedPlayers(): ReadonlySet<string> {
    return this.mutedSet;
  }

  /** Whether the player has the microphone on: enableMic was called and setMuted hasn't muted it. */
  get micOn(): boolean {
    return this.micWanted && !this.mutedState;
  }

  /** The players this player has blocked, kept per project. */
  get blocked(): ReadonlySet<string> {
    return this.blockedSet;
  }

  /** Whether the microphone sends only while `talk(true)`. */
  get pushToTalk(): boolean {
    return this.ptt;
  }

  /**
   * The local microphone's input level from 0 to 1, for a meter read on animation frames; 0 while
   * the microphone isn't sending.
   */
  get level(): number {
    const track = this.lk?.localParticipant.getTrackPublication(Track.Source.Microphone)?.track;
    if (!track || track.isMuted) return 0;
    const meter = this.levelMeter();
    if (meter.track !== track.mediaStreamTrack) {
      meter.source?.disconnect();
      meter.track = track.mediaStreamTrack;
      meter.source = meter.ctx.createMediaStreamSource(new MediaStream([meter.track]));
      meter.source.connect(meter.analyser);
    }
    meter.analyser.getFloatTimeDomainData(meter.samples);
    return inputLevel(meter.samples);
  }

  /** The chosen microphone's device ID; undefined for the browser's default. */
  get input(): string | undefined {
    return this.inputId;
  }

  /** The chosen speaker's device ID; undefined for the browser's default. */
  get output(): string | undefined {
    return this.outputId;
  }

  /** Whether the browser can choose the speaker, which only those with `setSinkId` can. */
  get canSetOutput(): boolean {
    return typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;
  }

  /** This player's volume for `player`, from 0 to 1, multiplied into the room's distance attenuation. Default 1. */
  volume(player: string): number {
    return this.volumes.get(player) ?? 1;
  }

  /** Sets this player's volume for `player`, kept per project unless `keep` is false, as while a slider moves. */
  setVolume(player: string, volume: number, keep = true): void {
    const v = Math.min(1, Math.max(0, volume));
    if (v === 1) this.volumes.delete(player);
    else this.volumes.set(player, v);
    if (keep) this.keep();
    this.updateVolumes();
  }

  /**
   * Blocks or unblocks hearing `player`, kept per project. A blocked player is never subscribed
   * to, whatever the room picks.
   */
  setBlocked(player: string, blocked: boolean): void {
    if (blocked) this.blockedSet.add(player);
    else this.blockedSet.delete(player);
    this.keep();
    this.reconcile();
  }

  /** The microphones and speakers the browser offers; no speakers where `canSetOutput` is false. */
  async devices(): Promise<{ inputs: VoiceDevice[]; outputs: VoiceDevice[] }> {
    const all = await LiveKitRoom.getLocalDevices(undefined, false);
    const of = (kind: MediaDeviceKind) => all.filter((d) => d.kind === kind && d.deviceId).map((d) => ({ id: d.deviceId, label: d.label }));
    return { inputs: of("audioinput"), outputs: this.canSetOutput ? of("audiooutput") : [] };
  }

  async setInput(deviceId: string): Promise<void> {
    this.inputId = deviceId;
    await this.lk?.switchActiveDevice("audioinput", deviceId);
  }

  /** Plays voice through the speaker `deviceId`; throws where `canSetOutput` is false. */
  async setOutput(deviceId: string): Promise<void> {
    if (!this.canSetOutput) throw new Error("this browser can't choose the speaker");
    this.outputId = deviceId;
    await Promise.all([this.lk?.switchActiveDevice("audiooutput", deviceId), this.audio?.element.setSinkId(deviceId)]);
  }

  async setPushToTalk(on: boolean): Promise<void> {
    this.ptt = on;
    this.talking = false;
    await this.applyMic(this.lk);
  }

  /** Sends the microphone while `down` under push-to-talk; the page binds the key. */
  async talk(down: boolean): Promise<void> {
    this.talking = down;
    if (this.ptt) await this.applyMic(this.lk);
  }

  private fire<K extends keyof VoiceEventMap>(type: K, detail: VoiceEventMap[K]["detail"]): void {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  /**
   * Publishes the microphone, asking the browser for permission the first time. While the room
   * mutes this player it publishes once the room unmutes it. Before voice is joined it publishes
   * on joining. A refusal or other failure turns the microphone off again, rejects, and also
   * fires `micError`, as does a failure on a later join.
   */
  async enableMic(): Promise<void> {
    this.micWanted = true;
    this.mutedState = false;
    await this.applyMic(this.lk);
  }

  async setMuted(muted: boolean): Promise<void> {
    this.mutedState = muted;
    await this.applyMic(this.lk);
  }

  /** Leaves the voice server for good. */
  async disconnect(): Promise<void> {
    this.closed = true;
    clearTimeout(this.rejoin);
    clearInterval(this.timer);
    this.listening.abort();
    this.gestures?.abort();
    await this.leave();
    this.audio?.element.remove();
    await this.audio?.ctx.close();
    this.audio = undefined;
    await this.meter?.ctx.close();
    this.meter = undefined;
  }

  private levelMeter() {
    if (!this.meter) {
      const ctx = new AudioContext();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      this.meter = { ctx, analyser, samples: new Float32Array(analyser.fftSize) };
    }
    // A context made before any user gesture starts suspended, and resume() waits for one.
    const meter = this.meter;
    if (meter.ctx.state === "suspended" && !meter.resuming) {
      meter.resuming = meter.ctx
        .resume()
        .catch(() => {})
        .finally(() => delete meter.resuming);
    }
    return this.meter;
  }

  private keep(): void {
    const kept: Kept = { volumes: Object.fromEntries(this.volumes), blocked: [...this.blockedSet] };
    try {
      const store = storage();
      if (kept.blocked.length || this.volumes.size) store?.setItem(this.keptKey, JSON.stringify(kept));
      else store?.removeItem(this.keptKey);
    } catch {
      // Storage is full or blocked; the setting lasts for this page only.
    }
  }

  private hears(player: string): boolean {
    return this.speakers.has(player) && !this.blockedSet.has(player);
  }

  private start(access: { url: string; token: string }): void {
    clearTimeout(this.rejoin);
    this.join(access).then(
      () => (this.failures = 0),
      () => this.retry(),
    );
  }

  /** Joins again after the voice server dropped us, while the room connection still has voice. */
  private retry(): void {
    if (this.closed) return;
    const delay = Math.min(30_000, 1000 * 2 ** this.failures++);
    clearTimeout(this.rejoin);
    this.rejoin = setTimeout(() => {
      if (!this.closed && !this.lk && this.room.readyState === "open" && this.room.voice) this.start(this.room.voice);
    }, delay);
  }

  private async join(access: { url: string; token: string }): Promise<void> {
    await this.leave();
    if (this.closed) return;
    // LiveKit's single peer connection signals on /rtc/v1, which the voice server's version
    // doesn't serve, so the client would log a 404 on every join before falling back to /rtc.
    const lk = new LiveKitRoom({
      adaptiveStream: false,
      dynacast: false,
      singlePeerConnection: false,
      audioCaptureDefaults: this.inputId ? { deviceId: this.inputId } : undefined,
      audioOutput: this.outputId ? { deviceId: this.outputId } : undefined,
    });
    this.lk = lk;
    lk.on(RoomEvent.Disconnected, (reason) => {
      if (this.lk !== lk) return;
      this.lk = undefined;
      for (const id of [...this.playing.keys()]) this.stop(id);
      this.setSpeaking(new Set());
      this.updateParticipants();
      // LiveKit gave up on its own reconnects; a removal or a newer session of this player is final.
      const final = reason === DisconnectReason.PARTICIPANT_REMOVED || reason === DisconnectReason.ROOM_DELETED || reason === DisconnectReason.DUPLICATE_IDENTITY;
      if (!final) this.retry();
    });
    // The voice server takes a room-muted player's microphone off itself; after the unmute it's
    // for this player to publish again.
    lk.on(RoomEvent.ParticipantPermissionsChanged, (prev, p) => {
      // A failure reaches micError.
      if (this.lk === lk && p === lk.localParticipant && !prev?.canPublish && p.permissions?.canPublish) void this.applyMic(lk).catch(() => {});
    });
    lk.on(RoomEvent.Reconnected, () => {
      this.applyPermissions();
      this.reconcile();
      this.updateParticipants();
    });
    const mutes = () => {
      if (this.lk === lk) this.updateParticipants();
    };
    lk.on(RoomEvent.ActiveSpeakersChanged, (speakers: Participant[]) => {
      if (this.lk === lk) this.setSpeaking(new Set(speakers.map((s) => s.identity)));
    })
      .on(RoomEvent.TrackMuted, mutes)
      .on(RoomEvent.TrackUnmuted, mutes)
      .on(RoomEvent.TrackUnpublished, mutes)
      .on(RoomEvent.ParticipantDisconnected, mutes);
    lk.on(RoomEvent.ParticipantConnected, () => {
      this.reconcile();
      mutes();
    })
      .on(RoomEvent.TrackPublished, () => {
        this.reconcile();
        mutes();
      })
      // A subscribe sent before the speaker allowed us is refused; it's sent again once allowed.
      .on(RoomEvent.TrackSubscriptionPermissionChanged, (pub, status, p) => {
        if (status === "allowed" && this.hears(p.identity)) pub.setSubscribed(true);
      })
      .on(RoomEvent.TrackSubscriptionFailed, () => this.reconcile())
      .on(RoomEvent.TrackSubscribed, (track, _pub, p) => this.play(track, p))
      .on(RoomEvent.TrackUnsubscribed, (_track, _pub, p) => this.stop(p.identity));
    try {
      await lk.connect(access.url, access.token, { autoSubscribe: false });
    } catch (e) {
      if (this.lk === lk) this.lk = undefined;
      throw e;
    }
    if (this.lk !== lk) return;
    this.applyPermissions();
    this.reconcile();
    this.updateParticipants();
    // A refused microphone shouldn't fail the join; micError reports it.
    await this.applyMic(lk).catch(() => {});
  }

  /**
   * Publishes the microphone while the player has it on, unmuted and talking under push-to-talk,
   * and the room doesn't mute it.
   */
  private async applyMic(lk: LiveKitRoom | undefined): Promise<void> {
    if (!lk || !this.micWanted) return;
    // livekit-client refuses to publish without the permission.
    const allowed = lk.localParticipant.permissions?.canPublish === true;
    const on = allowed && this.micOn && (!this.ptt || this.talking);
    try {
      await lk.localParticipant.setMicrophoneEnabled(on);
    } catch (e) {
      if (!on) throw e;
      // Left on, the next enableMic would be a no-op and a toggle would mute rather than retry.
      this.micWanted = false;
      const error = e instanceof Error ? e : new Error(String(e));
      this.fire("micError", error);
      throw e;
    }
  }

  private async leave(): Promise<void> {
    const lk = this.lk;
    this.lk = undefined;
    for (const id of [...this.playing.keys()]) this.stop(id);
    this.setSpeaking(new Set());
    this.updateParticipants();
    await lk?.disconnect();
  }

  private setSpeaking(next: ReadonlySet<string>): void {
    if (same(next, this.speakingSet)) return;
    this.speakingSet = next;
    this.fire("speaking", next);
  }

  /** Updates `participants` and `mutedPlayers` from the voice server's remote participants. */
  private updateParticipants(): void {
    const participants = this.lk ? [...this.lk.remoteParticipants.values()] : [];
    const present = new Set(participants.map((p) => p.identity));
    if (!same(present, this.participantSet)) {
      this.participantSet = present;
      this.fire("participants", present);
    }
    const muted = mutedPlayers(participants.map((p) => ({ identity: p.identity, audio: [...p.audioTrackPublications.values()].map((pub) => ({ muted: pub.isMuted })) })));
    if (same(muted, this.mutedSet)) return;
    this.mutedSet = muted;
    this.fire("mutedPlayers", muted);
  }

  private applyPeers(peers: VoicePeers): void {
    this.speakers = new Set(peers.speakers);
    this.listeners = peers.listeners;
    this.applyPermissions();
    this.reconcile();
  }

  private applyPermissions(): void {
    // LiveKit drops them with a console warning until it's connected; join and Reconnected apply them then.
    if (this.lk?.state !== ConnectionState.Connected) return;
    this.lk.localParticipant.setTrackSubscriptionPermissions(
      false,
      this.listeners.map((id) => ({ participantIdentity: id, allowAll: true })),
    );
  }

  private reconcile(): void {
    const lk = this.lk;
    if (!lk) return;
    const participants = [...lk.remoteParticipants.values()];
    const audio = (p: RemoteParticipant) => [...p.audioTrackPublications.values()];
    const changes = subscriptionChanges(
      new Set([...this.speakers].filter((id) => !this.blockedSet.has(id))),
      participants.map((p) => ({ identity: p.identity, audio: audio(p).map((pub) => ({ subscribed: pub.isDesired })) })),
    );
    for (const c of changes) {
      const p = participants.find((x) => x.identity === c.identity);
      for (const pub of p ? audio(p) : []) pub.setSubscribed(c.subscribe);
    }
  }

  private play(track: RemoteTrack, p: RemoteParticipant): void {
    if (track.kind !== Track.Kind.Audio) return;
    this.stop(p.identity);
    tapSpeaker(p.identity, track.mediaStreamTrack);
    // Chrome only feeds a remote stream to Web Audio while a media element plays it, and a
    // detached element doesn't play. It's muted before LiveKit plays it, so that only the gain
    // below sets the speaker's volume: iOS ignores an element's volume.
    const muted = document.createElement("audio");
    muted.muted = true;
    const element = track.attach(muted);
    element.muted = true;
    element.hidden = true;
    document.body.append(element);
    void this.startPlaying(element);
    const { ctx, dest } = this.graph();
    const source = ctx.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
    const gain = ctx.createGain();
    if (!this.opts.spatial || !this.opts.position) {
      source.connect(gain).connect(dest);
      this.playing.set(p.identity, { element, source, gain });
      this.updateVolumes();
      return;
    }
    const panner = new PannerNode(ctx, {
      panningModel: "HRTF",
      distanceModel: "linear",
      refDistance: 1,
      maxDistance: this.opts.range ?? DEFAULT_RANGE,
    });
    source.connect(panner).connect(gain).connect(dest);
    this.playing.set(p.identity, { element, source, gain, panner });
    this.updateVolumes();
  }

  /**
   * The Web Audio graph every speaker plays through. It plays through one `<audio>` element
   * rather than the context's own output, since Chrome's echo cancellation ignores audio played
   * straight from Web Audio.
   */
  private graph(): Graph {
    if (this.audio) return this.audio;
    const ctx = new AudioContext();
    const dest = ctx.createMediaStreamDestination();
    const element = new Audio();
    element.hidden = true;
    if (this.outputId) void element.setSinkId(this.outputId).catch(() => {});
    document.body.append(element);
    element.srcObject = dest.stream;
    const audio = { ctx, dest, element, started: false };
    this.audio = audio;
    ctx.addEventListener("statechange", () => this.checkPlayback());
    // A context made before any user gesture starts suspended, and resume() waits for one.
    void ctx.resume().catch(() => {});
    // The context's state counts only once the element has tried to play, as a context the
    // browser allows may still be starting until then.
    void this.startPlaying(element).then(() => {
      audio.started = true;
      this.checkPlayback();
    });
    return audio;
  }

  private async startPlaying(element: HTMLMediaElement): Promise<void> {
    try {
      await element.play();
    } catch (e) {
      if ((e as { name?: unknown } | undefined)?.name === "NotAllowedError") this.playRefused = true;
    }
    this.checkPlayback();
  }

  private checkPlayback(): void {
    if (this.closed) return;
    const audio = this.audio;
    const can = !this.playRefused && (!audio?.started || audio.ctx.state === "running");
    if (!can) this.awaitGesture();
    if (can === this.canPlay) return;
    this.canPlay = can;
    this.fire("canPlayAudio", can);
  }

  /** Resumes the audio contexts and plays every element again on the player's next gesture. */
  private awaitGesture(): void {
    if (this.gestures) return;
    const gestures = new AbortController();
    this.gestures = gestures;
    const unblock = () => {
      gestures.abort();
      this.gestures = undefined;
      this.playRefused = false;
      // resume() must be called within the gesture's handler.
      void this.audio?.ctx.resume().catch(() => {});
      void this.meter?.ctx.resume().catch(() => {});
      const elements = [...(this.audio ? [this.audio.element] : []), ...[...this.playing.values()].map((p) => p.element)];
      for (const element of elements) void this.startPlaying(element);
    };
    for (const type of GESTURES) document.addEventListener(type, unblock, { capture: true, signal: gestures.signal });
  }

  private stop(identity: string): void {
    const p = this.playing.get(identity);
    if (!p) return;
    this.playing.delete(identity);
    tapSpeaker(identity, null);
    p.source.disconnect();
    p.panner?.disconnect();
    p.gain.disconnect();
    p.element.srcObject = null;
    p.element.remove();
  }

  private updateVolumes(): void {
    const me = this.opts.position?.(this.room.player);
    if (this.audio && me) {
      const l = this.audio.ctx.listener;
      l.positionX.value = me.x;
      l.positionY.value = me.y;
      l.positionZ.value = me.z ?? 0;
    }
    for (const [id, p] of this.playing) {
      if (!p.panner) {
        p.gain.gain.value = speakerVolume(this.opts, this.room.player, id) * this.volume(id);
        continue;
      }
      const at = this.opts.position?.(id);
      // A speaker the game can't place is muted, as it is without spatial audio.
      p.gain.gain.value = this.opts.position && !at ? 0 : this.volume(id);
      if (at) {
        p.panner.positionX.value = at.x;
        p.panner.positionY.value = at.y;
        p.panner.positionZ.value = at.z ?? 0;
      }
    }
  }
}

/** Starts voice for a room connection. Call `enableMic` to speak; the project shows the controls. */
export function joinVoice(room: RoomClient<any, any>, opts: VoiceOptions = {}): Voice {
  return new Voice(room, opts);
}
