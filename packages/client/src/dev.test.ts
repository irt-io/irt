import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineCalls, defineRoom, defineSchema } from "@irtio/room";
import { startLocalServer } from "@irtio/room/host";
import { TestClock } from "@irtio/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { simulateNetwork } from "./dev.js";
import { connect } from "./index.js";
import { type Dial, type Transport } from "./transport.js";
import { dev } from "./ui/fakes.js";

/** A transport that records what the client sent and lets the test play the router. */
function fakeRouter() {
  const sent: { data: number; unreliable: boolean; at: number }[] = [];
  let transport!: Transport;
  let closedWith: number | undefined;
  const dial: Dial = async () => {
    transport = {
      send: (data, unreliable) => sent.push({ data: data[0]!, unreliable, at: clock.now() }),
      close: (code) => (closedWith = code),
      onmessage: () => {},
      onclose: () => {},
    };
    return transport;
  };
  const clock = new TestClock();
  return {
    clock,
    dial,
    sent,
    /** Sends a server message whose first byte, its type, is `type` and second is `n`. */
    push: (type: number, n: number) => transport.onmessage(new Uint8Array([type, n])),
    drop: (code: number) => transport.onclose(code, ""),
    closedWith: () => closedWith,
  };
}

function sequence(...values: number[]): () => number {
  let i = 0;
  return () => values[i++ % values.length]!;
}

const MESSAGE = 2;
const UNRELIABLE = 3;
const PONG = 5;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("simulateNetwork", () => {
  it("delays each way by half the RTT, keeping reliable messages in order whatever the jitter", async () => {
    const r = fakeRouter();
    // Delays of 70 then 10: the second reliable message would overtake the first without ordering.
    const dial = simulateNetwork({ rttMs: 100, jitterMs: 40 }, { dial: r.dial, clock: r.clock, random: sequence(0.75, 0) });
    const t = await dial("ws://127.0.0.1:7350");
    const got: { n: number; at: number }[] = [];
    t.onmessage = (d) => got.push({ n: d[1]!, at: r.clock.now() });
    t.send(new Uint8Array([1]), false);
    t.send(new Uint8Array([2]), false);
    await r.clock.advance(49);
    expect(r.sent).toEqual([]);
    await r.clock.advance(100);
    expect(r.sent.map((s) => [s.data, s.at])).toEqual([
      [1, 70],
      [2, 70],
    ]);

    r.push(MESSAGE, 1);
    r.push(MESSAGE, 2);
    await r.clock.advance(100);
    expect(got).toEqual([
      { n: 1, at: 149 + 70 },
      { n: 2, at: 149 + 70 },
    ]);
  });

  it("keeps each one-way delay within the jitter of half the RTT, and never below zero", async () => {
    for (const [random, want] of [
      [0, 30],
      [0.5, 50],
      [0.9999, 70],
    ] as const) {
      const r = fakeRouter();
      const t = await simulateNetwork({ rttMs: 100, jitterMs: 20 }, { dial: r.dial, clock: r.clock, random: () => random })("ws://localhost:7350");
      t.send(new Uint8Array([1]), true);
      await r.clock.advance(200);
      expect(r.sent[0]!.at).toBeCloseTo(want, 1);
    }
    const r = fakeRouter();
    const t = await simulateNetwork({ rttMs: 10, jitterMs: 50 }, { dial: r.dial, clock: r.clock, random: () => 0 })("ws://localhost:7350");
    t.send(new Uint8Array([1]), false);
    await r.clock.advance(0);
    expect(r.sent[0]!.at).toBe(0);
  });

  it("drops only unreliable messages and pongs, each way", async () => {
    const r = fakeRouter();
    const t = await simulateNetwork({ rttMs: 20, loss: 1 }, { dial: r.dial, clock: r.clock })("ws://[::1]:7350");
    const got: number[] = [];
    t.onmessage = (d) => got.push(d[0]!);
    t.send(new Uint8Array([7]), true);
    t.send(new Uint8Array([8]), false);
    r.push(UNRELIABLE, 0);
    r.push(PONG, 0);
    r.push(MESSAGE, 0);
    await r.clock.advance(100);
    expect(r.sent.map((s) => s.data)).toEqual([8]);
    expect(got).toEqual([MESSAGE]);
  });

  it("drops about the given fraction of unreliable messages", async () => {
    const r = fakeRouter();
    const t = await simulateNetwork({ rttMs: 0, loss: 0.25 }, { dial: r.dial, clock: r.clock, random: sequence(0.1, 0.3, 0.6, 0.9) })("ws://localhost");
    for (let i = 0; i < 8; i++) t.send(new Uint8Array([i]), true);
    await r.clock.advance(10);
    expect(r.sent).toHaveLength(6);
  });

  it("closes after the messages ahead of the close, and drops what's pending when the client closes", async () => {
    const r = fakeRouter();
    const t = await simulateNetwork({ rttMs: 40 }, { dial: r.dial, clock: r.clock })("ws://localhost");
    const events: string[] = [];
    t.onmessage = () => events.push("message");
    t.onclose = (code) => events.push(`close ${code}`);
    r.push(MESSAGE, 0);
    r.drop(4005);
    await r.clock.advance(19);
    expect(events).toEqual([]);
    await r.clock.advance(1);
    expect(events).toEqual(["message", "close 4005"]);

    t.send(new Uint8Array([1]), false);
    t.close(1000, "left");
    await r.clock.advance(100);
    expect(r.sent).toEqual([]);
    expect(r.closedWith()).toBe(1000);
  });

  it("drops every link open through it, as a failing network would", async () => {
    const r = fakeRouter();
    const dial = simulateNetwork({ rttMs: 40 }, { dial: r.dial, clock: r.clock });
    const t = await dial("ws://localhost");
    const closes: string[] = [];
    t.onclose = (code, reason) => closes.push(`${code} ${reason}`);
    dial.drop();
    expect(closes).toEqual(["1006 dropped by the simulated network"]);
    expect(r.closedWith(), "not 1000, which would tell the room the player left").toBe(3000);
    dial.drop();
    expect(closes).toHaveLength(1);
  });

  it("drops only links still open, whichever side closed the others", async () => {
    const r = fakeRouter();
    const dial = simulateNetwork({ rttMs: 0 }, { dial: r.dial, clock: r.clock });
    const closed = await dial("ws://localhost");
    let fired = 0;
    closed.onclose = () => fired++;
    closed.close(1000, "left");
    const open = [await dial("ws://localhost"), await dial("ws://localhost")];
    const closes: number[] = [];
    for (const t of open) t.onclose = (code) => closes.push(code);
    dial.drop();
    expect(closes).toEqual([1006, 1006]);
    expect(fired).toBe(0);
  });

  it("refuses rooms that aren't local unless allowed", async () => {
    const r = fakeRouter();
    const dial = simulateNetwork({ rttMs: 50 }, { dial: r.dial, clock: r.clock });
    await expect(dial("wss://rooms.irt.io/demo/r1")).rejects.toThrow(
      "simulateNetwork is for development and won't run against wss://rooms.irt.io/demo/r1; use a room under irt dev, or pass allowRemote: true",
    );
    await expect(dial("ws://192.168.1.4:7350/demo/r1")).rejects.toThrow(/won't run against/);
    await expect(connect("wss://rooms.irt.io/demo/r1", dev({ dial }))).rejects.toMatchObject({
      name: "NetworkError",
      code: 0,
      message: "simulateNetwork is for development and won't run against https://rooms.irt.io/demo/r1; use a room under irt dev, or pass allowRemote: true",
    });
    await expect(dial("http://sketch-guess.localhost:7410/sketch-guess/r1")).resolves.toBeDefined();
    await expect(dial("ws://localhost.example.com/demo/r1")).rejects.toThrow(/won't run against/);
    await expect(simulateNetwork({ rttMs: 50 }, { dial: r.dial, clock: r.clock, allowRemote: true })("wss://rooms.irt.io/demo/r1")).resolves.toBeDefined();
  });

  it("dials the region the room resolver names for a remote room, unless it wraps a dial", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      asked.push(url);
      return Promise.resolve(Response.json({ region: "eu", connect: "https://eu.rooms.irt.io/demo/r1" }));
    });
    const dialled: string[] = [];
    vi.stubGlobal("WebTransport", undefined);
    vi.stubGlobal(
      "WebSocket",
      class {
        onclose: (ev: { code: number }) => void = () => {};
        constructor(url: string) {
          dialled.push(url);
          setTimeout(() => this.onclose({ code: 1006 }));
        }
      },
    );
    await expect(simulateNetwork({ rttMs: 50 }, { allowRemote: true })("wss://rooms.irt.io/demo/r1")).rejects.toThrow("closed with 1006");
    expect(asked).toEqual(["https://rooms.irt.io/demo/r1"]);
    expect(dialled).toEqual(["wss://eu.rooms.irt.io/demo/r1"]);

    const r = fakeRouter();
    const wrapped: string[] = [];
    const dial: Dial = (url) => {
      wrapped.push(url);
      return r.dial(url);
    };
    await simulateNetwork({ rttMs: 50 }, { dial, clock: r.clock, allowRemote: true })("wss://rooms.irt.io/demo/r1");
    expect(wrapped).toEqual(["wss://rooms.irt.io/demo/r1"]);
    expect(asked).toHaveLength(1);
  });

  it("rejects conditions out of range", () => {
    expect(() => simulateNetwork({ rttMs: -1 })).toThrow(RangeError);
    expect(() => simulateNetwork({ rttMs: 10, loss: 1.5 })).toThrow(/loss is a fraction from 0 to 1/);
  });

  it("adds the RTT to calls against a local server", async () => {
    const schema = defineSchema({ calls: defineCalls<{ ping(): string }>({}) });
    const server = await startLocalServer({
      room: defineRoom({ schema, calls: { ping: () => "pong" } }),
      dataDir: mkdtempSync(join(tmpdir(), "irt-netsim-")),
      port: 0,
    });
    try {
      const client = await connect(`${server.url}/demo/r1`, dev({ schema, dial: simulateNetwork({ rttMs: 120, jitterMs: 10, loss: 0.5 }) }));
      const started = performance.now();
      expect(await client.calls.ping()).toBe("pong");
      expect(performance.now() - started).toBeGreaterThanOrEqual(100);
      client.close();
    } finally {
      await server.close();
    }
  });
});
