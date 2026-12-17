import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeClient, FLAG_JSON, PROTOCOL_VERSION } from "@irtio/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { decodeFrame, encodeFrame, FrameReader, type HostFrame, type ParentFrame, ROOM_HOST_VERSION } from "./frames.js";
import { defineSchema } from "./index.js";

interface Line {
  stream: "stdout" | "stderr";
  room?: string;
  type?: string;
  level?: string;
  text: string;
}

/** Each line a child wrote, with the room and type of a tagged one. */
function lines(out: { stdout: string; stderr: string }): Line[] {
  const all: Line[] = [];
  for (const stream of ["stdout", "stderr"] as const) {
    for (const raw of out[stream].split("\n")) {
      if (!raw) continue;
      let v: { room?: unknown; type?: unknown; console?: unknown; level?: unknown } | undefined;
      try {
        v = JSON.parse(raw);
      } catch {
        // Not JSON, so not tagged.
      }
      if (typeof v?.console === "string") all.push({ stream, room: v.room as string, type: v.type as string, ...(typeof v.level === "string" && { level: v.level }), text: v.console });
      else all.push({ stream, text: raw });
    }
  }
  return all;
}

describe("room output in a room host", () => {
  const children: ChildProcess[] = [];
  const dirs: string[] = [];
  afterEach(() => {
    for (const c of children.splice(0)) c.kill("SIGKILL");
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("tags what each room's code prints with its room, in timers and after awaits, and leaves module output untagged", async () => {
    // Inside the package, so the rooms' import of @irtio/room resolves to the workspace's source.
    const cache = fileURLToPath(new URL("../node_modules/.cache/", import.meta.url));
    mkdirSync(cache, { recursive: true });
    const dir = mkdtempSync(join(cache, "irt-output-"));
    dirs.push(dir);
    mkdirSync(join(dir, "room"));
    writeFileSync(
      join(dir, "room", "default.ts"),
      `import { defineRoom } from "@irtio/room";
console.log("loaded");
setInterval(() => console.log("shared timer"), 20);
export default defineRoom({
  onCreate({ room }) {
    console.log("created " + room.id);
    console.log("one\\ntwo");
    console.error("to stderr " + "x".repeat(4085) + "\\u{1F600}");
    process.stdout.write(Buffer.from("buffer write"));
    process.stdout.write("6869", "hex");
    console.debug("level debug");
    console.info("level info");
    console.warn("level warn");
    process.stderr.write("level none\\n");
    setInterval(() => console.log("timer " + room.id), 10);
    void (async () => {
      await new Promise((r) => setTimeout(r, 5));
      console.log("after await " + room.id);
    })();
    room.setAlarm(room.now() + 100);
  },
  onMessage(_message, { room }) {
    console.log("message " + room.id);
  },
  async fetch(_request, { room }) {
    await new Promise((r) => setTimeout(r, 5));
    console.log("request " + room.id);
    return Response.json({});
  },
  async onAlarm(_alarm, { room }) {
    await Promise.resolve();
    console.log("alarm " + room.id);
  },
});
`,
    );
    writeFileSync(
      join(dir, "room", "match.ts"),
      `import { defineRoom } from "@irtio/room";
export default defineRoom({ tickRate: 20,
  onTick({ room }) {
    if (room.tick < 20) console.log("tick " + room.id);
    else throw new Error("tick twenty");
  },
});
`,
    );
    writeFileSync(join(dir, "irt-build.json"), JSON.stringify({ format: 2, types: { default: { entry: "default.ts" }, match: { entry: "match.ts" } } }));
    const sockets = mkdtempSync(join(tmpdir(), "irt-output-"));
    dirs.push(sockets);
    // Node listens on a path only as a named pipe on Windows, which the room host connects to the same way.
    const path = process.platform === "win32" ? String.raw`\\.\pipe` + `\\${basename(sockets)}` : join(sockets, "room-host.sock");

    const frames: HostFrame[] = [];
    let peer: Socket | undefined;
    const server = createServer((s) => {
      peer = s;
      const reader = new FrameReader();
      s.on("data", (chunk) => {
        for (const body of reader.push(chunk)) frames.push(decodeFrame(body) as HostFrame);
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    const viteNode = fileURLToPath(new URL("../../../node_modules/vite-node/dist/cli.mjs", import.meta.url));
    const config = fileURLToPath(new URL("../vitest.config.ts", import.meta.url));
    const bin = fileURLToPath(new URL("./bin.ts", import.meta.url));
    const child = spawn(process.execPath, [viteNode, "-c", config, bin, "--", dir], { env: { ...process.env, IRT_ROOM_HOST_SOCKET: path }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    const out = { stdout: "", stderr: "" };
    child.stdout.on("data", (d) => (out.stdout += d));
    child.stderr.on("data", (d) => (out.stderr += d));
    const until = async (done: () => boolean) => {
      const deadline = Date.now() + 15_000;
      while (!done()) {
        if (Date.now() > deadline) throw new Error(`timed out: ${JSON.stringify(out)}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    await until(() => frames.some((f) => f.type === "room-host-hello"));
    const send = (f: ParentFrame) => peer!.write(encodeFrame(f));
    send({ type: "parent-hello", version: ROOM_HOST_VERSION });
    const start = (id: string, roomType: string): ParentFrame => ({ type: "start-room", room: { project: "p", id, generation: 1 }, base: new Uint8Array(0), log: [], joinCode: null, maxSpeakers: null, roomType });
    send(start("a1", "default"));
    send(start("m1", "match"));
    await until(() => frames.filter((f) => f.type === "room-started").length === 2);
    const started = lines(out).length;
    // While m1 ticks, a1 takes a connection, a message, a server API request and its alarm.
    const a1 = { project: "p", id: "a1", generation: 1 };
    send({ type: "open", room: a1, connection: 1, player: "alice", meta: "", schemaHash: defineSchema({}).hash, client: { protocol: PROTOCOL_VERSION, resume: 0 } });
    send({ type: "data", room: a1, connection: 1, flags: 0, payload: encodeClient({ type: "message", flags: FLAG_JSON, payload: new TextEncoder().encode("{}") }) });
    send({ type: "api", room: a1, request: 1, call: JSON.stringify({ type: "fetch", method: "GET", path: "/", query: "", headers: [], body: null }) });
    await until(() => frames.some((f) => f.type === "room-stopped") && lines(out).slice(started).some((l) => l.text === "shared timer"));
    await until(() => ["after await a1", "message a1", "request a1", "alarm a1"].every((t) => lines(out).some((l) => l.text === t)));

    const all = lines(out);
    const tagged = (room: string) => all.filter((l) => l.room === room);
    expect(all.find((l) => l.text === "loaded")).toEqual({ stream: "stdout", text: "loaded" });
    expect(all.filter((l) => l.text === "shared timer").every((l) => l.room === undefined)).toBe(true);
    const a = tagged("a1");
    expect(a.every((l) => l.type === "default")).toBe(true);
    expect(a.filter((l) => l.stream === "stdout").slice(0, 5).map((l) => [l.text, l.level])).toEqual([
      ["created a1", "info"],
      ["one", "info"],
      ["two", "info"],
      ["buffer write", undefined],
      ["hi", undefined],
    ]);
    // Each console method's level; a direct write has none, for the host daemon to take from its stream.
    expect(a.filter((l) => l.text.startsWith("level ")).map((l) => [l.text, l.stream, l.level])).toEqual([
      ["level debug", "stdout", "debug"],
      ["level info", "stdout", "info"],
      ["level warn", "stderr", "warn"],
      ["level none", "stderr", undefined],
    ]);
    const long = a.filter((l) => l.stream === "stderr" && !l.text.startsWith("level "));
    expect(long).toHaveLength(1);
    // The cut splits the emoji's surrogate pair, which becomes U+FFFD rather than a lone surrogate.
    expect(long[0]!.text).toHaveLength(4096);
    expect(long[0]!.text.endsWith("x\uFFFD")).toBe(true);
    expect(long[0]!.level).toBe("error");
    for (const t of ["after await a1", "message a1", "request a1", "alarm a1"]) expect(a.some((l) => l.text === t), t).toBe(true);
    expect(a.filter((l) => l.text === "timer a1").length).toBeGreaterThan(2);
    const m = tagged("m1");
    expect(m.every((l) => l.type === "match")).toBe(true);
    expect(m.filter((l) => l.text === "tick m1").length).toBe(19);
    expect(all.some((l) => l.room === undefined && (l.text.includes("timer a1") || l.text.includes("tick m1")))).toBe(false);
    expect(all.filter((l) => l.text.endsWith(" a1") && l.room !== "a1")).toEqual([]);
    expect(all.filter((l) => l.text.endsWith(" m1") && l.room !== "m1")).toEqual([]);
    // The room SDK's own error line for the throw, tagged with the room as well as naming it.
    const error = m.find((l) => l.stream === "stderr" && l.text.startsWith("{"));
    expect(JSON.parse(error!.text)).toMatchObject({ level: "error", project: "p", room: "m1", msg: "room stopped", hook: "onTick" });
    expect(error!.level).toBe("error");
    server.close();
  }, 30_000);
});
