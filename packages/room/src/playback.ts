import { CLIENT_MESSAGE_TYPES, DEFAULT_ROOM_TYPE, decodeClient, encodeClient, type Kind, PROTOCOL_VERSION, SERVER_MESSAGE_TYPES } from "@irtio/protocol";
import type { ClientHandle, LocalParent, RoomPath } from "./local.js";

/**
 * What one player's client sent its room, from a saved state on, as the dev panel records it:
 * each message's bytes, base64, at its time in milliseconds from the start.
 */
export interface InputRecording {
  id: string;
  /** When it was recorded, in milliseconds since the epoch. */
  at: number;
  player: string;
  /** The room's tick when recording started, which playback moves the inputs' ticks from. */
  startTick: number;
  /** The saved state taken as recording started. */
  save: string | null;
  duration: number;
  frames: { t: number; data: string }[];
}

/** The messages a recording keeps: what a player does, not a connection's housekeeping. */
export const RECORDED_TYPES: ReadonlySet<number> = new Set([
  CLIENT_MESSAGE_TYPES.message,
  CLIENT_MESSAGE_TYPES.unreliable,
  CLIENT_MESSAGE_TYPES.input,
  CLIENT_MESSAGE_TYPES.write,
  CLIENT_MESSAGE_TYPES.call,
  CLIENT_MESSAGE_TYPES.typedInput,
]);

interface Playing {
  recording: string;
  started: number;
  duration: number;
  timers: ReturnType<typeof setTimeout>[];
  handle: ClientHandle | undefined;
  /** Why it ended early, when it did. */
  ended?: string;
}

/**
 * Plays recordings in `irt dev`: each as a connection of the recorded player that sends the
 * recorded messages at their times, with inputs and view ticks moved to the room's tick, so the
 * page that recorded needn't be open or in front. One a room at a time.
 */
export class Playbacks {
  private readonly playing = new Map<string, Playing>();
  private readonly ended = new Map<string, string>();

  constructor(private readonly parent: LocalParent) {}

  /** The room's playback, or why the last one ended early. */
  status(room: RoomPath): { recording: string; elapsed: number; duration: number } | { ended: string | null } {
    const p = this.playing.get(key(room));
    if (!p) return { ended: this.ended.get(key(room)) ?? null };
    return { recording: p.recording, elapsed: Date.now() - p.started, duration: p.duration };
  }

  /** Connects as the recording's player and plays it; resolves once the room has welcomed it. */
  play(room: RoomPath, recording: InputRecording): Promise<void> {
    this.stop(room);
    this.ended.delete(key(room));
    const type = this.parent.roomType(room.project, room.room) ?? DEFAULT_ROOM_TYPE;
    const schema = this.parent.schemaOf(type);
    const p: Playing = { recording: recording.id, started: Date.now(), duration: recording.duration, timers: [], handle: undefined };
    this.playing.set(key(room), p);
    return new Promise<void>((resolve, reject) => {
      let welcomed = false;
      const end = (why?: string) => {
        for (const t of p.timers) clearTimeout(t);
        if (this.playing.get(key(room)) === p) this.playing.delete(key(room));
        if (why) this.ended.set(key(room), why);
      };
      p.handle = this.parent.accept(
        {
          send: (data) => {
            if (welcomed || data[0] !== SERVER_MESSAGE_TYPES.welcome) return;
            welcomed = true;
            p.started = Date.now();
            const tick = this.parent.runningRooms().find((r) => r.project === room.project && r.id === room.room)?.tick ?? 0;
            const delta = recording.startTick > 0 ? tick - recording.startTick : 0;
            for (const f of recording.frames) {
              p.timers.push(setTimeout(() => p.handle?.message(rebase(Buffer.from(f.data, "base64"), delta, schema.input)), f.t));
            }
            p.timers.push(
              setTimeout(() => {
                end();
                p.handle?.closed(1000);
              }, recording.duration + 500),
            );
            resolve();
          },
          close: (code, reason) => {
            end(`the room closed its connection with ${code}${reason ? `: ${reason}` : ""}`);
            if (!welcomed) reject(new Error(`the room refused the playback's connection with ${code}${reason ? `: ${reason}` : ""}`));
          },
        },
        room,
      );
      p.handle.message(
        encodeClient({
          type: "hello",
          version: PROTOCOL_VERSION,
          project: room.project,
          room: room.room,
          token: this.parent.token(room.project, recording.player),
          schemaHash: schema.hash,
          roomType: type === DEFAULT_ROOM_TYPE ? undefined : type,
        }),
      );
    });
  }

  /** Stops the room's playback, closing its connection as a client that leaves does. */
  stop(room: RoomPath): boolean {
    const p = this.playing.get(key(room));
    if (!p) return false;
    for (const t of p.timers) clearTimeout(t);
    this.playing.delete(key(room));
    p.handle?.closed(1000);
    return true;
  }

  close(): void {
    for (const p of this.playing.values()) for (const t of p.timers) clearTimeout(t);
    this.playing.clear();
  }
}

function key(room: RoomPath): string {
  return `${room.project}/${room.room}`;
}

/** Moves a message's input ticks and view tick on by `delta`, so the room takes them as current. */
function rebase(bytes: Uint8Array, delta: number, input: Kind | undefined): Uint8Array {
  if (delta === 0 || bytes[0] === CLIENT_MESSAGE_TYPES.write) return bytes;
  const m = decodeClient(bytes, input);
  if (m.type === "input" || m.type === "typedInput") {
    for (const i of m.inputs) {
      i.tick += delta;
      i.view = Math.max(0, i.view + delta);
    }
  } else if ((m.type === "message" || m.type === "unreliable" || m.type === "call") && m.view !== undefined) {
    m.view = Math.max(0, m.view + delta);
  } else return bytes;
  return encodeClient(m, input);
}
