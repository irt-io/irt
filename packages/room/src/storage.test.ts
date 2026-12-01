import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DiskStorage } from "./local.js";

const record = { created: 1, generation: 1, public: false, meta: null, joinCode: null };

it("keeps rooms whose IDs differ only in case apart, even on a case-insensitive disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "irt-disk-"));
  const s = new DiskStorage(dir);
  for (const id of ["Lobby", "lobby", "LOBBY"]) {
    s.writeRecord("p", id, record);
    s.writeBase("p", id, new TextEncoder().encode(id));
    s.appendReplay("p", id, "replays", id, new Uint8Array([1]), true);
  }
  expect(s.rooms("p").sort()).toEqual(["LOBBY", "Lobby", "lobby"]);
  expect(new TextDecoder().decode(s.load("p", "Lobby").base)).toBe("Lobby");
  expect(s.listReplays("p", "LOBBY", "replays")).toEqual(["LOBBY"]);
  // What a case-insensitive file system would see.
  const names = readdirSync(join(dir, "rooms", "p")).map((n) => n.toLowerCase());
  expect(new Set(names).size).toBe(3);
});

it("lists back every room ID it stored, with no two sharing a directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "irt-disk-"));
  const s = new DiskStorage(dir);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
  // Seeded, so a failure reproduces.
  let seed = 11;
  const next = () => (seed = (seed * 48271) % 2147483647);
  const ids = new Set<string>(["a", "A", "_", "-", "x".repeat(64), "X".repeat(64)]);
  while (ids.size < 300) {
    let id = "";
    for (let n = 1 + (next() % 64); n > 0; n--) id += alphabet[next() % alphabet.length];
    ids.add(id);
  }
  for (const id of ids) s.writeRecord("p", id, record, true);
  expect(s.rooms("p").sort()).toEqual([...ids].sort());
  const names = readdirSync(join(dir, "rooms", "p")).map((n) => n.toLowerCase());
  expect(new Set(names).size).toBe(ids.size);
});

it("keeps names Windows reserves for devices apart and listable, in any case", () => {
  const dir = mkdtempSync(join(tmpdir(), "irt-disk-"));
  const s = new DiskStorage(dir);
  const reserved = ["con", "prn", "aux", "nul", ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) => [`com${n}`, `lpt${n}`])];
  let seed = 23;
  const next = () => (seed = (seed * 48271) % 2147483647);
  const ids = new Set<string>(["CoN"]);
  for (const name of reserved) {
    ids.add(name);
    // Random case, and with suffixes that keep or lose the reservation.
    for (let i = 0; i < 4; i++) {
      const cased = [...name].map((c) => (next() % 2 ? c.toUpperCase() : c)).join("");
      ids.add(cased);
      ids.add(`${cased}${["_", "-", "0", "x"][next() % 4]}`);
    }
  }
  for (const id of ids) {
    s.writeRecord("p", id, record, true);
    s.appendReplay("p", "room", "clips", id, new Uint8Array([1]), true);
  }
  expect(s.rooms("p").sort()).toEqual([...ids].sort());
  expect(s.listReplays("p", "room", "clips").sort()).toEqual([...ids].sort());
  for (const sub of [join(dir, "rooms", "p"), join(dir, "clips", "p", "room")]) {
    const names = readdirSync(sub);
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(ids.size);
    for (const n of names) expect(n, n).not.toMatch(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i);
  }
  expect(new TextDecoder().decode(s.readReplay("p", "room", "clips", "CoN"))).toBe("\u0001");
});
