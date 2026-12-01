import { afterEach, expect, it } from "vitest";
import { type DevConnectInit, RoomClient } from "./client.js";
import { expose, isPlaytest } from "./index.js";

const never: DevConnectInit = { token: "t", dial: () => new Promise(() => {}) };
const g = globalThis as { __irtPlaytest?: unknown };

afterEach(() => {
  delete g.__irtPlaytest;
});

it("does nothing in a page the runner didn't open", () => {
  expect(isPlaytest()).toBe(false);
  expect(() => expose("camera", {})).not.toThrow();
  const client = new RoomClient("https://rooms.irt.io/p/r", never);
  client.close();
});

it("hands exposed values and each client to the runner's hook", () => {
  const exposed: [string, unknown][] = [];
  const rooms: RoomClient[] = [];
  g.__irtPlaytest = { expose: (name: string, v: unknown) => exposed.push([name, v]), room: (c: RoomClient) => rooms.push(c) };
  expect(isPlaytest()).toBe(true);
  const camera = { x: 1 };
  expose("camera", camera);
  expect(exposed).toEqual([["camera", camera]]);
  const a = new RoomClient("https://rooms.irt.io/p/a", never);
  const b = new RoomClient("https://rooms.irt.io/p/b", never);
  expect(rooms).toEqual([a, b]);
  a.close();
  b.close();
});
