import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { connect } from "@irtio/client";
import { DataError, decodeServer, encodeClient, PROTOCOL_VERSION } from "@irtio/protocol";
import { testRoom } from "@irtio/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { diskFault } from "./data.js";
import { defineRoom, defineSchema, entity } from "./index.js";
import { DiskStorage } from "./local.js";
import { type LocalServer, startLocalServer } from "./server.js";

// A disk that fills up on demand: under `dir`, each write to a path `full` matches lands half its
// bytes and then fails with ENOSPC, as a write cut short by a full disk does, and no directory
// can be made.
const disk = vi.hoisted(() => ({ dir: "\0", full: false as boolean | RegExp, fds: new Map<number, string>() }));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const enospc = (syscall: string, path: unknown) =>
    Object.assign(new Error(`ENOSPC: no space left on device, ${syscall} '${String(path)}'`), { code: "ENOSPC", errno: -28, syscall, path: String(path) });
  const refused = (path: unknown) => String(path).startsWith(disk.dir) && (disk.full === true || (disk.full !== false && disk.full.test(String(path))));
  const mocked = {
    ...fs,
    mkdirSync: ((path, opts) => {
      if (refused(path) && !fs.existsSync(path)) throw enospc("mkdir", path);
      return fs.mkdirSync(path, opts);
    }) as typeof fs.mkdirSync,
    writeFileSync: ((path, data, opts) => {
      if (!refused(path)) return fs.writeFileSync(path, data, opts);
      const bytes = typeof data === "string" ? Buffer.from(data) : Buffer.from(data as Uint8Array);
      fs.writeFileSync(path, bytes.subarray(0, bytes.length >> 1), opts);
      throw enospc("write", path);
    }) as typeof fs.writeFileSync,
    openSync: ((path, flags, mode) => {
      const fd = fs.openSync(path, flags, mode);
      disk.fds.set(fd, String(path));
      return fd;
    }) as typeof fs.openSync,
    closeSync: ((fd) => {
      disk.fds.delete(fd);
      fs.closeSync(fd);
    }) as typeof fs.closeSync,
    writeSync: ((fd: number, buffer: Uint8Array, offset: number) => {
      if (!refused(disk.fds.get(fd))) return fs.writeSync(fd, buffer, offset);
      const half = (buffer.length - offset) >> 1;
      if (half > 0) fs.writeSync(fd, buffer, offset, half);
      throw enospc("write", fd);
    }) as typeof fs.writeSync,
  };
  return { ...mocked, default: mocked };
});

const Counter = entity("counter", { n: "u32" });
const schema = defineSchema({ state: Counter });
const MAPS = { collections: { maps: { files: { data: {} } } } };

/** Adds a message's `add` to its count and answers with it; its fetch writes player data or an entry with a file. */
const counting = defineRoom({
  schema,
  onMessage(msg, { room, connection }) {
    room.state.n += (msg as { add: number }).add;
    room.send(connection, { n: room.state.n });
  },
  async fetch(request, { room }) {
    const m = (await request.json()) as { do: string };
    try {
      if (m.do === "set") return Response.json(await room.playerData("ada").set("save", "x".repeat(32 * 1024)));
      if (m.do === "put") return Response.json(await room.collection("maps").put({ id: "m1", value: 1, files: { data: new TextEncoder().encode("hello") } }));
      return Response.json((await room.collection("maps").get("m1")) ?? null);
    } catch (e) {
      if (e instanceof DataError) return Response.json({ code: e.code });
      throw e;
    }
  },
});

const dirs: string[] = [];
function tempDir(): string {
  disk.dir = mkdtempSync(join(tmpdir(), "irt-full-"));
  dirs.push(disk.dir);
  return disk.dir;
}

afterEach(() => {
  disk.full = false;
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function logged(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((c) => String(c[0]));
}

const enospc = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });

it("counts only a disk out of space as a write to fail on its own, not a failing or read-only one", () => {
  expect(diskFault(enospc())).toBe("ENOSPC");
  expect(diskFault(Object.assign(new Error("quota"), { code: "EDQUOT" }))).toBe("EDQUOT");
  expect(diskFault(Object.assign(new Error("io"), { code: "EIO" }))).toBeUndefined();
  expect(diskFault(Object.assign(new Error("ro"), { code: "EROFS" }))).toBeUndefined();
  expect(diskFault(Object.assign(new Error("full"), { code: "ERR_SQLITE_ERROR", errcode: 13, errstr: "database or disk is full" }))).toBe("database or disk is full");
  expect(diskFault(Object.assign(new Error("io"), { code: "ERR_SQLITE_ERROR", errcode: 10 | (3 << 8), errstr: "disk I/O error" }))).toBeUndefined();
});

describe("a room whose state the disk refuses", () => {
  it("keeps running, logs once and then every 10 minutes, and saves a base when it asks again, so its stored state is whole", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const infos = vi.spyOn(console, "log").mockImplementation(() => {});
    const room = testRoom(counting);
    const alice = await room.connect({ player: "alice" });
    alice.send({ add: 5 });
    await room.settle();
    expect(room.stored().state).toMatchObject({ n: 5 });

    const storage = room.host.storage;
    const { append, writeBase } = storage;
    storage.append = () => {
      throw enospc();
    };
    storage.writeBase = () => {
      throw enospc();
    };
    alice.send({ add: 2 });
    alice.send({ add: 3 });
    await room.settle();
    expect(alice.messages.map((m) => m.message)).toEqual([{ n: 5 }, { n: 7 }, { n: 10 }]);
    // The retries find the disk still full, which is logged again only after 10 minutes.
    await room.host.advance(10_000);
    const line = (msg: string) => JSON.stringify({ level: "error", project: room.host.project, room: room.id, msg });
    const first = line("room state wasn't saved: ENOSPC; the room keeps it in memory and saves it once the disk has space");
    expect(logged(errors).filter((l) => l.includes("saved"))).toEqual([first]);
    await room.host.advance(10 * 60_000);
    expect(logged(errors).filter((l) => l.includes("saved"))).toEqual([first, line("room state still isn't saved: ENOSPC")]);
    expect(room.stored().state).toMatchObject({ n: 5 });
    expect(() => room.host.parent.restoreState(room.host.project, room.id, { base: new Uint8Array(0), log: [] })).toThrow(/isn't saved/);
    expect(room.status).toBe("active");

    storage.append = append;
    storage.writeBase = writeBase;
    alice.send({ add: 1 });
    await room.settle();
    // Batches after a lost one would build on state the log doesn't have.
    expect(room.stored().state).toMatchObject({ n: 5 });
    await room.host.advance(10_000);
    expect(room.stored().state).toMatchObject({ n: 11 });
    expect(logged(infos)).toContain(JSON.stringify({ level: "info", project: room.host.project, room: room.id, msg: "room state saved again" }));
    alice.send({ add: 1 });
    await room.settle();
    expect(room.stored().state).toMatchObject({ n: 12 });
  });

  it("hibernates and wakes from the state the disk refused, and saves it once the disk has space", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const room = testRoom(counting);
    const alice = await room.connect({ player: "alice" });
    alice.send({ add: 5 });
    await room.settle();

    const storage = room.host.storage;
    const { append, writeBase, writeRecord } = storage;
    storage.append = () => {
      throw enospc();
    };
    storage.writeBase = () => {
      throw enospc();
    };
    storage.writeRecord = () => {
      throw enospc();
    };
    alice.send({ add: 2 });
    await room.settle();
    await alice.close();
    await room.hibernate();
    expect(room.stored().state).toMatchObject({ n: 5 });
    await room.wake();
    expect(room.live.state.n).toBe(7);
    const generation = () => room.host.parent.runningRooms().find((r) => r.id === room.id)!.generation;
    const before = generation();
    await room.hibernate();
    await room.wake();
    expect(generation()).toBe(before + 1);
    expect(room.live.state.n).toBe(7);
    await room.hibernate();

    storage.append = append;
    storage.writeBase = writeBase;
    storage.writeRecord = writeRecord;
    await room.host.advance(10_000);
    expect(room.stored().state).toMatchObject({ n: 7 });
  });

  it("keeps the refused base through a wake that fails, so the next wake has it too", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    let failWake = false;
    const def = defineRoom({
      schema,
      onWake() {
        if (failWake) {
          failWake = false;
          throw new Error("onWake failed");
        }
      },
      onMessage(msg, { room }) {
        room.state.n += (msg as { add: number }).add;
      },
    });
    const room = testRoom(def);
    const alice = await room.connect({ player: "alice" });
    alice.send({ add: 5 });
    await room.settle();
    const { full, restore } = fill(room.host.storage);
    full();
    alice.send({ add: 2 });
    await room.settle();
    await alice.close();
    await room.hibernate();
    failWake = true;
    await expect(room.wake()).rejects.toThrow();
    await room.wake();
    expect(room.live.state.n).toBe(7);
    restore();
    await room.host.advance(10_000);
    expect(room.stored().state).toMatchObject({ n: 7 });
  });

  it("retries in one pass that stops at the first refusal, and keeps rooms running past the cap", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const a = testRoom(counting);
    const b = a.host.room("b");
    const c = a.host.room("c");
    for (const r of [a, b, c]) await r.wake();
    const storage = a.host.storage;
    const { full, restore } = fill(storage);
    full();
    let writes = 0;
    const refuse = storage.writeBase;
    storage.writeBase = (...args) => {
      writes++;
      refuse.apply(storage, args);
    };
    await a.hibernate();
    await b.hibernate();
    writes = 0;
    await a.host.advance(10_000);
    expect(writes).toBe(1);

    Object.assign(a.host.parent, { unsavedCap: 1 });
    a.host.parent.hibernate(a.host.project, "c");
    await a.host.advance(100);
    expect(c.status).toBe("active");
    restore();
    await a.host.advance(10_000);
    await c.hibernate();
    expect(c.status).toBe("hibernated");
  });

  it("tries the refused state once more as the room host closes, and names the rooms it loses", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const a = testRoom(counting);
    const b = a.host.room("b");
    for (const r of [a, b]) await r.wake();
    const { full, restore } = fill(a.host.storage);
    full();
    await a.hibernate();
    const drained = a.host.parent.drain();
    await a.host.advance(100);
    await drained;
    restore();
    // The disk has space again for one of the two.
    let once = true;
    const writeBase = a.host.storage.writeBase;
    a.host.storage.writeBase = (project, id, ...rest) => {
      if (id === "b" || !once) throw enospc();
      once = false;
      writeBase.call(a.host.storage, project, id, ...rest);
    };
    a.host.parent.close();
    expect(a.host.storage.load(a.host.project, a.id).base.length).toBeGreaterThan(0);
    expect(logged(errors).at(-1)).toBe(JSON.stringify({ level: "error", msg: `the disk refused these rooms' latest state, which is lost as the room host closes: ${a.host.project}/b` }));
  });
});

// Makes a MemoryStorage refuse every room state write, as a full disk would, until restored.
function fill(storage: { append: unknown; writeBase: unknown; writeRecord: unknown }) {
  const kept = { append: storage.append, writeBase: storage.writeBase, writeRecord: storage.writeRecord };
  const refuse = () => {
    throw enospc();
  };
  return {
    full: () => Object.assign(storage, { append: refuse, writeBase: refuse, writeRecord: refuse }),
    restore: () => Object.assign(storage, kept),
  };
}

describe("DiskStorage on a full disk", () => {
  function storage() {
    return new DiskStorage(tempDir());
  }
  const record = { created: 1, generation: 1, public: false, meta: null, joinCode: null };

  it("keeps the log whole when an append is cut short, so later appends still read back", () => {
    const s = storage();
    s.writeRecord("p", "r", record);
    s.append("p", "r", new Uint8Array([1, 2, 3]));
    disk.full = true;
    expect(() => s.append("p", "r", new Uint8Array(100).fill(9))).toThrow(/ENOSPC/);
    disk.full = false;
    s.append("p", "r", new Uint8Array([4]));
    expect(s.load("p", "r").log).toEqual([new Uint8Array([1, 2, 3]), new Uint8Array([4])]);
  });

  it("keeps the last base, log and record when writing them fails, leaving no partial files", () => {
    const s = storage();
    s.writeRecord("p", "r", record);
    s.writeBase("p", "r", new Uint8Array([1]));
    s.append("p", "r", new Uint8Array([2]));
    disk.full = true;
    expect(() => s.writeBase("p", "r", new Uint8Array(100), [new Uint8Array(100)])).toThrow(/ENOSPC/);
    expect(() => s.writeRecord("p", "r", { ...record, generation: 2 })).toThrow(/ENOSPC/);
    disk.full = false;
    expect(s.load("p", "r")).toEqual({ base: new Uint8Array([1]), log: [new Uint8Array([2])] });
    expect(s.record("p", "r")).toEqual(record);
    expect(readdirSync(join(disk.dir, "rooms", "p", "r")).sort()).toEqual(["base", "log", "record.json"]);
    s.writeBase("p", "r", new Uint8Array([3]), [new Uint8Array([4]), new Uint8Array([5])]);
    expect(s.load("p", "r")).toEqual({ base: new Uint8Array([3]), log: [new Uint8Array([4]), new Uint8Array([5])] });
  });

  it("never pairs a base with a log it didn't come with, wherever a crash cuts a base switch short", () => {
    const s = storage();
    const dir = join(disk.dir, "rooms", "p", "r");
    const path = (name: string) => join(dir, name);
    s.writeBase("p", "r", new Uint8Array([1]));
    s.append("p", "r", new Uint8Array([2]));
    // As writeBase leaves it after renaming the log aside: the old base, the new one beside it.
    writeFileSync(path("base.tmp"), new Uint8Array([3]));
    renameSync(path("log"), path("log.old"));
    expect(s.load("p", "r")).toEqual({ base: new Uint8Array([3]), log: [] });
    // After renaming the base in, before dropping the old log.
    s.append("p", "r", new Uint8Array([4]));
    writeFileSync(path("base.tmp"), new Uint8Array([5]));
    renameSync(path("log"), path("log.old"));
    renameSync(path("base.tmp"), path("base"));
    expect(s.load("p", "r")).toEqual({ base: new Uint8Array([5]), log: [] });
    expect(readdirSync(dir).sort()).toEqual(["base"]);
    // A restored state's log, before and after the base is renamed in.
    const framed = (b: number[]) => Buffer.concat([Buffer.from([b.length, 0, 0, 0]), Buffer.from(b)]);
    for (const baseIn of [false, true]) {
      s.append("p", "r", new Uint8Array([6]));
      writeFileSync(path("base.tmp"), new Uint8Array([7]));
      writeFileSync(path("log.tmp"), Buffer.concat([framed([8]), framed([9])]));
      renameSync(path("log"), path("log.old"));
      if (baseIn) renameSync(path("base.tmp"), path("base"));
      expect(s.load("p", "r")).toEqual({ base: new Uint8Array([7]), log: [new Uint8Array([8]), new Uint8Array([9])] });
      expect(readdirSync(dir).sort()).toEqual(["base", "log"]);
    }
  });

  it("fails a join code write rather than trying other codes forever, and leaves no empty code", () => {
    const s = storage();
    s.writeCode("p", "AAAAAA", "r1");
    expect(s.writeCode("p", "AAAAAA", "r2")).toBe(false);
    disk.full = true;
    expect(() => s.writeCode("p", "BBBBBB", "r2")).toThrow(/ENOSPC/);
    disk.full = false;
    expect(s.code("p", "BBBBBB")).toBeUndefined();
    expect(s.code("p", "AAAAAA")).toBe("r1");
  });
});

describe("irt dev's room host on a full disk", () => {
  const servers: LocalServer[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.close();
  });

  async function start() {
    const server = await startLocalServer({ room: counting, dataDir: tempDir(), port: 0, inspector: true, project: "demo", autosaveInterval: 20, settings: { data: MAPS, players: { quickJoin: true } } });
    servers.push(server);
    return server;
  }

  async function fetchRoom(server: LocalServer, body: unknown): Promise<unknown> {
    const res = await fetch(`${server.url}/v1/projects/demo/rooms/r1/fetch`, { method: "POST", body: JSON.stringify(body) });
    return res.json();
  }

  it("keeps rooms running and fails only the writes: data with E_UNAVAILABLE, new rooms with 503 and 1013", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const server = await start();
    const client = await connect(`${server.url}/demo/r1`, { schema });
    const replies: unknown[] = [];
    client.addEventListener("message", (e) => replies.push(e.data));
    client.send({ add: 5 });
    await until(() => replies.length === 1);

    disk.full = true;
    // node:sqlite writes past node:fs, so the data file is held to the pages it has.
    const db = (server.parent.data as unknown as { db: DatabaseSync }).db;
    const pages = Object.values(db.prepare("PRAGMA page_count").get()!)[0] as number;
    db.exec(`PRAGMA max_page_count = ${pages}`);
    expect(await fetchRoom(server, { do: "set" })).toEqual({ code: "E_UNAVAILABLE" });
    expect(await fetchRoom(server, { do: "set" })).toEqual({ code: "E_UNAVAILABLE" });
    db.exec("PRAGMA max_page_count = 1073741823");
    expect(await fetchRoom(server, { do: "put" })).toEqual({ code: "E_UNAVAILABLE" });
    expect(await fetchRoom(server, { do: "get" })).toBeNull();

    const quick = await fetch(`${server.url}/v1/quick-join`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project: "demo" }) });
    expect(quick.status).toBe(503);
    expect(await quick.json()).toMatchObject({ code: "unavailable" });
    expect(await hello(server, "r2")).toMatchObject({ closed: 1013, reason: expect.stringContaining("ENOSPC") });
    const save = await fetch(`${server.url}/v1/dev/rooms/demo/r1/saves`, { method: "POST" });
    expect(save.status).toBe(503);

    client.send({ add: 2 });
    await until(() => replies.length === 2);
    expect(replies).toEqual([{ n: 5 }, { n: 7 }]);
    // The inspector reads a hibernated room's state from the base the disk refused.
    expect((await fetch(`${server.url}/v1/dev/rooms/demo/r1/hibernate`, { method: "POST" })).status).toBe(200);
    await until(() => server.parent.status("demo", "r1") === "hibernated");
    const stored = (await (await fetch(`${server.url}/v1/dev/rooms/demo/r1/stored`)).json()) as { state: unknown };
    expect(stored.state).toMatchObject({ n: 7 });
    const rooms = (await (await fetch(`${server.url}/v1/projects/demo/rooms/r1`)).json()) as { stateBytes: number };
    expect(rooms.stateBytes).toBeGreaterThan(0);
    // A line a minute at most for data and files and for new rooms, and one per room for saves.
    // An automatic save is tried only once the stored state changes, if it hadn't run before the
    // disk filled.
    const count = (part: string) => logged(errors).filter((l) => l.includes(part)).length;
    await until(() => count("room state wasn't saved") > 0);
    await new Promise((r) => setTimeout(r, 100));
    expect([count("a data call failed") + count("a file wasn't stored"), count("wasn't created"), count("room state wasn't saved")]).toEqual([1, 1, 1]);
    expect(count("automatic saved state")).toBeLessThanOrEqual(1);

    disk.full = false;
    expect(await fetchRoom(server, { do: "put" })).toEqual({ id: "m1", version: 1 });
    const files = readdirSync(join(disk.dir, "files"), { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    expect(files.map((f) => readFileSync(join(f.parentPath, f.name), "utf8"))).toEqual(["hello"]);
    const saves = join(disk.dir, "dev", "saves", "demo", "r1");
    for (const f of readdirSync(saves).filter((n) => n.endsWith(".json"))) expect(() => JSON.parse(readFileSync(join(saves, f), "utf8"))).not.toThrow();
    client.close();
  });

  it("leaves no join code behind for a room whose record the disk refused", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const server = await start();
    disk.full = /record\.json/;
    const res = await fetch(`${server.url}/v1/rooms`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project: "demo", joinCode: true }) });
    expect(res.status).toBe(503);
    expect(readdirSync(join(disk.dir, "codes", "demo"))).toEqual([]);
  });
});

/** Says hello to `room` over WebSocket and returns the close code and reason, or "welcome". */
function hello(server: LocalServer, room: string): Promise<"welcome" | { closed: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${server.url.replace(/^http/, "ws")}/demo/${room}`);
    ws.on("open", () => ws.send(encodeClient({ type: "hello", version: PROTOCOL_VERSION, project: "demo", room, token: "", schemaHash: schema.hash })));
    ws.on("message", (data: Buffer) => {
      if (decodeServer(new Uint8Array(data)).type !== "welcome") return;
      resolve("welcome");
      ws.close();
    });
    ws.on("close", (code, reason) => resolve({ closed: code, reason: reason.toString() }));
    ws.on("error", reject);
  });
}

async function until(test: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}
