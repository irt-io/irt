import { mkdtempSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "../api.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, RESULT_BUDGET } from "./server.js";

interface Call {
  method: string;
  path: string;
  auth: string | undefined;
  body: unknown;
}

let api: Server;
let apiUrl: string;
const calls: Call[] = [];
let bigState = false;

function reply(method: string, url: string, body: unknown): { status: number; json?: unknown } {
  const [path, search] = url.split("?");
  const query = new URLSearchParams(search);
  switch (`${method} ${path}`) {
    case "GET /me":
      return { status: 200, json: { user: { login: "ada", name: "Ada" }, tenant: { name: "ada", suspended: false }, credits: 12.5, admin: false } };
    case "GET /projects":
      return { status: 200, json: { projects: [{ slug: "demo", name: "Demo" }] } };
    case "GET /projects/demo":
      return {
        status: 200,
        json: { slug: "demo", name: "Demo", region: "eu", liveBuild: "b2", settings: { rooms: { buildUpdate: "hibernate" } }, declaredBy: {} },
      };
    case "GET /projects/demo/build-jobs":
      return { status: 200, json: { jobs: [{ id: "j1", kind: "deploy", state: "failed", sha: "a1b2c3d4e5", error: "the build exited with 1" }] } };
    case "GET /projects/demo/build-jobs/j1/log":
      return {
        status: 200,
        json: {
          lines: query.get("after") === "0" ? [{ seq: 1, at: "2026-12-01T10:00:03Z", step: "build", line: "error TS2304" }] : [],
          next: 1,
          state: "failed",
          truncated: false,
        },
      };
    case "GET /projects/demo/build-jobs/j1/tests":
      return {
        status: 200,
        json: {
          tests: [
            { file: "src/room.test.ts", name: "race > counts a lap", status: "failed", message: "expected 2 to be 3" },
            { file: "src/room.test.ts", name: "race > starts", status: "passed", message: null },
          ],
        },
      };
    case "POST /projects/demo/build-jobs":
      return { status: 201, json: { id: "j2", sha: (body as { sha?: string })?.sha ?? "f00dfacebead", state: "queued", error: null } };
    case "GET /projects/demo/builds":
      return {
        status: 200,
        json: {
          builds: [
            {
              id: "b3",
              types: { default: { schemaHash: "0x1", stateVersion: 2, schema: { huge: "x".repeat(50_000) } }, chat: { schemaHash: "0x9437de34", native: true } },
              createdAt: "2026-11-03T00:00:00Z",
              live: false,
            },
            { id: "b2", types: { default: { schemaHash: "0x1", stateVersion: 2, schema: {} } }, createdAt: "2026-11-02T00:00:00Z", live: true },
            { id: "b1", types: { default: { schemaHash: "0x0", stateVersion: 1, schema: {} } }, createdAt: "2026-11-01T00:00:00Z", live: false },
          ],
        },
      };
    case "GET /projects/demo/rooms":
      if (query.get("status") === "all") {
        if (!query.has("cursor")) return { status: 200, json: { rooms: [{ id: "r1", status: "active", players: 2 }], cursor: "r1" } };
        return { status: 200, json: { rooms: [{ id: "r3", status: "hibernated", players: 0 }], cursor: null } };
      }
      if (!query.has("cursor")) return { status: 200, json: { rooms: [{ id: "r1", status: "active", players: 2 }], cursor: "c2" } };
      return { status: 200, json: { rooms: [{ id: "r2", status: "active", players: 3 }], cursor: null } };
    case "GET /projects/demo/rooms/r1":
      return { status: 200, json: { id: "r1", status: "hibernated", build: "b2", players: 0 } };
    case "GET /projects/demo/rooms/r1/state":
      return { status: 200, json: bigState ? { log: Array.from({ length: 5000 }, (_, i) => `move ${i}`) } : { round: 3 } };
    case "GET /projects/demo/logs": {
      const lines = [
        { at: "2026-11-04T10:00:00Z", room: "r1", roomType: "default", stream: "stdout", line: "started" },
        { at: "2026-11-04T10:00:01Z", room: "r2", roomType: "match", stream: "stderr", line: "boom" },
        { at: "2026-11-04T10:00:01Z", room: null, roomType: null, stream: "stdout", line: "loaded" },
        { at: "2026-11-04T10:00:02Z", room: "r1", roomType: "default", stream: "stdout", line: "tick" },
      ];
      const room = query.get("room");
      return { status: 200, json: { lines: room ? lines.filter((l) => l.room === room) : lines } };
    }
    case "GET /projects/demo/usage":
      return { status: 200, json: { from: query.get("from"), to: query.get("to"), cost: 0.42, days: [] } };
    case "GET /projects/demo/bans":
      return { status: 200, json: { bans: [] } };
    case "POST /projects/demo/rooms":
      return { status: 201, json: { id: "r9", status: "active", joinCode: "ABC234" } };
    case "DELETE /projects/demo/rooms/r1":
      return { status: 204 };
    case "POST /projects/demo/rooms/r1/fetch/reset":
      return { status: 200, json: { reset: body } };
    case "POST /projects/demo/rooms/r1/messages":
      return { status: 200, json: { ok: true, got: (body as { message: unknown }).message } };
    case "POST /projects/demo/builds/b1/live":
      return { status: 200, json: { live: true } };
    case "POST /projects/demo/bans":
      return { status: 201, json: { ...(body as object), createdAt: "now" } };
    default:
      if (path!.startsWith("/projects/demo/rooms/")) return { status: 404, json: { code: "not_found", detail: "room not found" } };
      if (path!.startsWith("/projects/")) return { status: 404, json: { code: "not_found", detail: "project not found" } };
      return { status: 404, json: { code: "not_found", detail: `no route ${method} ${path}` } };
  }
}

beforeAll(async () => {
  api = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString();
      const body = text ? JSON.parse(text) : undefined;
      calls.push({ method: req.method!, path: req.url!, auth: req.headers.authorization, body });
      const r = reply(req.method!, req.url!, body);
      res.writeHead(r.status, r.json ? { "content-type": "application/json" } : {}).end(r.json ? JSON.stringify(r.json) : undefined);
    });
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(() => api.close());

async function connect(opts: { allowWrites?: boolean; token?: string; project?: string | null } = {}) {
  const env: Record<string, string> = { HOME: mkdtempSync(join(tmpdir(), "irt-mcp-")), IRT_API_URL: apiUrl };
  if (opts.token !== "") env.IRT_TOKEN = opts.token ?? "irt_key_test";
  const io = { cwd: tmpdir(), env, out: () => {}, err: () => {} };
  const server = createServer({
    request: (method, path, o) => request(io, method, path, o),
    project: async () => {
      if (opts.project === null) throw new Error("no irt.config.ts here or in a parent directory");
      return opts.project ?? "demo";
    },
    allowWrites: opts.allowWrites ?? false,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    calls.length = 0;
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { type: string; text: string }[]).map((c) => c.text).join("\n");
    return { text, isError: r.isError === true, calls: [...calls] };
  };
  return { client, call };
}

const READ_TOOLS = [
  "whoami",
  "list_projects",
  "project_status",
  "list_builds",
  "list_rooms",
  "get_room",
  "get_room_state",
  "tail_logs",
  "usage",
  "list_bans",
  "list_build_jobs",
  "get_build_job_log",
  "get_build_job_tests",
];
const WRITE_TOOLS = ["create_room", "delete_room", "send_room_message", "fetch_room", "start_build_job", "make_build_live", "ban_player", "unban_player"];

describe("tools", () => {
  it("offers only read-only tools, and says how to turn on writes, unless writes are allowed", async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name)).toEqual(READ_TOOLS);
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint, t.name).toBe(true);
      expect(t.description!.length, t.name).toBeGreaterThan(40);
    }
    expect(client.getInstructions()).toContain("irt mcp --allow-writes");

    const writer = await connect({ allowWrites: true });
    const all = (await writer.client.listTools()).tools;
    expect(all.map((t) => t.name)).toEqual([...READ_TOOLS, ...WRITE_TOOLS]);
    expect(all.find((t) => t.name === "delete_room")!.annotations?.destructiveHint).toBe(true);
    expect(writer.client.getInstructions()).toContain("Confirm with the user");
  });

  it("refuses a write tool when writes aren't allowed", async () => {
    const { call } = await connect();
    const r = await call("delete_room", { id: "r1" });
    expect(r.isError).toBe(true);
    expect(r.calls).toEqual([]);
  });
});

describe("project tools", () => {
  it("shows a project's status with the CLI's credentials", async () => {
    const { call } = await connect();
    const r = await call("project_status");
    expect(r.isError).toBe(false);
    const status = JSON.parse(r.text);
    expect(status.project.slug).toBe("demo");
    expect(status.liveBuild).toEqual({ id: "b2", types: { default: { schemaHash: "0x1", stateVersion: 2 } }, createdAt: "2026-11-02T00:00:00Z", live: true });
    expect(status.active).toEqual({ rooms: 2, players: 5 });
    expect(r.calls.every((c) => c.auth === "Bearer irt_key_test")).toBe(true);
  });

  it("acts on the project it's given instead of the default", async () => {
    const { call } = await connect({ project: null });
    const r = await call("list_bans", { project: "demo" });
    expect(r.text).toBe("no bans");
    expect(r.calls.map((c) => c.path)).toEqual(["/projects/demo/bans"]);
  });

  it("lists builds newest first without their schemas", async () => {
    const { call } = await connect();
    const r = await call("list_builds", { limit: 2 });
    const builds = JSON.parse(r.text.split("\n\n")[0]!);
    expect(builds.map((b: { id: string }) => b.id)).toEqual(["b3", "b2"]);
    expect(builds[0].types).toEqual({ default: { schemaHash: "0x1", stateVersion: 2 }, chat: { schemaHash: "0x9437de34", native: true } });
    expect(r.text).toContain("1 older builds not shown");
  });

  it("lists rooms a page at a time with the cursor for the next", async () => {
    const { call } = await connect();
    const first = await call("list_rooms", { status: "all" });
    expect(first.text).toBe('{"id":"r1","status":"active","players":2}\n\nMore rooms: call again with cursor "r1".');
    expect(first.calls[0]!.path).toBe("/projects/demo/rooms?status=all");
    const second = await call("list_rooms", { status: "all", cursor: "r1" });
    expect(second.text).toBe('{"id":"r3","status":"hibernated","players":0}');
    const bad = await call("list_rooms", { status: "all", public: true });
    expect(bad.isError).toBe(true);
    expect(bad.calls).toEqual([]);
  });

  it("reads a room and its state, cutting a state too large for one result", async () => {
    const { call } = await connect();
    expect(JSON.parse((await call("get_room", { id: "r1" })).text).status).toBe("hibernated");
    expect(JSON.parse((await call("get_room_state", { id: "r1" })).text)).toEqual({ round: 3 });
    bigState = true;
    try {
      const big = await call("get_room_state", { id: "r1" });
      expect(big.text.length).toBeLessThanOrEqual(RESULT_BUDGET);
      expect(big.text).toMatch(/\[cut at \d+ of \d+ characters; .*fetch_room/);
    } finally {
      bigState = false;
    }
  });

  it("answers a missing room or project with how to find the right one", async () => {
    const { call } = await connect();
    const room = await call("get_room", { id: "gone" });
    expect(room.isError).toBe(true);
    expect(room.text).toBe('room not found; check the room ID gone with list_rooms {"project": "demo", "status": "all"}; deleted rooms are gone for good');
    const project = await call("project_status", { project: "nope" });
    expect(project.text).toBe("project not found; check the slug nope with list_projects");
  });

  it("tails the newest log lines, for one room and since a duration", async () => {
    const { call } = await connect();
    const before = Date.now();
    const r = await call("tail_logs", { room: "r1", since: "15m", lines: 1 });
    expect(r.text).toBe("[1 earlier lines not shown; narrow with since or room]\n2026-11-04T10:00:02Z r1 stdout tick");
    const since = Date.parse(new URL(r.calls[0]!.path, apiUrl).searchParams.get("since")!);
    expect(Math.abs(before - 15 * 60_000 - since)).toBeLessThan(5_000);
    expect(new URL(r.calls[0]!.path, apiUrl).searchParams.get("room")).toBe("r1");
    const all = await call("tail_logs", {});
    expect(all.text.split("\n").slice(1, 3)).toEqual(["2026-11-04T10:00:01Z r2 (match) stderr boom", "2026-11-04T10:00:01Z - stdout loaded"]);

    const bad = await call("tail_logs", { since: "yesterday" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("use 15m, 2h, 1d or an ISO 8601 time");
  });

  it("passes usage dates through and rejects malformed ones", async () => {
    const { call } = await connect();
    const r = await call("usage", { from: "2026-11-01", to: "2026-11-02" });
    expect(JSON.parse(r.text).cost).toBe(0.42);
    expect(r.calls[0]!.path).toBe("/projects/demo/usage?from=2026-11-01&to=2026-11-02");
    const bad = await call("usage", { from: "Nov 1" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("use YYYY-MM-DD, in UTC");
  });

  it("says to log in when there's no token, and to pass a project when there's no default", async () => {
    const out = await connect({ token: "" });
    const r = await out.call("list_projects");
    expect(r.isError).toBe(true);
    expect(r.text).toBe("not logged in; run `irt login`, or set IRT_TOKEN to an API key in CI");

    const none = await connect({ project: null });
    const s = await none.call("project_status");
    expect(s.text).toBe(
      "no project given and no default project (no irt.config.ts here or in a parent directory); pass project, with a slug from list_projects",
    );
  });
});

describe("write tools", () => {
  it("create, message and delete rooms", async () => {
    const { call } = await connect({ allowWrites: true });
    const created = await call("create_room", { type: "match", public: true, joinCode: true, meta: { mode: "duel" } });
    expect(JSON.parse(created.text).joinCode).toBe("ABC234");
    expect(created.calls[0]!.body).toEqual({ type: "match", public: true, joinCode: true, meta: { mode: "duel" } });

    const sent = await call("send_room_message", { id: "r1", message: { type: "reset" } });
    expect(JSON.parse(sent.text)).toEqual({ ok: true, got: { type: "reset" } });

    const fetched = await call("fetch_room", { id: "r1", path: "/reset?all=1", body: { now: true } });
    expect(JSON.parse(fetched.text)).toEqual({ reset: { now: true } });

    const deleted = await call("delete_room", { id: "r1" });
    expect(deleted.text).toBe("deleted room r1 of demo");
    expect(deleted.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["DELETE /projects/demo/rooms/r1"]);
  });

  it("lists build jobs and reads a job's log", async () => {
    const { call } = await connect();
    const jobs = JSON.parse((await call("list_build_jobs")).text);
    expect(jobs[0].error).toBe("the build exited with 1");
    const log = await call("get_build_job_log", { id: "j1" });
    expect(log.text).toBe("2026-12-01T10:00:03Z build error TS2304\n\n[next: 1; the job failed]");
    expect(log.calls.map((c) => c.path)).toEqual(["/projects/demo/build-jobs/j1/log?after=0"]);
  });

  it("reads a build job's tests, failures first", async () => {
    const { call } = await connect();
    const r = await call("get_build_job_tests", { id: "j1" });
    expect(r.text).toBe("✗ src/room.test.ts › race > counts a lap\n    expected 2 to be 3\n✓ src/room.test.ts › race > starts");
  });

  it("starts a build job of the branch's head or of a commit", async () => {
    const { call } = await connect({ allowWrites: true });
    const head = await call("start_build_job");
    expect(head.text).toContain("build job j2 of demo is queued, building f00dfac");
    expect(head.calls[0]!.body).toEqual({});
    const commit = await call("start_build_job", { sha: "abc1234" });
    expect(commit.calls[0]!.body).toEqual({ sha: "abc1234" });
  });

  it("makes a build live and bans a player for a while", async () => {
    const { call } = await connect({ allowWrites: true });
    expect((await call("make_build_live", { build: "b1" })).text).toBe("build b1 is live on demo");
    const missing = await call("make_build_live", { build: "b0" });
    expect(missing.text).toBe('project not found; check the build ID b0 with list_builds {"project": "demo"}');

    const before = Date.now();
    const ban = await call("ban_player", { player: "guest:ab12", reason: "spam", duration: "12h" });
    const body = ban.calls[0]!.body as { player: string; reason: string; expiresAt: string };
    expect(body.player).toBe("guest:ab12");
    expect(Math.abs(Date.parse(body.expiresAt) - before - 12 * 3_600_000)).toBeLessThan(5_000);
    const bad = await call("ban_player", { player: "x", duration: "forever" });
    expect(bad.text).toBe("forever isn't a duration; use minutes, hours or days, such as 30m, 12h or 7d");
    expect(bad.calls).toEqual([]);
  });
});
