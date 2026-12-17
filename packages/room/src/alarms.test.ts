import { TestClock, testRoom } from "@irtio/testing";
import { describe, expect, it } from "vitest";
import { decodeFrame, encodeFrame, type HostFrame, type ParentFrame, ROOM_HOST_VERSION, type WakeReason } from "./frames.js";
import { RoomHost } from "./host.js";
import { type AlarmInfo, defineRoom, type HookContext, MAX_ALARM_AHEAD, MAX_ALARM_NAME, MAX_ALARMS, type WakeInfo } from "./index.js";
import { LocalParent } from "./local.js";
import { decodeRoomState, encodeBatch, migrate } from "./store.js";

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

  it("don't wake a hibernated room deleted after the local parent restarts", async () => {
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
    expect(restarted.delete("test", room.id)).toBe(true);
    await clock.advance(10 * 60_000);
    expect(log).toEqual([]);
    expect(restarted.status("test", room.id)).toBeUndefined();
    expect(room.host.storage.record("test", room.id)).toBeUndefined();
    expect(restarted.delete("test", room.id)).toBe(false);
  });

  it("don't wake a room created with a deleted room's ID for the deleted one's alarm", async () => {
    const log: string[] = [];
    const def = { ...alarmRoom(log), onCreate: () => void log.push("create") };
    const room = testRoom(def, { startAt: START });
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarm: 10 * 60_000 });
    await room.host.tick();
    await alice.close();
    await room.host.advance(31_000);
    expect(room.status).toBe("hibernated");
    log.length = 0;

    const clock = new TestClock(room.host.clock.wall());
    const restarted = new LocalParent({ room: def, storage: room.host.storage, signingKeys: ["k"], guestKey: "g", clock });
    expect(restarted.delete("test", room.id)).toBe(true);
    restarted.createRoom("test", { id: room.id });
    await clock.advance(10 * 60_000);
    expect(log, "the new room isn't started").toEqual([]);
    expect(restarted.status("test", room.id)).toBe("hibernated");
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

  it("keep an idle room up for its alarm after a room host crash, with the alarm set as the last player leaves", async () => {
    const log: string[] = [];
    const room = testRoom(
      defineRoom({
        onLeave(_connection, { room }) {
          room.setAlarm(room.now() + 55_000);
        },
        onAlarm(_info, { room }) {
          log.push(`alarm at ${room.now() - START}`);
        },
      }),
      { startAt: START },
    );
    const alice = await room.connect({ player: "alice" });
    await room.host.advance(1000);
    await room.host.crash();
    await room.host.advance(3000);
    await alice.close();
    await room.host.advance(40_000);
    expect(room.status).toBe("active");
    await room.host.advance(20_000);
    expect(log).toEqual([expect.stringMatching(/^alarm at 590\d\d$/)]);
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

/**
 * A room that sets alarms from a message, `{ alarms: { [name]: ms from now } }`, with "" for the
 * unnamed one, and logs each onAlarm run as `name +at retry`.
 */
function namedRoom(log: string[], onAlarm?: (info: AlarmInfo, context: HookContext) => void | Promise<void>) {
  return defineRoom({
    onWake(info: WakeInfo) {
      log.push(`wake ${info.reason}`);
    },
    onMessage(msg, { room }) {
      for (const [name, ms] of Object.entries((msg as { alarms: Record<string, number> }).alarms)) {
        if (name === "") room.setAlarm(room.now() + ms);
        else room.setAlarm(room.now() + ms, { name });
      }
    },
    onAlarm:
      onAlarm ??
      ((info) => {
        log.push(`${info.name} +${info.at - START} retry ${info.retry}`);
      }),
  });
}

/** room.alarms as `name +at`, from START. */
function listed(alarms: readonly { name: string; at: number }[]): string[] {
  return alarms.map((a) => `${a.name} +${a.at - START}`);
}

describe("named alarms", () => {
  it("run onAlarm once for each, earliest first, telling it the alarm's name and time, and clear each once it returns", async () => {
    const log: string[] = [];
    const room = testRoom(namedRoom(log), { startAt: START });
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarms: { b: 3000, "": 2000, a: 1000 } });
    await room.host.advance(50);
    const rt = room.host.runtime(room.id)!;
    const sent = rt.alarms[0]!.at - START - 1000;
    expect(listed(rt.alarms)).toEqual([`a +${sent + 1000}`, ` +${sent + 2000}`, `b +${sent + 3000}`]);
    expect(rt.alarm).toBe(START + sent + 2000);
    await room.host.advance(1500);
    expect(log).toEqual([`a +${sent + 1000} retry 0`]);
    await room.host.advance(5000);
    expect(log).toEqual([`a +${sent + 1000} retry 0`, ` +${sent + 2000} retry 0`, `b +${sent + 3000} retry 0`]);
    expect(rt.alarms).toEqual([]);
    expect(rt.alarm).toBeUndefined();
  });

  it("run alarms due at once one at a time in time order, waiting for an async onAlarm", async () => {
    const log: string[] = [];
    const finish: (() => void)[] = [];
    const room = testRoom(
      namedRoom(log, (info) => {
        log.push(`start ${info.name}`);
        return new Promise<void>((resolve) => finish.push(() => (log.push(`end ${info.name}`), resolve())));
      }),
      { startAt: START },
    );
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarms: { late: -100, early: -300, "": -200 } });
    await room.host.advance(100);
    for (const name of ["early", "", "late"]) {
      expect(log.at(-1)).toBe(`start ${name}`);
      await room.host.advance(1000);
      expect(log.at(-1), "the next waits for this one's promise").toBe(`start ${name}`);
      finish.shift()!();
      await room.host.advance(100);
    }
    expect(log).toEqual(["start early", "end early", "start ", "end ", "start late", "end late"]);
  });

  /** A room with alarms a and b due together in 10 minutes, whose onAlarm for a runs `then`, hibernated first when `asleep`. */
  async function tied(asleep: boolean, then: (r: HookContext["room"]) => void) {
    const log: string[] = [];
    const room = testRoom(
      namedRoom(log, (info, { room: r }) => {
        log.push(`${info.name} +${Math.round((r.now() - START) / 60_000)}m`);
        if (info.name === "a") then(r);
      }),
      { startAt: START },
    );
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarms: { a: 10 * 60_000, b: 10 * 60_000 } });
    await room.host.advance(50);
    if (asleep) {
      await alice.close();
      await room.host.advance(31_000);
      expect(room.status).toBe("hibernated");
    }
    await room.host.advance(10 * 60_000);
    return { ran: () => log.filter((l) => !l.startsWith("wake")), room };
  }

  for (const asleep of [true, false]) {
    const where = asleep ? "on an alarm wake" : "in an active room";

    it(`run an alarm another onAlarm set later at its new time, ${where}`, async () => {
      const { ran, room } = await tied(asleep, (r) => r.setAlarm(r.now() + 60 * 60_000, { name: "b" }));
      expect(ran()).toEqual(["a +10m"]);
      expect(Object.keys(room.stored().alarms ?? {})).toEqual(["b"]);
      await room.host.advance(61 * 60_000);
      expect(ran()).toEqual(["a +10m", "b +70m"]);
    });

    it(`drop an alarm another onAlarm cleared, and run it when set again later, ${where}`, async () => {
      const { ran, room } = await tied(asleep, (r) => {
        r.clearAlarm("b");
        r.setAlarm(r.now() + 60_000, { name: "c" });
      });
      expect(ran()).toEqual(["a +10m"]);
      await room.host.advance(2 * 60_000);
      expect(ran()).toEqual(["a +10m", "c +11m"]);
      const rt = room.host.runtime(room.id) ?? (await room.wake(), room.host.runtime(room.id)!);
      rt.setAlarm(rt.now() + 30 * 60_000, { name: "b" });
      await room.host.advance(10 * 60_000);
      expect(ran().filter((l) => l.startsWith("b"))).toEqual([]);
      await room.host.advance(25 * 60_000);
      expect(ran().filter((l) => l.startsWith("b"))).toHaveLength(1);
    });
  }

  it("run many alarms due together over several passes, in order, without losing any", async () => {
    const ran: string[] = [];
    const room = testRoom(defineRoom({ onAlarm: ({ name }) => void ran.push(name) }), { startAt: START });
    await room.wake();
    const rt = room.host.runtime(room.id)!;
    const names = Array.from({ length: 250 }, (_, i) => `n${String(i).padStart(3, "0")}`);
    for (const name of [...names].reverse()) rt.setAlarm(START + 1000, { name });
    await room.host.advance(2000);
    expect(ran).toEqual(names);
    expect(rt.alarms).toEqual([]);
  });

  it("don't retry an onAlarm that cleared its own alarm and then threw", async () => {
    const runs: string[] = [];
    const room = testRoom(
      namedRoom([], (info, { room: r }) => {
        runs.push(`${info.name} ${info.retry}`);
        r.clearAlarm(info.name);
        throw new Error("after clearing");
      }),
      { startAt: START },
    );
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarms: { turn: 0 } });
    await room.host.advance(200_000);
    expect(runs).toEqual(["turn 0"]);
    expect(room.host.runtime(room.id)!.alarms).toEqual([]);
  });

  it("keep without retrying a named alarm that its throwing onAlarm set again", async () => {
    const runs: string[] = [];
    const room = testRoom(
      namedRoom([], (info, { room: r }) => {
        runs.push(`${info.name} ${info.retry}`);
        r.setAlarm(r.now() + 60_000, { name: info.name });
        throw new Error("after setting it again");
      }),
      { startAt: START },
    );
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarms: { turn: 0 } });
    await room.host.advance(10_000);
    expect(runs).toEqual(["turn 0"]);
    expect(room.host.runtime(room.id)!.alarms.map((a) => a.name)).toEqual(["turn"]);
    await room.host.advance(60_000);
    expect(runs).toEqual(["turn 0", "turn 0"]);
  });

  it("keep an idle room up after an alarm wake while its next alarm is within 2 minutes", async () => {
    const log: string[] = [];
    const room = testRoom(namedRoom(log), { startAt: START });
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarms: { a: 10 * 60_000, b: 10 * 60_000 + 30_000, c: 15 * 60_000 } });
    await room.host.advance(50);
    await alice.close();
    await room.host.advance(31_000);
    expect(room.status).toBe("hibernated");
    await room.host.advance(10 * 60_000 - 31_000 + 5000);
    expect(log.map((l) => l.split(" ")[0])).toEqual(["wake", "a"]);
    expect(room.status, "b is 25 seconds away").toBe("active");
    await room.host.advance(40_000);
    expect(log.map((l) => l.split(" ")[0])).toEqual(["wake", "a", "b"]);
    expect(room.status, "c is more than 2 minutes away").toBe("hibernated");
    await room.host.advance(5 * 60_000);
    expect(log.map((l) => l.split(" ")[0])).toEqual(["wake", "a", "b", "wake", "c"]);
  });

  it("replace an alarm set again by name, clear only the one named, and leave the unnamed alarm alone", async () => {
    const room = testRoom(defineRoom({}), { startAt: START });
    await room.wake();
    const rt = room.host.runtime(room.id)!;
    rt.setAlarm(START + 5000);
    rt.setAlarm(START + 9000, { name: "turn" });
    rt.setAlarm(START + 7000, { name: "shop" });
    rt.setAlarm(START + 3000, { name: "turn" });
    expect(listed(rt.alarms)).toEqual(["turn +3000", " +5000", "shop +7000"]);
    rt.clearAlarm("turn");
    rt.clearAlarm("nothing");
    expect(listed(rt.alarms)).toEqual([" +5000", "shop +7000"]);
    rt.clearAlarm();
    expect(listed(rt.alarms)).toEqual(["shop +7000"]);
    expect(rt.alarm).toBeUndefined();
    rt.setAlarm(START + 1000, { name: "" });
    expect(rt.alarm).toBe(START + 1000);
    expect(Object.isFrozen(rt.alarms)).toBe(true);
  });

  it("keep an alarm onAlarm sets again under its own name, and run it at its new time", async () => {
    const runs: number[] = [];
    const room = testRoom(
      namedRoom([], (info, { room: r }) => {
        runs.push(r.now() - START);
        if (runs.length < 3) r.setAlarm(r.now() + 10_000, { name: info.name });
      }),
      { startAt: START },
    );
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarms: { round: 1000 } });
    await room.host.advance(40_000);
    expect(runs).toHaveLength(3);
    expect(runs[1]! - runs[0]!).toBeGreaterThanOrEqual(10_000);
    expect(room.host.runtime(room.id)!.alarms).toEqual([]);
  });

  it("retry a throwing onAlarm for its own alarm while the others run on time", async () => {
    const log: string[] = [];
    const room = testRoom(
      namedRoom(log, (info, { room: r }) => {
        log.push(`${info.name} retry ${info.retry} at ${Math.round((r.now() - START) / 1000)}`);
        if (info.name === "bad" && info.retry < 2) throw new Error("bad alarm");
      }),
      { startAt: START },
    );
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarms: { bad: 0, good: 3000 } });
    await room.host.advance(10_000);
    expect(log).toEqual(["bad retry 0 at 0", "bad retry 1 at 2", "good retry 0 at 3", "bad retry 2 at 6"]);
    expect(room.host.runtime(room.id)!.alarms).toEqual([]);
  });

  it("keep named alarms in room state, through hibernation, a migration and a room host crash", async () => {
    const log: string[] = [];
    const room = testRoom(namedRoom(log), { startAt: START });
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarms: { "": 3_600_000, daily: 7_200_000 } });
    await room.host.advance(50);
    const rt = room.host.runtime(room.id)!;
    const { alarm, alarms } = room.stored();
    expect(alarm).toBe(rt.alarm);
    expect(alarms).toEqual({ daily: rt.alarms[1]!.at });
    await room.host.crash();
    await room.host.advance(1000);
    expect(room.host.runtime(room.id)!.alarms).toEqual(rt.alarms);
    await alice.close();
    await room.hibernate();
    expect(room.stored().alarms).toEqual(alarms);
    expect(migrate({ ...room.stored() }, 2, { 2: (d) => ({ ...d, alarm: undefined, alarms: undefined }) })).toMatchObject({ alarm, alarms });
  });

  it("wake a hibernated room for the earliest alarm, run every alarm due by then, and the rest at their times", async () => {
    const log: string[] = [];
    const room = testRoom(namedRoom(log), { startAt: START });
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarms: { a: 10 * 60_000, b: 10 * 60_000, "": 30 * 60_000 } });
    await room.host.advance(50);
    await alice.close();
    await room.host.advance(31_000);
    expect(room.status).toBe("hibernated");
    await room.host.advance(10 * 60_000);
    expect(log.map((l) => l.split(" ")[0])).toEqual(["wake", "a", "b"]);
    await room.host.advance(1000);
    expect(room.status).toBe("hibernated");
    expect(listed(room.host.runtime(room.id)?.alarms ?? [])).toEqual([]);
    expect(Object.keys(room.stored().alarms ?? {})).toEqual([]);
    await room.host.advance(20 * 60_000);
    expect(log.map((l) => l.split(" ")[0])).toEqual(["wake", "a", "b", "wake", ""]);
  });

  it("rearm a hibernated room for its earliest named alarm after the local parent restarts", async () => {
    const log: string[] = [];
    const def = namedRoom(log);
    const room = testRoom(def, { startAt: START });
    const alice = await room.connect({ player: "alice" });
    alice.send({ alarms: { later: 20 * 60_000, sooner: 10 * 60_000 } });
    await room.host.advance(50);
    await alice.close();
    await room.host.advance(31_000);
    expect(room.status).toBe("hibernated");

    const clock = new TestClock(room.host.clock.wall());
    new LocalParent({ room: def, storage: room.host.storage, signingKeys: ["k"], guestKey: "g", clock });
    await clock.advance(10 * 60_000);
    expect(log.map((l) => l.split(" ")[0])).toEqual(["wake", "sooner"]);
  });

  it("refuse names that aren't strings or are too long, and alarms past the most a room has", async () => {
    const room = testRoom(defineRoom({}), { startAt: START });
    await room.wake();
    const rt = room.host.runtime(room.id)!;
    expect(() => rt.setAlarm(START, { name: 7 as unknown as string })).toThrow(TypeError);
    expect(() => rt.clearAlarm(7 as unknown as string)).toThrow(TypeError);
    expect(() => rt.setAlarm(START, "turn" as unknown as { name: string })).toThrow(TypeError);
    expect(() => rt.setAlarm(START, null as unknown as { name: string })).toThrow(TypeError);
    expect(rt.alarms).toEqual([]);
    expect(() => rt.setAlarm(START, { name: "x".repeat(MAX_ALARM_NAME + 1) })).toThrow(RangeError);
    rt.setAlarm(START + 1000, { name: "x".repeat(MAX_ALARM_NAME) });
    for (let i = 1; i < MAX_ALARMS; i++) rt.setAlarm(START + 1000, { name: `n${i}` });
    expect(rt.alarms).toHaveLength(MAX_ALARMS);
    expect(() => rt.setAlarm(START + 1000)).toThrow(RangeError);
    rt.setAlarm(START + 2000, { name: "n1" });
    rt.clearAlarm("n1");
    rt.setAlarm(START + 1000);
    expect(rt.alarm).toBe(START + 1000);
  });
});

describe("named alarms on the room host socket", () => {
  const room = { project: "p", id: "r1", generation: 1 };
  const startFrame: ParentFrame & { type: "start-room" } = {
    type: "start-room",
    room,
    base: new Uint8Array(0),
    log: [],
    joinCode: null,
    maxSpeakers: null,
    meta: null,
    creator: null,
    roomType: null,
    maxPlayers: 8,
    size: "standard",
    reason: null,
  };

  async function run(onCreate: (r: HookContext["room"]) => void, then?: (r: HookContext["room"]) => void, settle = 100) {
    const clock = new TestClock(START);
    const frames: HostFrame[] = [];
    const def = defineRoom({ tickRate: 20, onCreate: ({ room: r }) => onCreate(r) });
    const host = new RoomHost({ default: def }, (f) => frames.push(f), clock);
    host.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    host.handle(startFrame);
    await clock.advance(100);
    if (then) {
      then(host.room(room.project, room.id)!);
      await clock.advance(settle);
    }
    host.close();
    const base = frames.findLast((f) => f.type === "store-base");
    if (base?.type !== "store-base") throw new Error("no base");
    return {
      told: frames.flatMap((f) => (f.type === "alarm" ? [f.at && f.at - START] : [])),
      base: base.base,
      log: frames.flatMap((f) => (f.type === "store-append" ? [f.batch] : [])),
    };
  }

  it("tell the parent only the earliest alarm, as it changes", async () => {
    const { told } = await run(
      (r) => {
        r.setAlarm(START + 9000, { name: "b" });
        r.setAlarm(START + 5000);
      },
      (r) => {
        r.setAlarm(START + 7000, { name: "c" });
        r.setAlarm(START + 3000, { name: "a" });
        r.clearAlarm("a");
        r.clearAlarm();
        r.clearAlarm("c");
        r.clearAlarm("b");
      },
    );
    expect(told).toEqual([5000, 3000, 5000, 7000, 9000, 0]);
  });

  it("write room state an older runtime reads while the room names no alarm, and round-trip named ones", async () => {
    const unnamed = await run((r) => r.setAlarm(START + 5000));
    expect(unnamed.base[0]).toBe(6);
    // A runtime before named alarms reads scope 8, the unnamed alarm's op, and not scope 10.
    const unnamedOp = encodeBatch(START, 1, 1, [{ alarm: START + 5000 }]);
    expect(encodeBatch(START, 1, 1, [{ alarm: START + 5000, name: "" }])).toEqual(unnamedOp);
    expect(unnamedOp[unnamedOp.length - 9]).toBe(8);
    expect(decodeRoomState(unnamed.base, unnamed.log)).toMatchObject({ alarm: START + 5000 });
    expect(decodeRoomState(unnamed.base, unnamed.log).alarms).toBeUndefined();

    const named = await run(
      (r) => {
        r.setAlarm(START + 5000, { name: "turn" });
        r.setAlarm(START + 6000);
      },
      (r) => {
        r.setAlarm(START + 8000, { name: "shop" });
        r.clearAlarm("turn");
      },
    );
    expect(named.base[0]).toBe(9);
    expect(decodeRoomState(named.base, [])).toMatchObject({ alarm: START + 6000, alarms: { turn: START + 5000 } });
    const stored = decodeRoomState(named.base, named.log);
    expect(stored.alarm).toBe(START + 6000);
    expect(stored.alarms).toEqual({ shop: START + 8000 });
    expect(stored.fill).toBeUndefined();

    const cleared = await run(
      (r) => r.setAlarm(START + 5000, { name: "turn" }),
      (r) => r.clearAlarm("turn"),
      31_000,
    );
    expect(cleared.base[0], "a new base drops back once no named alarm is set").toBeLessThan(9);
    expect(decodeRoomState(cleared.base, []).alarms).toBeUndefined();
  });
});
