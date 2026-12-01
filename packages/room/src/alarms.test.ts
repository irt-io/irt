import { TestClock, testRoom } from "@irtio/testing";
import { describe, expect, it } from "vitest";
import { decodeFrame, encodeFrame, type HostFrame, type ParentFrame, ROOM_HOST_VERSION, type WakeReason } from "./frames.js";
import { RoomHost } from "./host.js";
import { type AlarmInfo, defineRoom, type HookContext, MAX_ALARM_AHEAD, type WakeInfo } from "./index.js";
import { LocalParent } from "./local.js";
import { decodeRoomState, migrate } from "./store.js";

const START = Date.UTC(2026, 10, 7);

/** A room that sets its alarm from a message, `{alarm: ms from now}`, and logs what runs. */
function alarmRoom(log: string[], onAlarm?: (info: AlarmInfo, context: HookContext) => void | Promise<void>) {
  return defineRoom({ tickRate: 20,
    onWake(info: WakeInfo) {
      log.push(`wake ${info.reason} slept=${info.slept}`);
    },
    onMessage(msg, { room }) {
      room.setAlarm(room.now() + (msg as { alarm: number }).alarm);
    },
    onAlarm:
      onAlarm ??
      ((info, { room }) => {
        log.push(`alarm ${info.scheduledAt - START} retry ${info.retry} at ${room.now() - START}`);
      }),
  });
}

describe("alarms", () => {
  it("run onAlarm at their time in an active room, never early, and clear once it returns", async () => {
    const log: string[] = [];
    const room = testRoom(alarmRoom(log), { startAt: START });
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarm: 5000 });
    await room.host.tick();
    const rt = room.host.runtime(room.id)!;
    const at = rt.alarm!;
    await room.host.advance(at - rt.now() - 100);
    expect(log).toEqual([]);
    await room.host.advance(200);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatch(new RegExp(`^alarm ${at - START} retry 0`));
    expect(rt.alarm).toBeUndefined();
    expect(room.stored().alarm).toBeUndefined();
  });

  it("keep the alarm in room state, through a migration too", async () => {
    const log: string[] = [];
    const room = testRoom(alarmRoom(log), { startAt: START });
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarm: 3_600_000 });
    await room.host.tick();
    const at = room.host.runtime(room.id)!.alarm!;
    expect(room.stored().alarm).toBe(at);
    await alice.close();
    await room.hibernate();
    expect(room.stored().alarm).toBe(at);
    expect(migrate({ ...room.stored() }, 2, { 2: (d) => ({ ...d, alarm: undefined }) }).alarm).toBe(at);
  });

  it("wake a hibernated room with the reason alarm, which hibernates again as soon as onAlarm is done", async () => {
    const log: string[] = [];
    const room = testRoom(alarmRoom(log), { startAt: START });
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarm: 10 * 60_000 });
    await room.host.tick();
    await alice.close();
    await room.host.advance(31_000);
    expect(room.status).toBe("hibernated");

    await room.host.advance(10 * 60_000);
    expect(log.slice(0, 2)).toEqual(["wake alarm slept=false", expect.stringMatching(/^alarm /)]);
    await room.host.advance(1000);
    expect(room.status).toBe("hibernated");
    expect(room.stored().alarm).toBeUndefined();
  });

  it("wake a hibernated room at its alarm after the local parent restarts, from its room state", async () => {
    const log: string[] = [];
    const def = alarmRoom(log);
    const room = testRoom(def, { startAt: START });
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarm: 10 * 60_000 });
    await room.host.tick();
    await alice.close();
    await room.host.advance(31_000);
    expect(room.status).toBe("hibernated");

    const clock = new TestClock(room.host.clock.wall());
    const restarted = new LocalParent({ room: def, storage: room.host.storage, signingKeys: ["k"], guestKey: "g", clock });
    await clock.advance(10 * 60_000);
    expect(log.slice(0, 2)).toEqual(["wake alarm slept=false", expect.stringMatching(/^alarm /)]);
    expect(restarted.status("test", room.id), "it hibernates again once onAlarm is done").toBe("hibernated");
  });

  it("keep an idle room up while the alarm is within 2 minutes, and let it hibernate once it has run", async () => {
    const log: string[] = [];
    const room = testRoom(alarmRoom(log), { startAt: START });
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarm: 90_000 });
    await room.host.tick();
    await alice.close();
    await room.host.advance(60_000);
    expect(room.status).toBe("active");
    await room.host.advance(32_000);
    expect(log).toHaveLength(1);
    expect(room.status).toBe("hibernated");
  });

  it("run a throwing onAlarm again after 2, 4, 8 seconds and so on, then drop the alarm", async () => {
    const runs: number[] = [];
    const room = testRoom(
      alarmRoom([], (info, { room: r }) => {
        runs.push(info.retry);
        throw new Error(`alarm failed at ${r.now() - START}`);
      }),
      { startAt: START },
    );
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarm: 0 });
    await room.host.advance(1000);
    expect(runs).toEqual([0]);
    await room.host.advance(2000);
    expect(runs).toEqual([0, 1]);
    await room.host.advance(4000 + 8000 + 16000 + 32000 + 64000);
    expect(runs).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(room.host.runtime(room.id)!.alarm).toBeUndefined();
    await room.host.advance(200_000);
    expect(runs).toHaveLength(7);
  });

  it("keep a new alarm that a throwing onAlarm set, without retrying", async () => {
    const runs: number[] = [];
    const room = testRoom(
      alarmRoom([], (info, { room: r }) => {
        runs.push(info.retry);
        r.setAlarm(r.now() + 60_000);
        throw new Error("after setting a new alarm");
      }),
      { startAt: START },
    );
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarm: 0 });
    await room.host.advance(10_000);
    expect(runs).toEqual([0]);
    expect(room.host.runtime(room.id)!.alarm).toBeGreaterThan(START + 60_000);
  });

  it("clear an alarm that onAlarm set again to its own time once that time had come", async () => {
    const runs: number[] = [];
    const room = testRoom(
      alarmRoom([], (info, { room: r }) => {
        runs.push(info.retry);
        r.setAlarm(info.scheduledAt);
      }),
      { startAt: START },
    );
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarm: 0 });
    await room.host.advance(5000);
    expect(runs).toEqual([0]);
    expect(room.host.runtime(room.id)!.alarm).toBeUndefined();
  });

  it("retry on the schedule a throwing onAlarm that set an alarm already due", async () => {
    const runs: number[] = [];
    const room = testRoom(
      alarmRoom([], (info, { room: r }) => {
        runs.push(info.retry);
        r.setAlarm(r.now() - 1000);
        throw new Error("after setting an alarm in the past");
      }),
      { startAt: START },
    );
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarm: 0 });
    await room.host.advance(1000);
    expect(runs).toEqual([0]);
    await room.host.advance(2000);
    expect(runs).toEqual([0, 1]);
    await room.host.advance(4000 + 8000 + 16000 + 32000 + 64000);
    expect(runs).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(room.host.runtime(room.id)!.alarm).toBeUndefined();
  });

  it("run onAlarm again after a room host crash inside it", async () => {
    let calls = 0;
    const room = testRoom(
      alarmRoom([], () => {
        calls++;
        if (calls === 1) return new Promise<void>(() => {});
      }),
      { startAt: START },
    );
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarm: 0 });
    await room.host.advance(1000);
    expect(calls).toBe(1);
    await room.host.crash();
    await room.host.advance(1000);
    expect(calls).toBe(2);
  });

  it("refuse times that aren't finite or are more than 365 days ahead", async () => {
    const room = testRoom(defineRoom({ tickRate: 20,}), { startAt: START });
    await room.wake();
    const rt = room.host.runtime(room.id)!;
    expect(() => rt.setAlarm(Number.NaN)).toThrow(RangeError);
    expect(() => rt.setAlarm(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => rt.setAlarm("soon" as unknown as number)).toThrow(RangeError);
    expect(() => rt.setAlarm(rt.now() + MAX_ALARM_AHEAD + 1000)).toThrow(RangeError);
    rt.setAlarm(rt.now() + MAX_ALARM_AHEAD);
    expect(rt.alarm).toBe(rt.now() + MAX_ALARM_AHEAD);
    rt.clearAlarm();
    expect(rt.alarm).toBeUndefined();
  });
});

describe("alarms on the room host socket", () => {
  const room = { project: "p", id: "r1", generation: 1 };
  const start = (reason: WakeReason | null, base: Uint8Array = new Uint8Array(0), log: Uint8Array[] = []): ParentFrame & { type: "start-room" } => ({
    type: "start-room",
    room,
    base,
    log,
    joinCode: null,
    maxSpeakers: null,
    meta: null,
    creator: null,
    roomType: null,
    maxPlayers: 8,
    size: "standard",
    reason,
  });

  it("round-trip the alarm frame, the idle reason and the wake reason", () => {
    const frames: (ParentFrame | HostFrame)[] = [
      { type: "alarm", room, at: START + 0.5 },
      { type: "alarm", room, at: 0 },
      { type: "hibernate-request", room },
      { type: "hibernate-request", room, idle: true },
      { ...start("alarm"), handoff: null },
      { ...start("api"), handoff: '{"lobby":"l"}' },
    ];
    expect(frames.map((f) => decodeFrame(encodeFrame(f).subarray(4)))).toEqual(frames);
  });

  /** A room's state after it set an alarm for an hour from START, as a parent holds it. */
  async function storedWithAlarm(): Promise<{ base: Uint8Array; log: Uint8Array[] }> {
    const clock = new TestClock(START);
    const frames: HostFrame[] = [];
    const def = defineRoom({ tickRate: 20, onCreate: ({ room: r }) => r.setAlarm(START + 3_600_000) });
    const host = new RoomHost({ default: def }, (f) => frames.push(f), clock);
    host.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    host.handle(start(null));
    await clock.advance(100);
    host.close();
    const base = frames.findLast((f) => f.type === "store-base");
    if (base?.type !== "store-base") throw new Error("no base");
    return { base: base.base, log: frames.flatMap((f) => (f.type === "store-append" ? [f.batch] : [])) };
  }

  it("on an alarm wake, run onAlarm at once whatever the room's clock says, then ask to hibernate as idle", async () => {
    const { base, log } = await storedWithAlarm();
    expect(decodeRoomState(base, log).alarm).toBe(START + 3_600_000);
    const clock = new TestClock(START + 1000);
    const frames: HostFrame[] = [];
    const ran: string[] = [];
    const def = defineRoom({ tickRate: 20,
      onWake: (info) => void ran.push(`wake ${info.reason}`),
      onAlarm: (info) => void ran.push(`alarm ${info.scheduledAt - START}`),
    });
    const host = new RoomHost({ default: def }, (f) => frames.push(f), clock);
    host.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    host.handle(start("alarm", base, log));
    await clock.advance(100);
    expect(ran).toEqual(["wake alarm", "alarm 3600000"]);
    const types = frames.map((f) => (f.type === "alarm" ? `alarm ${f.at && f.at - START}` : f.type === "hibernate-request" ? `hibernate-request idle=${f.idle}` : f.type));
    expect(types.filter((t) => t !== "store-base" && t !== "store-append" && t !== "stats")).toEqual([
      "room-host-hello",
      "alarm 3600000",
      "room-started",
      "alarm 0",
      "hibernate-request idle=true",
    ]);
    host.close();
  });

  it("keep an alarm that onAlarm set again to its own time on an alarm wake before the room's clock reached it", async () => {
    const { base, log } = await storedWithAlarm();
    const clock = new TestClock(START + 1000);
    const frames: HostFrame[] = [];
    const ran: number[] = [];
    const def = defineRoom({ tickRate: 20,
      onAlarm(info, { room: r }) {
        ran.push(info.scheduledAt - START);
        r.setAlarm(info.scheduledAt);
      },
    });
    const host = new RoomHost({ default: def }, (f) => frames.push(f), clock);
    host.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    host.handle(start("alarm", base, log));
    await clock.advance(100);
    expect(ran).toEqual([3_600_000]);
    expect(host.room(room.project, room.id)?.alarm).toBe(START + 3_600_000);
    await clock.advance(3_600_000);
    expect(ran).toEqual([3_600_000, 3_600_000]);
    expect(host.room(room.project, room.id)?.alarm).toBeUndefined();
    host.close();
  });

  it("tell the parent at start of an alarm set in onCreate", async () => {
    const clock = new TestClock(START);
    const frames: HostFrame[] = [];
    const def = defineRoom({ tickRate: 20, onCreate: ({ room: r }) => r.setAlarm(START + 3_600_000) });
    const host = new RoomHost({ default: def }, (f) => frames.push(f), clock);
    host.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    host.handle(start(null));
    await clock.advance(100);
    const told = frames.filter((f) => f.type === "alarm" || f.type === "room-started").map((f) => (f.type === "alarm" ? `alarm ${f.at - START}` : f.type));
    expect(told).toEqual(["alarm 3600000", "room-started"]);
    host.close();
  });
});
