import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, dataClient } from "@irtio/client";
import { type DataError, defineSchema, entity } from "@irtio/protocol";
import { createTestHost } from "@irtio/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeFrame, encodeFrame, type HostFrame, ROOM_HOST_VERSION } from "./frames.js";
import { RoomHost } from "./host.js";
import { defineRoom, MAX_VIEW_BACKOFF, VIEW_INTERVAL } from "./index.js";
import { startLocalServer } from "./server.js";

const District = defineSchema({ state: entity("district", { edits: "u16", visits: "u16", open: "bool" }) });
const VIEWS = { collections: { rooms: { views: true, clientRead: true } } };

/** A district whose fetch edits it, visits it, closes it, or writes the rooms collection itself. */
const district = defineRoom({
  schema: District,
  onCreate({ room }) {
    room.state.open = true;
  },
  view({ room }) {
    if (!room.state.open) return null;
    return { value: { edits: room.state.edits }, meta: { open: true, edits: room.state.edits } };
  },
  async fetch(request, { room }) {
    const what = new URL(request.url).pathname;
    if (what === "/edit") room.state.edits++;
    if (what === "/visit") room.state.visits++;
    if (what === "/close") room.state.open = false;
    if (what === "/write") {
      const rooms = room.collection("rooms");
      const errors = await Promise.all([rooms.put({ id: room.id, value: 1 }), rooms.delete(room.id)].map((p) => p.then(() => null, (e: DataError) => e.code)));
      return Response.json({ errors, read: (await rooms.get(room.id))?.value ?? null });
    }
    return new Response(null, { status: 204 });
  },
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a room's view", () => {
  it("is written to the collection flagged for views under the room's ID, at most once a second, and only when it differs", async () => {
    const host = createTestHost(district, { settings: { data: VIEWS } });
    const d = host.room("d_0_1");
    await d.fetch("/edit");
    await host.advance(0);
    expect(await host.collection("rooms").get("d_0_1")).toMatchObject({ value: { edits: 1 }, meta: { open: true, edits: 1 }, version: 1 });

    // A burst within the second is one write at its end.
    for (let i = 0; i < 5; i++) await d.fetch("/edit");
    await host.advance(VIEW_INTERVAL / 2);
    expect((await host.collection("rooms").get("d_0_1"))!.version).toBe(1);
    await host.advance(VIEW_INTERVAL);
    expect(await host.collection("rooms").get("d_0_1")).toMatchObject({ value: { edits: 6 }, version: 2 });

    // A change the view doesn't show writes nothing.
    await d.fetch("/visit");
    await host.advance(3 * VIEW_INTERVAL);
    expect((await host.collection("rooms").get("d_0_1"))!.version).toBe(2);

    const page = await host.dataClient({ player: "ada" }).collection("rooms").list({ where: { open: true } });
    expect(page.entries.map((e) => [e.id, e.meta])).toEqual([["d_0_1", { open: true, edits: 6 }]]);
  });

  it("is written as the room hibernates, without waiting out the second, and goes when it returns null", async () => {
    const host = createTestHost(district, { settings: { data: VIEWS } });
    const d = host.room("d_1_1");
    await d.fetch("/edit");
    await host.advance(0);
    await d.fetch("/edit");
    await d.hibernate();
    expect(await host.collection("rooms").get("d_1_1")).toMatchObject({ value: { edits: 2 }, version: 2 });

    // After a wake, a view of null deletes the entry.
    await d.fetch("/close");
    await host.advance(2 * VIEW_INTERVAL);
    expect(await host.collection("rooms").get("d_1_1")).toBeUndefined();
  });

  it("can't be written by room code, which still reads it", async () => {
    const host = createTestHost(district, { settings: { data: VIEWS } });
    const d = host.room("d_2_2");
    await d.fetch("/edit");
    await host.advance(0);
    expect(await (await d.fetch("/write")).json()).toEqual({ errors: ["E_FORBIDDEN", "E_FORBIDDEN"], read: { edits: 1 } });
  });

  it("is logged once and not written when the project flags no collection for views, and the room runs on", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    // A collection called rooms without the flag isn't one.
    const host = createTestHost(district, { settings: { data: { collections: { rooms: { clientRead: true } } } } });
    const d = host.room("d_3_3");
    for (let i = 0; i < 3; i++) {
      await d.fetch("/edit");
      await host.advance(2 * VIEW_INTERVAL);
    }
    const lines = logged.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("view"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("flags no collection with views: true");
    expect(d.status).toBe("active");
    // Room code writes that collection as any other, and nothing deletes what it wrote.
    expect(await (await d.fetch("/write")).json()).toEqual({ errors: [null, null], read: null });
    await d.fetch("/edit");
    await host.collection("rooms").put({ id: "d_3_3", value: "kept" });
    await d.hibernate();
    expect((await host.collection("rooms").get("d_3_3"))?.value).toBe("kept");
  });

  it("does nothing in a room without one", async () => {
    const plain = defineRoom({ schema: District, async fetch(_request, { room }) {
      room.state.edits++;
      return new Response(null, { status: 204 });
    } });
    const host = createTestHost(plain, { settings: { data: VIEWS } });
    await host.room("r").fetch("/");
    await host.advance(2 * VIEW_INTERVAL);
    expect((await host.collection("rooms").list()).entries).toEqual([]);
  });
});

describe("a room's view refused for the data service's rate", () => {
  it("waits longer each time, up to MAX_VIEW_BACKOFF, and is written once it's taken", async () => {
    let now = 0;
    const timers: { at: number; fn: () => void }[] = [];
    const clock = {
      now: () => now,
      wall: () => 1_700_000_000_000 + now,
      setTimeout: (fn: () => void, ms: number) => {
        const t = { at: now + ms, fn };
        timers.push(t);
        return t;
      },
      clearTimeout: (t: unknown) => {
        const i = timers.indexOf(t as (typeof timers)[number]);
        if (i >= 0) timers.splice(i, 1);
      },
    };
    const advance = async (ms: number) => {
      const until = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > until) break;
        timers.shift();
        now = Math.max(now, next.at);
        next.fn();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      now = until;
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const frames: { f: HostFrame; at: number }[] = [];
    const host = new RoomHost({ default: district }, (f) => frames.push({ f, at: now }), clock);
    host.views = "rooms";
    const room = { project: "p", id: "d", generation: 1 };
    host.handle({ type: "parent-hello", version: ROOM_HOST_VERSION });
    host.handle({ type: "start-room", room, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null });
    await advance(0);
    let limited = true;
    const writes: number[] = [];
    /** Answers each view write with E_LIMIT, or with success once `limited` is false, noting when each was sent. */
    const answer = () => {
      for (const { f, at } of frames.splice(0)) {
        if (f.type !== "query") continue;
        const op = JSON.parse(f.json) as { op: string; collection: string };
        expect(decodeFrame(encodeFrame(f).subarray(4))).toEqual(f);
        expect(op).toMatchObject({ op: "entry.put", collection: "rooms", id: "d" });
        writes.push(at);
        const json = limited ? '{"ok":false,"error":{"code":"E_LIMIT","message":"over the rate"}}' : '{"ok":true,"result":{"id":"d","version":1}}';
        host.handle({ type: "query-reply", room, request: f.request, json });
      }
    };
    answer();
    for (let ms = 0; ms < 200_000; ms += 250) {
      await advance(250);
      answer();
      if (writes.length === 8) limited = false;
    }
    const gaps = writes.slice(1).map((at, i) => at - writes[i]!);
    // 1 s, then 1 s more each doubling, to a cap: 2, 3, 5, 9, 17, 33, then 60 more than the second.
    expect(gaps.slice(0, 7)).toEqual([2000, 3000, 5000, 9000, 17000, 33000, VIEW_INTERVAL + MAX_VIEW_BACKOFF]);
    // Taken at the ninth, and not written again while nothing changes.
    expect(writes).toHaveLength(9);
    host.close();
  });
});

describe("a room's view under irt dev", () => {
  it("is written to the local data service, where a page reads it", async () => {
    const server = await startLocalServer({ room: district, dataDir: mkdtempSync(join(tmpdir(), "irt-view-")), port: 0, settings: { data: VIEWS } });
    try {
      const client = await connect(`${server.url}/demo/d_9_9`, { schema: District });
      const page = dataClient(`${server.url}/demo/`).collection("rooms");
      const deadline = Date.now() + 5000;
      let entry = await page.get("d_9_9");
      while (!entry && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        entry = await page.get("d_9_9");
      }
      expect(entry).toMatchObject({ id: "d_9_9", value: { edits: 0 }, meta: { open: true, edits: 0 } });
      client.close();
    } finally {
      await server.close();
    }
  });
});
