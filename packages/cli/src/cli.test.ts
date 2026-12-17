import { execFileSync, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { gunzipSync } from "node:zlib";
import { call, connect, dataClient, defineCalls, defineSchema, entity } from "@irtio/client";
import { playerToken } from "@irtio/client/token";
import { type Field, hashHex, manifestKinds } from "@irtio/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Io } from "./api.js";
import { dev, type DevServer } from "./dev.js";
import { findBin, inspectRoom, loadConfig, SDK_VERSION, voiceTypes, voiceWarning } from "./build.js";
import { roomTypes, validateConfig } from "./config.js";
import { run } from "./main.js";

// The declarations `irt init` scaffolds in web/schema.js.
const schema = defineSchema({
  state: entity("score", { moves: "u32" }),
  entities: [entity("player", { player: "string", x: "f32", y: "f32", color: "string" }, { key: "player" })],
  calls: defineCalls({ move: call({ dx: "i8", dy: "i8" }) }),
});

const repo = fileURLToPath(new URL("../../../", import.meta.url));

// Set by a test to make fs.watch fail, for paths that include `path`, as it does where other
// programs have used up the system's watches; `watched` lists the paths watched.
const watchFails = vi.hoisted(() => ({ code: undefined as string | undefined, path: "", watched: [] as string[] }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const watch = (...args: Parameters<typeof fs.watch>) => {
    if (watchFails.code && String(args[0]).includes(watchFails.path)) throw Object.assign(new Error(`${watchFails.code}: watch`), { code: watchFails.code });
    watchFails.watched.push(String(args[0]));
    return fs.watch(...args);
  };
  return { ...fs, watch };
});

interface Call {
  method: string;
  path: string;
  auth: string | undefined;
  type: string | undefined;
  body: Buffer;
}

let api: Server;
let apiUrl: string;
const calls: Call[] = [];
let tokenPolls = 0;

function reply(req: IncomingMessage, body: Buffer): { status: number; json?: unknown; sse?: string[] } {
  const path = req.url ?? "";
  const key = `${req.method} ${path.split("?")[0]}`;
  if (req.headers.authorization === "Bearer expired") return { status: 401, json: { code: "unauthorized", detail: "token expired" } };
  switch (key) {
    case "POST /auth/device":
      tokenPolls = 0;
      return { status: 200, json: { deviceCode: "dev-1", userCode: "WXYZ-1234", verificationUrl: "https://app.irt.io/device", expiresIn: 30, interval: 0 } };
    case "POST /auth/device/token":
      if (JSON.parse(body.toString()).deviceCode !== "dev-1") return { status: 400, json: { code: "expired", detail: "unknown" } };
      return ++tokenPolls < 2 ? { status: 400, json: { code: "pending", detail: "waiting" } } : { status: 200, json: { token: "irt_pat_new" } };
    case "GET /projects":
      return { status: 200, json: { projects: [{ slug: "demo", name: "Demo" }, { slug: "space-race", name: "Space Race" }] } };
    case "POST /projects":
      if (JSON.parse(body.toString()).slug === "third") {
        return { status: 422, json: { code: "limit", detail: "the Hobby plan allows 2 projects; delete one, or move to Indie, which allows 8: https://irt.io/docs/hosting/plans" } };
      }
      return { status: 201, json: { slug: "x" } };
    case "GET /projects/demo/rooms": {
      const query = new URLSearchParams(path.split("?")[1]);
      if (query.get("status") !== "all") return { status: 200, json: { rooms: [{ id: "r1", type: "match", status: "active", build: "b2", players: 2 }], cursor: null } };
      if (!query.has("cursor")) return { status: 200, json: { rooms: [{ id: "r1", type: "match", status: "active", players: 2 }], cursor: "r1" } };
      return {
        status: 200,
        json: {
          rooms: [
            { id: "r3", status: "hibernated", players: 0 },
            { id: "r5", type: "lobby", status: "hibernated", players: 3 },
          ],
          cursor: null,
        },
      };
    }
    case "GET /projects/undeployed":
      return { status: 200, json: { slug: "undeployed", name: "Undeployed", region: "eu", liveBuild: null, settings: { rooms: { buildUpdate: "hibernate" } } } };
    case "GET /projects/e2e-nosite":
      return { status: 200, json: { slug: "e2e-nosite", settings: { rooms: { buildUpdate: "restart" } } } };
    case "GET /projects/e2e-nosite/rooms":
      return { status: 200, json: { rooms: [{ id: "r1", status: "active", build: "b1", players: 1 }], cursor: null } };
    case "GET /projects/undeployed/rooms":
      return { status: 200, json: { rooms: [], cursor: null } };
    case "GET /projects/e2e-game":
      return { status: 200, json: { slug: "e2e-game", clientConfig: { project: "https://rooms.irt.io/e2e-game/" } } };
    case "GET /projects/e2e-game/rooms":
      return {
        status: 200,
        json: {
          rooms: [
            { id: "main", status: "active", build: "b0", players: 3 },
            { id: "lobby", status: "active", build: "b0", players: 1 },
            { id: "new", status: "active", build: "b1", players: 1 },
            { id: "loading", status: "active", build: null, players: 0 },
          ],
          cursor: null,
        },
      };
    case "POST /projects/e2e-game/schema-check": {
      const asked = JSON.parse(body.toString()) as { type: string };
      if (asked.type !== "default") return { status: 200, json: { build: "b9", check: null } };
      return {
        status: 200,
        json: {
          build: "b9",
          check: {
            result: "migrated",
            fromVersion: 3,
            toVersion: 4,
            changes: [
              { change: "field_removed", scope: "entity", kind: "player", field: "hp", from: "u8", breaking: true, message: "removed player.hp (u8), so room state that has it won't load" },
              { change: "field_added", scope: "entity", kind: "player", field: "color", to: "string", breaking: false, message: "added player.color (string); room state without it loads with its default value" },
            ],
          },
        },
      };
    }
    case "POST /projects/e2e-refused/builds":
      return { status: 201, json: { id: "b4" } };
    case "POST /projects/e2e-refused/builds/b4/live":
      return {
        status: 409,
        json: {
          code: "schema_change",
          roomType: "default",
          detail: "build b4 can't replace the live build b2: it changes room state without a version bump",
          changes: [{ change: "field_removed", kind: "player", field: "hp", breaking: true, message: "removed player.hp (u8), so room state that has it won't load" }],
        },
      };
    case "POST /projects/demo/rooms":
      return { status: 200, json: { id: "r2", joinCode: "ABC234" } };
    case "DELETE /projects/demo/rooms/r2":
      return { status: 204 };
    case "GET /projects/demo/rooms/r1":
      return {
        status: 200,
        json: { id: "r1", type: "match", status: "hibernated", build: "b2", size: "standard", public: true, joinCode: null, players: 0, stateBytes: 2_150_000, stateBaseBytes: 15_600, maxPlayers: 8, retention: "90d" },
      };
    case "GET /projects/demo/rooms/r4":
      return { status: 200, json: { id: "r4", type: "default", status: "active", build: "b2", size: "large", public: false, joinCode: "K7QX2M", players: 1, stateBytes: null, maxPlayers: null, retention: "7d" } };
    case "GET /projects/demo/rooms/r5": {
      // As irt dev answers: with every alarm, earliest first.
      const at = (ms: number) => new Date(Date.now() + ms).toISOString();
      const alarms = [
        { name: "", at: at(-90_000) },
        { name: "season-end", at: at((20 * 24 + 11) * 3600_000 + 30_000) },
      ];
      return { status: 200, json: { id: "r5", type: "lobby", status: "hibernated", build: "b2", size: "standard", public: false, joinCode: null, players: 3, stateBytes: 512, alarm: alarms[0]!.at, alarms } };
    }
    case "GET /projects/demo/rooms/r5/profile":
      return { status: 200, json: { window: 1000, profile: {}, hooks: { onCreate: 0.4, onWake: 3.1 } } };
    case "GET /projects/demo/rooms/r4/profile":
      return { status: 200, json: { window: 1000, tickRate: 30, cpu: 250, profile: { tick: { count: 20, total: 4.1, p50: 0.18, p95: 0.4, max: 0.9 }, interest: { count: 20, total: 1, p50: 0.05, p95: 0.08, max: 0.1 } } } };
    case "POST /projects/demo/rooms/r1/messages":
      return { status: 200, json: { ok: true } };
    case "PUT /projects/demo/rooms/r1/fetch/scores/ada":
      return { status: 200, json: { got: JSON.parse(body.toString()), query: path.split("?")[1] } };
    case "GET /projects/demo/rooms/r1/fetch/missing":
      return { status: 404, json: { error: { code: "not_found", message: "no such score" } } };
    case "GET /projects/demo/secrets":
      return { status: 200, json: { secrets: [{ name: "PAYMENTS_KEY", updatedAt: "x" }] } };
    case "GET /projects/demo/bans":
      return {
        status: 200,
        json: {
          bans: [
            { player: "mallory", reason: "spam", expiresAt: null, createdAt: "t1" },
            { player: "guest:ab12", reason: null, expiresAt: "2026-11-05T10:00:00.000Z", createdAt: "t2" },
          ],
        },
      };
    case "POST /projects/demo/bans":
      return { status: 201, json: { ...JSON.parse(body.toString()), createdAt: "t3" } };
    case "DELETE /projects/demo/bans/guest%3Aab12":
      return { status: 204 };
    case "POST /projects/demo/data": {
      const op = JSON.parse(body.toString()) as { op: string; collection: string; id?: string };
      if (op.collection !== "fastest") return { status: 404, json: { code: "E_UNKNOWN", detail: `collection "${op.collection}" isn't declared` } };
      if (op.op === "board.top") {
        return {
          status: 200,
          json: { ok: true, result: { entries: [{ rank: 1, player: "guest:cd13", score: 25690, meta: { name: "Alice" }, updated: 1 }, { rank: 2, player: "ada", score: 31000, meta: {}, updated: 2 }], next: null } },
        };
      }
      return { status: 200, json: { ok: true, result: { deleted: op.id === "guest:cd13" } } };
    }
    case "PUT /projects/demo/secrets/PAYMENTS_KEY":
    case "DELETE /projects/demo/secrets/PAYMENTS_KEY":
      return { status: 204 };
    case "POST /projects/demo/builds":
    case "POST /projects/e2e-game/builds":
    case "POST /projects/e2e-staging/builds":
    case "POST /projects/e2e-old/builds":
    case "POST /projects/e2e-nosite/builds":
      return { status: 201, json: { id: "b1", schemaHash: "h", createdAt: "now" } };
    case "POST /projects/demo/builds/b1/live":
      return { status: 200, json: { live: true, schemaChecks: { default: { result: "rollback", fromVersion: 2, toVersion: 1, changes: [] } } } };
    // As control servers with a sites_url of their own, from before siteUrl, and for a build without a site.
    case "GET /projects/e2e-staging/builds":
      return {
        status: 200,
        json: {
          builds: [
            {
              id: "b8",
              types: {},
              settings: null,
              createdAt: "2026-12-16T18:59:12Z",
              live: false,
              rolledBack: { at: "2026-12-16T18:59:56Z", to: "b7", reason: "5 crashes within 5 minutes of going live; the last: room main stopped: boom", crashes: 5 },
            },
            { id: "b7", types: {}, settings: null, createdAt: "2026-12-16T18:00:00Z", live: true },
          ],
        },
      };
    case "POST /projects/e2e-staging/builds/b1/live":
      return { status: 200, json: { live: true, siteUrl: "http://e2e-staging.localhost:7410", schemaChecks: null } };
    case "POST /projects/e2e-old/builds/b1/live":
      return { status: 200, json: { live: true, schemaChecks: null } };
    case "POST /projects/e2e-nosite/builds/b1/live":
      return { status: 200, json: { live: true, siteUrl: null, schemaChecks: null } };
    case "POST /projects/e2e-game/builds/b1/live":
      return {
        status: 200,
        json: {
          live: true,
          siteUrl: "https://e2e-game.irt-serve.com",
          schemaChecks: {
            default: {
              result: "migrated",
              fromVersion: 1,
              toVersion: 2,
              changes: [{ change: "field_removed", kind: "score", field: "moves", breaking: true, message: "removed score.moves (u32), so room state that has it won't load" }],
            },
          },
        },
      };
    case "GET /me":
      return { status: 200, json: { user: { login: "ada", name: "Ada" }, tenant: { name: "ada", suspended: false }, credits: 12.5, admin: false } };
    case "GET /projects/demo":
      return {
        status: 200,
        json: { slug: "demo", name: "Demo", region: "eu", liveBuild: "b2", settings: { voice: { enabled: true, maxSpeakers: 64 }, rooms: { buildUpdate: "hibernate", retention: "7d" }, data: { player: { clientWrite: ["name"] } }, webhookUrl: null } },
      };
    case "DELETE /projects/demo":
    case "DELETE /projects/demo/api-keys/k1":
      return { status: 204 };
    case "GET /projects/demo/builds":
      return {
        status: 200,
        json: {
          builds: [
            {
              id: "b3",
              types: { default: { schemaHash: "0x0000000a" }, match: { schemaHash: "0x0000000b", size: "large", maxPlayers: 8 }, chat: { schemaHash: "0x9437de34", native: true } },
              settings: null,
              createdAt: "2026-11-03T00:00:00Z",
              live: false,
              rolledBack: { at: "2026-11-03T00:10:00Z", to: "b2", reason: "5 crashes within 5 minutes of going live; the last: room r1 stopped: boom", crashes: 5 },
            },
            { id: "b2", types: { default: { schemaHash: "0x0000000a", stateVersion: 2 } }, settings: null, createdAt: "2026-11-02T00:00:00Z", live: true },
            { id: "b1", types: { default: { schemaHash: "0x00000009", stateVersion: 1 } }, settings: { rooms: { buildUpdate: "restart" } }, createdAt: "2026-11-01T00:00:00Z", live: false },
          ],
        },
      };
    case "POST /projects/demo/builds/b3/live":
      return {
        status: 200,
        json: {
          live: true,
          schemaChecks: {
            default: {
              result: "compatible",
              fromVersion: 2,
              toVersion: 2,
              changes: [{ change: "field_added", kind: "token", field: "label", breaking: false, message: "added token.label (string); room state without it loads with its default value" }],
            },
            match: { result: "unchanged", fromVersion: 4, toVersion: 4, changes: [] },
          },
        },
      };
    case "POST /projects/demo/builds/b5/live":
      return {
        status: 200,
        json: {
          live: true,
          schemaChecks: {
            default: {
              result: "no_room_state",
              fromVersion: 2,
              toVersion: 2,
              changes: [{ change: "kind_removed", kind: "wall", breaking: true, message: "removed entity kind wall, so room state with wall entities won't load" }],
            },
          },
        },
      };
    case "POST /projects/demo/builds/b4/live":
      return {
        status: 409,
        json: {
          code: "schema_change",
          roomType: "default",
          detail: "build b4 can't replace the live build b2: it changes room state without a version bump, both builds being at version 2: removed entity kind wall, so room state with wall entities won't load. Bump `version` in defineRoom to 3 and add a migration",
          changes: [
            { change: "kind_removed", kind: "wall", breaking: true, message: "removed entity kind wall, so room state with wall entities won't load" },
            { change: "field_added", kind: "token", field: "label", breaking: false, message: "added token.label (string); room state without it loads with its default value" },
          ],
        },
      };
    case "POST /projects/demo/builds/b6/live":
      return {
        status: 409,
        json: { code: "type_removed", roomType: "match", detail: "build b6 drops room type match, and 3 rooms of that type have records; delete them or keep the type" },
      };
    case "POST /projects/demo/restart": {
      const room = JSON.parse(body.toString()).room;
      if (room === "gone") return { status: 404, json: { code: "not_found", detail: "the room isn't active" } };
      return { status: 200, json: { rooms: room ? 1 : 3 } };
    }
    case "GET /projects/demo/api-keys":
      return { status: 200, json: { apiKeys: [{ id: "k1", name: "ci", prefix: "irt_key_ab12", createdAt: "2026-11-01T00:00:00Z" }] } };
    case "POST /projects/demo/api-keys":
      return { status: 201, json: { id: "k2", name: "deploy", prefix: "irt_key_cd34", key: "irt_key_cd34secret", createdAt: "now" } };
    case "PATCH /projects/demo":
      return { status: 200, json: { slug: "demo" } };
    case "POST /projects/demo/webhook-secret":
      return { status: 200, json: { secret: "whsec_new" } };
    case "GET /projects/demo/signing-keys":
      return { status: 200, json: { signingKeys: [{ id: "s1", createdAt: "2026-11-01T00:00:00Z" }] } };
    case "POST /projects/demo/signing-keys":
      return { status: 201, json: { id: "s2", secret: "c2VjcmV0", createdAt: "now" } };
    case "DELETE /projects/demo/signing-keys/s1":
      return { status: 204 };
    case "GET /projects/demo/usage":
      return {
        status: 200,
        json: {
          from: "2026-11-01",
          to: "2026-11-02",
          cost: 0.42,
          days: [{ date: "2026-11-02", roomHours: { standard: 1.5 }, connections: 12, messages: 90, bytesIn: 1_000_000, bytesOut: 2_500_000, voiceMinutes: 0, buildMinutes: 2.5, cost: 0.42 }],
        },
      };
    case "GET /projects/demo/stats":
      return {
        status: 200,
        json: {
          from: "2026-11-03T10:00:00Z",
          to: "2026-11-04T10:00:00Z",
          builds: [
            {
              build: "b2",
              live: true,
              lastMinute: "t",
              peakPlayers: 8,
              peakRooms: 2,
              reconnects: 1,
              crashes: 3,
              lastCrash: { at: "2026-11-04T09:58:00Z", cause: "room", message: "room r1 stopped: TypeError: boom\n    at step (room.js:1:1)" },
              reportedByRooms: { errors: 0, ticks: 5400, tickMsAvg: 1.15, tickMsMax: 3.2, tickLoad: 0.023, tickLoadMax: 0.064, ticksRun: 0.8, cpuShareAvg: 0.4, cpuShareMax: 1.2 } },
            { build: "b1", live: false, lastMinute: "t", peakPlayers: 1, peakRooms: 1, reconnects: 0, reportedByRooms: { errors: 2, ticks: 0, tickMsAvg: null, tickMsMax: null, tickLoad: null, tickLoadMax: null } },
          ],
        },
      };
    case "GET /projects/demo/builds/b2/stats":
      return {
        status: 200,
        json: {
          build: "b2",
          from: "a",
          to: "b",
          minutes: [{ minute: "2026-11-04T10:05:00Z", peakPlayers: 8, peakRooms: 2, reconnects: 0, reportedByRooms: { errors: 0, ticks: 1800, tickMsAvg: 1.1, tickMsMax: 2.5, tickLoad: null, tickLoadMax: null } }],
        },
      };
    case "GET /projects/demo/build-jobs":
      return {
        status: 200,
        json: {
          jobs: [
            { id: "j2", state: "running", branch: "main", sha: "f00dfacecafe", message: "Add a lobby", error: null, build: null, live: false, seconds: null, cost: null },
            { id: "j1", state: "succeeded", branch: "main", sha: "a1b2c3d4e5f6", message: "Faster trees", error: null, build: "b7", live: true, seconds: 95, cost: 0.0079, tests: { passed: 12, failed: 0, skipped: 1 } },
          ],
        },
      };
    case "GET /projects/demo/build-jobs/j1":
      return { status: 200, json: { id: "j1", state: "succeeded", error: null, build: "b7", live: true } };
    case "GET /projects/demo/build-jobs/j1/log": {
      const after = Number(new URLSearchParams(path.split("?")[1]).get("after"));
      if (after === 0) return { status: 200, json: { lines: [{ seq: 1, at: "t1", step: "install", line: "added 212 packages" }], next: 1, state: "running", truncated: false } };
      if (after === 1) return { status: 200, json: { lines: [{ seq: 2, at: "t2", step: "build", line: "built in 3.1s" }], next: 2, state: "succeeded", truncated: false } };
      return { status: 200, json: { lines: [], next: after, state: "succeeded", truncated: false } };
    }
    case "GET /projects/demo/build-jobs/j9":
      return {
        status: 200,
        json: { id: "j9", state: "failed", error: "the tests failed: 11 passed, 1 failed", build: null, live: false, tests: { passed: 11, failed: 1, skipped: 0 } },
      };
    case "GET /projects/demo/build-jobs/j9/tests":
      return {
        status: 200,
        json: { tests: [{ file: "src/room.test.ts", name: "race > counts a lap", status: "failed", message: "expected 2 to be 3\n at line 14" }] },
      };
    case "GET /projects/demo/build-jobs/j9/log":
      if (path.endsWith("after=0")) return { status: 200, json: { lines: [{ seq: 1, at: "t1", step: "build", line: "error TS2304" }], next: 1, state: "failed", truncated: true } };
      return { status: 200, json: { lines: [], next: 1, state: "failed", truncated: true } };
    case "GET /projects/demo/logs":
      if (path.includes("follow=1")) return { status: 200, sse: [JSON.stringify({ at: "t2", room: "r1", roomType: "match", stream: "stdout", line: "streamed" })] };
      if (path.includes("since=") || path.includes("room=") || path.includes("level=")) return { status: 200, json: { lines: [] } };
      return {
        status: 200,
        json: {
          lines: [
            { at: "t0", room: null, roomType: null, stream: "stdout", line: "loaded" },
            { at: "t1", room: "r1", roomType: "default", stream: "stderr", line: "boom" },
            { at: "t2", room: "r1", roomType: "default", stream: "stderr", level: "warn", line: "careful" },
          ],
        },
      };
    default:
      return { status: 404, json: { code: "not_found", detail: `no route ${key}` } };
  }
}

beforeAll(async () => {
  api = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      calls.push({ method: req.method!, path: req.url!, auth: req.headers.authorization, type: req.headers["content-type"], body });
      const r = reply(req, body);
      if (r.sse) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const d of r.sse) res.write(`data: ${d}\n\n`);
        res.end();
        return;
      }
      res.writeHead(r.status, r.json ? { "content-type": "application/json" } : {}).end(r.json ? JSON.stringify(r.json) : undefined);
    });
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  apiUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(() => api.close());

function io(env: Record<string, string> = {}, cwd = repo): Io & { lines: string[]; errors: string[] } {
  const home = mkdtempSync(join(tmpdir(), "irt-home-"));
  const lines: string[] = [];
  const errors: string[] = [];
  return { cwd, env: { HOME: home, IRT_API_URL: apiUrl, ...env }, out: (l) => lines.push(l), err: (l) => errors.push(l), lines, errors };
}

describe("irt.config.ts site", () => {
  const config = (site: unknown) => () => validateConfig({ project: "space-race", rooms: { default: "src/room.ts" }, site });

  it("takes spa and credentialless isolation, and names a bad value", () => {
    expect(config({ dir: "dist", spa: true, crossOriginIsolated: "credentialless" })).not.toThrow();
    expect(config({ dir: "dist", spa: "yes" })).toThrow("site.spa must be true or false");
    expect(config({ dir: "dist", crossOriginIsolated: "corp" })).toThrow('site.crossOriginIsolated must be true, false or "credentialless"');
    expect(config({ dir: "dist", fallback: true })).toThrow("site.fallback isn't a field; site has dir, build, watch, crossOriginIsolated and spa");
    expect(config({ dir: "dist", watch: ["src/**", "./index.html"] })).not.toThrow();
    for (const watch of [[], [""], [1], "src/**"]) expect(config({ dir: "dist", watch })).toThrow("site.watch must be a non-empty array of globs");
  });
});

describe("irt.config.ts playtest", () => {
  const config = (playtest: unknown) => () => validateConfig({ project: "space-race", rooms: { default: "src/room.ts" }, playtest });

  it("takes the playtest module and speech, and names a bad field", () => {
    expect(config({ module: "playtest/game.ts", speech: { voice: "af_heart", listen: "whisper {wav}", speak: "say -o {wav}" } })).not.toThrow();
    expect(config({ module: "playtest/game.ts" })).not.toThrow();
    expect(config("playtest/game.ts")).toThrow("playtest must be an object with module and speech");
    expect(config({})).toThrow('playtest.module must name the playtest module, such as "playtest/game.ts"');
    expect(config({ module: "p.ts", url: "/" })).toThrow("playtest.url isn't a field; playtest has module and speech");
    expect(config({ module: "p.ts", speech: "af_heart" })).toThrow("playtest.speech must be an object with voice, listen and speak");
    expect(config({ module: "p.ts", speech: { voice: 3 } })).toThrow('playtest.speech.voice must name a voice, such as "af_heart"');
    expect(config({ module: "p.ts", speech: { listen: "" } })).toThrow("playtest.speech.listen must be a shell command, with {wav} for the audio file");
    expect(config({ module: "p.ts", speech: { rate: 1 } })).toThrow("playtest.speech.rate isn't a field; playtest.speech has voice, listen and speak");
    expect(() => validateConfig({ project: "space-race", rooms: { default: "src/room.ts" }, playtests: {} })).toThrow(
      "playtests isn't a config field; the fields are project, rooms, site, settings and playtest",
    );
  });
});

describe("irt.config.ts room types", () => {
  const config = (rooms: unknown, room?: string) => validateConfig({ project: "space-race", ...(rooms === undefined ? {} : { rooms }), ...(room ? { room } : {}) });

  it("reads rooms by name, and refuses the single room field", () => {
    expect(() => config(undefined, "src/room.ts")).toThrow('room isn\'t a config field; name the room module as a room type, such as rooms: {default: "src/room.ts"}');
    expect(() => config(undefined)).toThrow('rooms is missing; give the room types by name, such as {default: "src/room.ts"}');
    expect(roomTypes(config({ default: "src/room.ts" }))).toEqual({ default: { room: "src/room.ts" } });
    const lobby = { lobby: { minPlayers: 2, maxPlayers: 40, to: { type: "match" } } };
    const party = { party: { maxPlayers: 4, to: { type: "match", quickJoin: true } }, retention: "1d" };
    expect(roomTypes(config({ hall: "src/hall.ts", match: { room: "src/match.ts", size: "large", maxPlayers: 80, retention: "1d" }, lobby, party }))).toEqual({
      hall: { room: "src/hall.ts" },
      match: { room: "src/match.ts", size: "large", maxPlayers: 80, retention: "1d" },
      lobby: {
        native: true,
        size: "standard",
        lobby: { minPlayers: 2, maxPlayers: 40, start: "allReady", countdown: 5, to: { type: "match", quickJoin: false }, stay: false, bots: null },
      },
      party: {
        native: true,
        size: "small",
        retention: "1d",
        lobby: { minPlayers: 1, maxPlayers: 4, start: "allReady", countdown: 5, to: { type: "match", quickJoin: true }, stay: true, bots: null },
      },
    });
  });

  it("names the bad field", () => {
    const bad = (rooms: unknown, room?: string) => () => config(rooms, room);
    expect(bad({ a: "src/a.ts" }, "src/room.ts")).toThrow(/room isn.t a config field/);
    expect(bad(undefined)).toThrow(/rooms is missing/);
    expect(bad({})).toThrow("rooms has 0 room types; a build has 1 to 32");
    expect(bad(Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`t${i}`, "src/t.ts"])))).toThrow("rooms has 33 room types; a build has 1 to 32");
    expect(bad({ Lobby: "src/lobby.ts" })).toThrow('rooms.Lobby is a room type named "Lobby"');
    expect(bad({ match: { room: "src/match.ts", size: "small" } })).toThrow(/rooms\.match\.size is "small".*only for native types/);
    expect(bad({ match: { room: "src/match.ts", maxPlayers: 513 } })).toThrow(/rooms\.match\.maxPlayers is 513; it must be an integer from 1 to 512/);
    expect(bad({ match: { room: "src/match.ts", size: "standard", maxPlayers: 65 } })).toThrow(/from 1 to 64, the standard size's/);
    expect(bad({ match: { room: "src/match.ts", retention: "2y" } })).toThrow(/rooms\.match\.retention is "2y"/);
    expect(bad({ match: { room: "src/match.ts", joinCode: { length: 3 } } })).toThrow("rooms.match.joinCode.length is 3; it must be an integer from 4 to 8");
    expect(bad({ match: { room: "src/match.ts", joinCode: { size: 4 } } })).toThrow("rooms.match.joinCode.size isn't a setting");
    expect(bad({ chat: { lobby: { maxPlayers: 4, to: { type: "m" } }, joinCode: { length: 4 } }, m: "src/m.ts" })).toThrow("rooms.chat.joinCode isn't a field of this room type");
    expect(() => config({ match: { room: "src/match.ts", joinCode: { length: 4 } } })).not.toThrow();
    const shapes = "a room module path, {room, size?, maxPlayers?, retention?, joinCode?}, {lobby, retention?} or {party, retention?}";
    expect(bad({ chat: { native: true } })).toThrow(`rooms.chat must be ${shapes}, with one of room, lobby and party`);
    expect(bad({ match: { room: "src/match.ts", tickRate: 20 } })).toThrow("rooms.match.tickRate isn't a field of this room type");
    expect(bad({ chat: { room: "src/chat.ts", lobby: { maxPlayers: 4, to: { type: "chat" } } } })).toThrow("with one of room, lobby and party");
    expect(bad({ chat: { lobby: { maxPlayers: 4, to: { type: "m" } }, party: { maxPlayers: 4, to: { type: "m" } } } })).toThrow("with one of room, lobby and party");
    for (const field of ["native", "schema", "tickRate", "size", "maxPlayers"]) {
      expect(bad({ chat: { lobby: { maxPlayers: 4, to: { type: "m" } }, [field]: 1 }, m: "src/m.ts" })).toThrow(`rooms.chat.${field} isn't a field of this room type; it must be ${shapes}, and a lobby has no room code`);
    }
    expect(bad({ chat: { room: "src/chat.ts", tick: 20 } })).toThrow("rooms.chat.tick isn't a field");
    expect(bad({ chat: "" })).toThrow('rooms.chat must name its room module, such as "src/chat.ts"');
  });

  it("checks lobby and party settings against the build's other types", () => {
    const bad = (rooms: unknown) => () => config(rooms);
    const lobby = { minPlayers: 2, maxPlayers: 4, to: { type: "match" } };
    expect(bad({ lobby: { lobby: { ...lobby, to: { type: "duel" } } }, match: "src/match.ts" })).toThrow('rooms.lobby.lobby.to.type is "duel", which isn\'t a room type of the build');
    expect(bad({ lobby: { lobby }, match: { room: "src/match.ts", maxPlayers: 2 } })).toThrow("rooms.lobby.lobby.maxPlayers is 4, more than room type match seats (2)");
    expect(bad({ lobby: { lobby }, match: { party: { maxPlayers: 4, to: { type: "lobby" } } } })).toThrow('rooms.lobby.lobby.to.type is "match", a lobby or party type; a lobby or party hands off to a room type with room code');
    expect(bad({ lobby: { lobby: { ...lobby, maxPlayers: 257 } }, match: "src/match.ts" })).toThrow("rooms.lobby.lobby.maxPlayers is 257; it must be an integer from 1 to 256");
    expect(bad({ lobby: { lobby: { ...lobby, to: { type: "match", quickJoin: true } } }, match: "src/match.ts" })).toThrow("rooms.lobby.lobby.to.quickJoin isn't a setting here");
    expect(bad({ lobby: { lobby: { ...lobby, stay: true } }, match: "src/match.ts" })).toThrow("rooms.lobby.lobby.stay isn't a setting here");
    expect(bad({ party: { party: { ...lobby, bots: { behaviour: "racer" } } }, match: "src/match.ts" })).toThrow("rooms.party.party.bots isn't a setting here");
  });
});

describe("auth", () => {
  it("logs in with the device flow and saves the token readable only by the user", async () => {
    const t = io();
    expect(await run(["login"], t)).toBe(0);
    const path = join(t.env.HOME!, ".config", "irt", "credentials.json");
    expect(t.lines[0]).toBe("open https://app.irt.io/device?code=WXYZ-1234 and approve the code WXYZ-1234");
    expect(t.lines[1]).toMatch(/^the code expires in 1 minute, at \d\d:\d\d; keep this command running until it's approved$/);
    expect(t.lines[2]).toBe(`logged in to ${apiUrl} as ada; token saved in ${path}`);
    expect(JSON.parse(readFileSync(path, "utf8")).token).toBe("irt_pat_new");
    // Windows has no POSIX modes: Node reports 0o666 for any writable file, and the ACL the
    // file inherits from the user's profile is what keeps other users out.
    expect(statSync(path).mode & 0o777).toBe(process.platform === "win32" ? 0o666 : 0o600);

    calls.length = 0;
    expect(await run(["projects", "list", "--project", "demo"], t)).toBe(0);
    expect(calls[0]!.auth).toBe("Bearer irt_pat_new");
    expect(await run(["logout"], t)).toBe(0);
    expect(await run(["projects", "list"], t)).toBe(1);
    expect(t.errors).toEqual(["irt: not logged in; run `irt login`, or set IRT_TOKEN to an API key in CI"]);
  });

  it("logs in in two steps for a coding agent, saying what to do while the code waits", async () => {
    const t = io();
    expect(await run(["login", "--finish"], t)).toBe(1);
    expect(t.errors).toEqual(["irt: no login is waiting to finish; start one with `irt login --no-wait`"]);

    expect(await run(["login", "--no-wait"], t)).toBe(0);
    expect(t.lines[0]).toBe("open https://app.irt.io/device?code=WXYZ-1234 and approve the code WXYZ-1234");
    expect(t.lines[1]).toMatch(/^the code expires in 1 minute, at (\d\d:\d\d); once it's approved, run `irt login --finish`$/);
    const at = t.lines[1]!.match(/at (\d\d:\d\d)/)![1];
    const pending = join(t.env.HOME!, ".config", "irt", "login.json");
    expect(statSync(pending).mode & 0o777).toBe(process.platform === "win32" ? 0o666 : 0o600);

    t.errors.length = 0;
    expect(await run(["login", "--finish"], t)).toBe(1);
    expect(t.errors).toEqual([
      `irt: the code WXYZ-1234 isn't approved yet; open https://app.irt.io/device?code=WXYZ-1234 to approve it by ${at}, then run \`irt login --finish\` again`,
    ]);
    expect(await run(["login", "--finish"], t)).toBe(0);
    expect(t.lines.at(-1)).toMatch(/^logged in to .* as ada; token saved in /);
    expect(existsSync(pending)).toBe(false);
    expect(JSON.parse(readFileSync(join(t.env.HOME!, ".config", "irt", "credentials.json"), "utf8")).token).toBe("irt_pat_new");

    t.errors.length = 0;
    expect(await run(["login", "--no-wait", "--finish"], t)).toBe(1);
    expect(t.errors).toEqual(["irt: --no-wait starts a login and --finish completes it; use one"]);
  });

  it("says when a waiting login's code expired, and forgets it", async () => {
    const t = io();
    const pending = join(t.env.HOME!, ".config", "irt", "login.json");
    mkdirSync(join(t.env.HOME!, ".config", "irt"), { recursive: true });
    const expiresAt = Date.now() - 60_000;
    writeFileSync(pending, JSON.stringify({ api: apiUrl, deviceCode: "gone", userCode: "BCDF-GHJK", page: "https://app.irt.io/device?code=BCDF-GHJK", expiresAt }));
    expect(await run(["login", "--finish"], t)).toBe(1);
    expect(t.errors[0]).toMatch(/^irt: the code BCDF-GHJK expired at \d\d:\d\d or was used already; start another with `irt login --no-wait`$/);
    expect(existsSync(pending)).toBe(false);
  });

  it("uses IRT_TOKEN in CI and says what to do when it's rejected", async () => {
    const t = io({ IRT_TOKEN: "expired" });
    expect(await run(["projects", "list"], t)).toBe(1);
    expect(t.errors).toEqual(["irt: token expired; run `irt login`, or check IRT_TOKEN"]);
  });

  it("explains an unreachable API in one line, with fetch's cause", async () => {
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
    const { port } = closed.address() as AddressInfo;
    await new Promise((done) => closed.close(done));
    const t = io({ IRT_TOKEN: "k", IRT_API_URL: `http://127.0.0.1:${port}` });
    expect(await run(["projects", "list"], t)).toBe(1);
    expect(t.errors).toEqual([`irt: can't reach http://127.0.0.1:${port} (connect ECONNREFUSED 127.0.0.1:${port}); check your network or IRT_API_URL`]);
  });
});

describe("API commands", () => {
  const cmd = async (...args: string[]) => {
    const t = io({ IRT_TOKEN: "irt_key_ci", IRT_API_URL: apiUrl });
    calls.length = 0;
    const code = await run(args.includes("--project") ? args : [...args, "--project", "demo"], t);
    return { code, out: t.lines, err: t.errors, calls: [...calls] };
  };

  it("list, create, delete and message rooms", async () => {
    expect((await cmd("rooms", "list")).out).toEqual(["r1  active  2 players  type match"]);
    const all = await cmd("rooms", "list", "--all");
    expect(all.out).toEqual(["r1  active  2 players  type match", "r3  hibernated  0 players", "r5  hibernated  3 players held  type lobby"]);
    expect(all.calls.map((c) => c.path)).toEqual(["/projects/demo/rooms?status=all", "/projects/demo/rooms?status=all&cursor=r1"]);
    const typed = await cmd("rooms", "create", "--type", "match");
    expect(JSON.parse(typed.calls[0]!.body.toString())).toEqual({ type: "match", public: false, joinCode: false });
    const created = await cmd("rooms", "create", "--public", "--join-code");
    expect(created.out).toEqual(["created room r2 with join code ABC234"]);
    expect(JSON.parse(created.calls[0]!.body.toString())).toEqual({ public: true, joinCode: true });
    const kept = await cmd("rooms", "create", "colony", "--retention", "forever");
    expect(JSON.parse(kept.calls[0]!.body.toString())).toEqual({ id: "colony", public: false, joinCode: false, retention: "forever" });
    expect((await cmd("rooms", "delete", "r2")).out).toEqual(["deleted room r2"]);
    const sent = await cmd("rooms", "send", "r1", '{"type":"reset"}');
    expect(JSON.parse(sent.calls[0]!.body.toString())).toEqual({ message: { type: "reset" } });
    expect(sent.out).toEqual(['{"ok":true}']);
    expect((await cmd("rooms", "send", "r1", "not json")).err).toEqual([`irt: the message must be JSON, such as '{"type":"reset"}'`]);
    const fetched = await cmd("rooms", "fetch", "r1", "/scores/ada?top=3", "--method", "put", "--data", '{"points":9}');
    expect(fetched.out).toEqual(['{"got":{"points":9},"query":"top=3"}']);
    expect(fetched.calls[0]!.type).toBe("application/json");
    expect((await cmd("rooms", "fetch", "r1", "/missing")).err).toEqual(['irt: GET /missing failed with 404: {"error":{"code":"not_found","message":"no such score"}}']);
    expect((await cmd("rooms", "fetch", "r1", "scores")).err).toEqual(["irt: irt rooms fetch needs the path below /fetch, starting with /, such as /scores?top=10"]);
  });

  it("show a room with its room state size", async () => {
    expect((await cmd("rooms", "show", "r1")).out).toEqual([
      "r1  hibernated  0 players",
      "type match, build b2, standard, public",
      "maxPlayers 8, fixed when the room was created; retention 90d",
      "room state: 15.2 KB as last saved; a standard room's limit is 8 MB. The save also holds 2.0 MB of changes since, which the limit doesn't count",
      "this room is failing: the live build's last crash at 2026-11-04T09:58:00Z: room r1 stopped: TypeError: boom; see irt logs --room r1",
    ]);
    expect((await cmd("rooms", "show", "r4")).out).toEqual(["r4  active  1 players", "type default, build b2, large, not public, join code K7QX2M", "no maxPlayers: only the large size's connection limit caps it; retention 7d", "room state: none saved yet", "ticks: ran 20.0 of its 30 a second in the last 1.0 s, using 25% of a core; under its rate, its game runs slow"]);
    expect((await cmd("rooms", "show", "r5")).out.slice(0, 2)).toEqual(["r5  hibernated  3 players held", "type lobby, build b2, standard, not public"]);
    expect((await cmd("rooms", "show")).err).toEqual(["irt: irt rooms show needs a room ID"]);
  });

  it("say when the project was never deployed, or there's no login, rather than that it has no rooms", async () => {
    const never = "undeployed has never been deployed, so it has no rooms; deploy it with `irt deploy`, or start `irt dev` to use local rooms";
    const list = await cmd("rooms", "list", "--project", "undeployed");
    expect([list.code, list.out, list.err]).toEqual([0, [never], []]);
    expect((await cmd("rooms", "show", "r1", "--project", "undeployed")).err).toEqual([`irt: ${never}`]);
    expect((await cmd("rooms", "fetch", "r1", "/scores", "--project", "undeployed")).err).toEqual([`irt: ${never}`]);
    const t = io({}, repo);
    expect(await run(["rooms", "list", "--project", "demo"], t)).toBe(1);
    expect(t.errors).toEqual(["irt: not logged in: run `irt login`, or start `irt dev` to use local rooms"]);
    expect((await cmd("rooms", "list", "--local")).err).toEqual(["irt: irt dev isn't running in this project; start it with `irt dev`, or leave out --local for the deployed project"]);
    expect((await cmd("rooms", "list", "--local", "--remote")).err).toEqual(["irt: use --local or --remote, not both"]);
    expect((await cmd("logs", "--remote")).err).toEqual(["irt: --local and --remote are for irt rooms"]);
  });

  it("go to the deployed project, saying so, when what answers at irt dev's address isn't this project's irt dev", async () => {
    // As after irt dev was killed outright and another server took its port.
    const dir = mkdtempSync(join(tmpdir(), "irt-stale-"));
    writeFileSync(join(dir, "irt.config.ts"), "export default {};\n");
    mkdirSync(join(dir, ".irt", "dev"), { recursive: true });
    writeFileSync(join(dir, ".irt", "dev", "url"), apiUrl);
    writeFileSync(join(dir, ".irt", "dev", "pid"), "999999999");
    const at = async (...args: string[]) => {
      const t = io({ IRT_TOKEN: "irt_key_ci" }, join(dir, ".irt"));
      calls.length = 0;
      const code = await run([...args, "--project", "demo"], t);
      return { code, out: t.lines, err: t.errors, calls: calls.map((c) => `${c.method} ${c.path}`) };
    };
    const sent = await at("rooms", "send", "r1", '{"type":"reset"}');
    expect(sent).toEqual({
      code: 0,
      out: ['{"ok":true}'],
      err: ["irt dev isn't running; using the deployed project"],
      calls: ["GET /v1/dev/host", "POST /projects/demo/rooms/r1/messages"],
    });
    expect((await at("rooms", "list", "--local")).err).toEqual(["irt: irt dev isn't running in this project; start it with `irt dev`, or leave out --local for the deployed project"]);
    // A live process in the pid file may be irt dev restarting its room host, so nothing goes to the deployed project.
    writeFileSync(join(dir, ".irt", "dev", "pid"), String(process.ppid));
    const waiting = await at("rooms", "delete", "r1");
    expect([waiting.code, waiting.err, waiting.calls]).toEqual([1, [`irt: irt dev (pid ${process.ppid}) isn't answering at ${apiUrl}; try again, or add --remote for the deployed project`], ["GET /v1/dev/host"]]);
  });

  it("show a deployed room's tick profile", async () => {
    expect((await cmd("rooms", "profile", "r4")).out).toEqual([
      "ticks: ran 20.0 of its 30 a second in the last 1.0 s, using 25% of a core; under its rate, its game runs slow",
      "last 1000 ms, in milliseconds:",
      "tick              20 × p50 0.18  p95 0.4  max 0.9",
      "interest          20 × p50 0.05  p95 0.08  max 0.1",
    ]);
  });

  it("print a room's alarms, earliest first, and its lifecycle hooks' last runs, when the API gives them", async () => {
    const shown = (await cmd("rooms", "show", "r5")).out;
    expect(shown.slice(3)).toEqual([
      "alarms: 2, the next 1m 30s ago",
      expect.stringMatching(/^ {2}\(unnamed\) {3}\d{4}-\d\d-\d\dT[\d:.]+Z {2}1m 30s ago$/),
      expect.stringMatching(/^ {2}season-end {2}\d{4}-\d\d-\d\dT[\d:.]+Z {2}in 20d 11h$/),
    ]);
    expect((await cmd("rooms", "profile", "r5")).out).toEqual([
      "no ticks in the last window; the room's profile covers the second before its last stats frame",
      "last runs: onCreate 0.4 ms, onWake 3.1 ms",
    ]);
  });

  it("refuse to record a deployed room's profile, and --record anywhere but irt rooms profile", async () => {
    const recorded = await cmd("rooms", "profile", "r4", "--record");
    expect([recorded.code, recorded.err.at(-1), recorded.calls.filter((c) => c.path.includes("/rooms/"))]).toEqual([
      1,
      "irt: the deployed project doesn't record profiles: --record works under irt dev; irt rooms profile <id> without it shows a deployed room's last second",
      [],
    ]);
    expect((await cmd("rooms", "show", "r4", "--record")).err).toEqual(["irt: --record and --stop are for irt rooms profile"]);
    expect((await cmd("rooms", "profile", "r4", "--stop")).err.at(-1)).toMatch(/^irt: the deployed project doesn't record profiles: --stop works under irt dev/);
    expect((await cmd("rooms", "profile", "r4", "--record", "--stop")).err).toEqual(["irt: use --record or --stop, not both"]);
  });

  it("list a command's flags with --help", async () => {
    const help = await cmd("rooms", "--help");
    expect(help.calls).toEqual([]);
    expect(help.out[0]).toContain("usage: irt rooms list [--public] [--all] | show <id> | profile <id> [--record | --stop] | create [id] [--type <room type>] [--public] [--join-code]");
    expect(help.out[0]).toContain("| delete <id> | send <id> <json>");
    expect(help.out[0]).toContain("--project <slug>");
    expect((await cmd("logs", "-h")).out[0]).toMatch(/^usage: irt logs \[--follow\] \[--since <10m\|2h\|1d\|time>\] \[--room <id>\] \[--level <debug\|info\|warn\|error>\]\n {28}each line shows its room/);
    expect((await cmd("simulate", "--help")).out[0]).toMatch(/^usage: irt simulate \[--players 8\]/);
    expect((await cmd("help", "simulate")).out[0]).toMatch(/^usage: irt simulate \[--players 8\]/);
    expect((await cmd("skill", "-h")).out[0]).toMatch(/^usage: irt skill install/);
    expect((await cmd("help", "-h")).out[0]).toMatch(/^usage: irt <command> \[options\]\n\n {2}help \[command\]/);
    expect((await cmd("help", "nonsense")).err).toEqual(["irt: unknown command nonsense; see `irt help`"]);
    expect((await cmd("help", "--project")).err).toEqual(["irt: unknown command --project; see `irt help`"]);
    expect((await cmd("--version")).out).toEqual([SDK_VERSION]);
    expect((await cmd("-v")).out).toEqual([expect.stringMatching(/^\d+\.\d+\.\d+$/)]);
    expect((await cmd("rooms")).err).toEqual([
      "irt: use `irt rooms list [--public] [--all] | show <id> | profile <id> [--record | --stop] | create [id] [--type <room type>] [--public] [--join-code] [--retention <value>] | delete <id> | send <id> <json> | fetch <id> <path> [--method <method>] [--data <body>] [--local | --remote]`",
    ]);
  });

  it("manage secrets and projects", async () => {
    expect((await cmd("secrets", "list")).out).toEqual(["PAYMENTS_KEY"]);
    const set = await cmd("secrets", "set", "PAYMENTS_KEY", "sk_live");
    expect([set.calls[0]!.method, JSON.parse(set.calls[0]!.body.toString())]).toEqual(["PUT", { value: "sk_live" }]);
    expect((await cmd("secrets", "unset", "PAYMENTS_KEY")).calls[0]!.method).toBe("DELETE");
    expect((await cmd("projects", "list")).out).toEqual(["slug        name", "demo        Demo", "space-race  Space Race"]);
    expect(JSON.parse((await cmd("projects", "create", "x", "X Game")).calls[0]!.body.toString())).toEqual({ slug: "x", name: "X Game" });
    expect((await cmd("projects", "create", "third")).err).toEqual([
      "irt: the Hobby plan allows 2 projects; delete one, or move to Indie, which allows 8: https://irt.io/docs/hosting/plans; `irt projects list` shows yours, and `irt projects delete <slug> --yes` deletes one",
    ]);
  });

  it("manage API keys", async () => {
    expect((await cmd("api-keys", "list")).out).toEqual(["k1  ci  irt_key_ab12...  created 2026-11-01T00:00:00Z"]);
    const created = await cmd("api-keys", "create", "deploy");
    expect(JSON.parse(created.calls[0]!.body.toString())).toEqual({ name: "deploy" });
    expect(created.out).toEqual(["created API key deploy (k2); it's shown only this once:", "irt_key_cd34secret"]);
    const deleted = await cmd("api-keys", "delete", "k1");
    expect([deleted.calls[0]!.method, deleted.calls[0]!.path, deleted.out]).toEqual(["DELETE", "/projects/demo/api-keys/k1", ["deleted API key k1"]]);
    expect((await cmd("api-keys", "create")).err).toEqual(["irt: use irt api-keys create <name>"]);
  });

  it("manage signing keys", async () => {
    expect((await cmd("signing-keys", "list")).out).toEqual(["s1  created 2026-11-01T00:00:00Z"]);
    const created = await cmd("signing-keys", "create");
    expect([created.calls[0]!.method, created.calls[0]!.path, created.calls[0]!.body.length]).toEqual(["POST", "/projects/demo/signing-keys", 0]);
    expect(created.out).toEqual(["created signing key s2; its secret is shown only this once:", "c2VjcmV0"]);
    const deleted = await cmd("signing-keys", "delete", "s1");
    expect([deleted.calls[0]!.method, deleted.calls[0]!.path, deleted.out]).toEqual([
      "DELETE",
      "/projects/demo/signing-keys/s1",
      ["deleted signing key s1; player tokens it signed no longer connect"],
    ]);
    expect((await cmd("signing-keys", "delete")).err).toEqual(["irt: use irt signing-keys delete <id>, with an ID from irt signing-keys list"]);
    expect((await cmd("signing-keys", "rotate")).err).toEqual(["irt: use irt signing-keys list, create or delete <id>"]);
  });

  it("show, set and unset the webhook URL, and rotate its secret", async () => {
    expect((await cmd("webhooks", "show")).out).toEqual(["no webhook URL; set one with irt webhooks set <url>"]);
    const set = await cmd("webhooks", "set", "https://example.com/hook");
    expect([set.calls[0]!.method, set.calls[0]!.path, JSON.parse(set.calls[0]!.body.toString())]).toEqual([
      "PATCH",
      "/projects/demo",
      { settings: { webhookUrl: "https://example.com/hook" } },
    ]);
    const unset = await cmd("webhooks", "unset");
    expect(JSON.parse(unset.calls[0]!.body.toString())).toEqual({ settings: { webhookUrl: null } });
    const rotated = await cmd("webhooks", "rotate-secret");
    expect([rotated.calls[0]!.method, rotated.calls[0]!.path]).toEqual(["POST", "/projects/demo/webhook-secret"]);
    expect(rotated.out).toEqual(["events are signed with this new secret from now on; it's shown only this once:", "whsec_new"]);
    expect((await cmd("webhooks", "set")).err).toEqual(["irt: use irt webhooks set <url>, an https URL"]);
  });

  it("delete a project only with --yes, saying its slug is never reused", async () => {
    const refused = await cmd("projects", "delete", "demo");
    expect(refused.calls).toEqual([]);
    expect(refused.err).toEqual([
      "irt: deleting demo stops its site and rooms for good, and its slug can never be used again, not even by you; run irt projects delete demo --yes",
    ]);
    const deleted = await cmd("projects", "delete", "demo", "--yes");
    expect(deleted.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["DELETE /projects/demo"]);
    expect(deleted.out).toEqual(["deleted project demo; the slug demo is never reused"]);
  });

  it("show who is logged in, the project's status and its usage", async () => {
    expect((await cmd("whoami")).out).toEqual([`logged in to ${apiUrl} as ada (Ada)`, "tenant ada", "credits $12.50"]);
    expect((await cmd("status")).out).toEqual([
      "project demo (Demo) in eu",
      "live build b2, uploaded 2026-11-02T00:00:00Z",
      "  room type default: schema 0x0000000a",
      "build b3 crash-looped and was rolled back to build b2 at 2026-11-03T00:10:00Z: 5 crashes within 5 minutes of going live; the last: room r1 stopped: boom",
      "the live build crashed 3 times in the last hour, so its rooms may be failing; last crash at 2026-11-04T09:58:00Z: room r1 stopped: TypeError: boom; see irt logs",
      "1 active room, 2 players",
    ]);
    const used = await cmd("usage", "--from", "2026-11-01", "--to", "2026-11-02");
    expect(used.calls[0]!.path).toBe("/projects/demo/usage?from=2026-11-01&to=2026-11-02");
    expect(used.out).toEqual(["2026-11-02  standard 1.50h, 12 connections, 3.5 MB, 2.5 build-minutes  $0.42", "total $0.42 from 2026-11-01 to 2026-11-02"]);
    expect((await cmd("usage", "--from", "yesterday")).err).toEqual(["irt: --from yesterday isn't a date; use YYYY-MM-DD, in UTC"]);
  });

  it("show the project's settings, one per line", async () => {
    expect((await cmd("settings")).out).toEqual([
      "voice.enabled  true",
      "voice.maxSpeakers  64",
      'rooms.buildUpdate  "hibernate"',
      'rooms.retention  "7d"  (a room type\'s own retention wins; see irt status)',
      'data.player.clientWrite  ["name"]',
      "webhookUrl  null",
    ]);
  });

  it("show each build's stats, or one build's by minute", async () => {
    const all = await cmd("stats", "--from", "2026-11-03T10:00:00Z");
    expect(all.calls[0]!.path).toBe("/projects/demo/stats?from=2026-11-03T10%3A00%3A00Z");
    expect(all.out).toEqual([
      "build b2 (live)  peak 8 players, 2 rooms, 1 reconnects, 3 crashes, 0 errors, 5400 ticks, tick avg 1.15 ms, max 3.20 ms, ran 80% of its ticks, CPU 40% of reserved, peak 120%",
      "  last crash at 2026-11-04T09:58:00Z: room r1 stopped: TypeError: boom",
      "build b1  peak 1 players, 1 rooms, 0 reconnects, 2 errors, no ticks",
      "tick cost is the room hosts' own measurement, per build; irt dev's inspector shows it per room and hook",
    ]);
    const one = await cmd("stats", "--build", "b2");
    expect(one.calls[0]!.path).toBe("/projects/demo/builds/b2/stats");
    expect(one.out).toEqual(["2026-11-04T10:05:00Z  peak 8 players, 2 rooms, 0 reconnects, 0 errors, 1800 ticks, tick avg 1.10 ms, max 2.50 ms"]);
  });

  it("roll back to the build before the live one, saying what happens to running rooms", async () => {
    const back = await cmd("rollback");
    expect(back.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /projects/demo", "GET /projects/demo/builds", "POST /projects/demo/builds/b1/live", "GET /projects/demo/rooms"]);
    expect(back.out).toEqual([
      "rolled demo back to build b1; it's live, with its site and its declared settings",
      "  room type default: schema 0x00000009",
      "1 running room on another build moves to build b1 now: each hibernates and wakes on it, a few a second on each host, and its clients reconnect (rooms.buildUpdate is restart)",
      "room state of type default: version 2 to 1, a rollback; rooms at a newer version wake from their room state from before the migration, losing progress since then; rooms with none kept, such as rooms created since or whose kept state expired after 7 days, fail to wake",
    ]);
    const named = await cmd("rollback", "b3");
    expect(named.calls.at(-2)!.path).toBe("/projects/demo/builds/b3/live");
    expect(named.out).toEqual([
      "rolled demo back to build b3; it's live, with its site and its declared settings",
      "  room type default: schema 0x0000000a",
      "  room type match: schema 0x0000000b, large, max 8 players",
      "  room type chat: native, schema 0x9437de34",
      "1 running room on another build stays on its build until it next hibernates, within a minute of its last player leaving, then wakes on build b3 (rooms.buildUpdate is hibernate). Until then a page from build b3's site gets 4004 from it if the schema changed, and calls the build adds fail there; `irt restart` moves it now",
      "room state of type default: compatible, at version 2; rooms wake from the live build's room state without a migration:",
      "  added token.label (string); room state without it loads with its default value",
      "room state of type match: unchanged, at version 4",
    ]);
    expect((await cmd("rollback", "b2")).err).toEqual(["irt: build b2 is already live"]);
  });

  it("say when a breaking change goes live because no room holds room state at its version", async () => {
    const back = await cmd("rollback", "b5");
    expect(back.out.slice(-2)).toEqual([
      "room state of type default: changed at version 2 without a migration, which is allowed because no room the project keeps holds room state at version 2; rooms created or woken from now on start from this build's schema:",
      "  removed entity kind wall, so room state with wall entities won't load",
    ]);
  });

  it("restart running rooms, or one, on the live build", async () => {
    const all = await cmd("restart");
    expect(all.calls.map((c) => [c.method, c.path, JSON.parse(c.body.toString())])).toEqual([["POST", "/projects/demo/restart", {}]]);
    expect(all.out).toEqual(["restarting 3 running rooms: each hibernates and wakes on the live build, a few a second on each host, and its clients reconnect"]);
    const one = await cmd("restart", "r1");
    expect(JSON.parse(one.calls[0]!.body.toString())).toEqual({ room: "r1" });
    expect(one.out).toEqual(["restarting room r1: it hibernates and wakes on the live build, and its clients reconnect"]);
    expect((await cmd("restart", "gone")).err).toEqual(["irt: POST /projects/demo/restart failed with 404: the room isn't active"]);
  });

  it("list each breaking change when the control server refuses a build", async () => {
    const refused = await cmd("rollback", "b4");
    expect(refused.out).toEqual([]);
    expect(refused.err).toEqual([
      "build b4 isn't live; these changes to room type default's room state need a version bump and a migration:",
      "  removed entity kind wall, so room state with wall entities won't load",
      "irt: build b4 can't replace the live build b2: it changes room state without a version bump, both builds being at version 2: removed entity kind wall, so room state with wall entities won't load. Bump `version` in defineRoom to 3 and add a migration",
    ]);
  });

  it("name the room type a refused build drops", async () => {
    const refused = await cmd("rollback", "b6");
    expect(refused.err).toEqual([
      "build b6 isn't live; it drops room type match, which rooms still have records of",
      "irt: build b6 drops room type match, and 3 rooms of that type have records; delete them or keep the type",
    ]);
  });

  it("list, add and remove bans", async () => {
    expect((await cmd("bans", "list")).out).toEqual(["mallory  permanent  spam", "guest:ab12  until 2026-11-05T10:00:00.000Z"]);
    const added = await cmd("bans", "add", "mallory", "--reason", "spam");
    expect(JSON.parse(added.calls[0]!.body.toString())).toEqual({ player: "mallory", reason: "spam" });
    expect(added.out).toEqual(["banned mallory; their connections close within seconds"]);
    const before = Date.now();
    const timed = await cmd("bans", "add", "guest:ab12", "--for", "12h");
    const expires = Date.parse(JSON.parse(timed.calls[0]!.body.toString()).expiresAt);
    expect(expires - before).toBeGreaterThanOrEqual(12 * 3_600_000);
    expect(expires - before).toBeLessThan(12 * 3_600_000 + 60_000);
    expect(timed.out[0]).toMatch(/^banned guest:ab12 until \d{4}-/);
    const removed = await cmd("bans", "remove", "guest:ab12");
    expect([removed.calls[0]!.method, removed.calls[0]!.path, removed.out]).toEqual(["DELETE", "/projects/demo/bans/guest%3Aab12", ["unbanned guest:ab12"]]);
    expect((await cmd("bans", "add", "x", "--for", "1y")).err).toEqual(["irt: --for 1y isn't a length; use minutes, hours or days, such as 30m, 12h or 7d"]);
    expect((await cmd("bans", "add")).err).toEqual(["irt: irt bans add needs a player ID"]);
  });

  it("list a leaderboard's best scores and delete a player's", async () => {
    const top = await cmd("leaderboards", "top", "fastest", "--period", "week", "--limit", "5");
    expect(JSON.parse(top.calls[0]!.body.toString())).toEqual({ op: "board.top", collection: "fastest", period: "week", limit: 5 });
    expect(top.out).toEqual(['1  guest:cd13  25690  {"name":"Alice"}', "2  ada  31000"]);
    const deleted = await cmd("leaderboards", "delete", "fastest", "guest:cd13");
    expect(JSON.parse(deleted.calls[0]!.body.toString())).toEqual({ op: "entry.delete", collection: "fastest", id: "guest:cd13" });
    expect(deleted.out).toEqual(["deleted guest:cd13's score from fastest, in every period"]);
    expect((await cmd("leaderboards", "delete", "fastest", "bob")).out).toEqual(["bob has no score on fastest"]);
    expect((await cmd("leaderboards", "delete", "fastest")).err).toEqual(["irt: irt leaderboards delete needs a board's name and a player ID, as top prints it"]);
    expect((await cmd("leaderboards", "top", "slowest")).err).toEqual([`irt: POST /projects/demo/data failed with 404: collection "slowest" isn't declared`]);
    expect((await cmd("leaderboards", "top", "fastest", "--limit", "500")).err).toEqual(["irt: --limit 500 isn't a number from 1 to 100"]);
  });

  it("print logs, and stream them with --follow", async () => {
    const rolledBack = "build b3 crash-looped and was rolled back to build b2 at 2026-11-03T00:10:00Z: 5 crashes within 5 minutes of going live; the last: room r1 stopped: boom; build b2 and its site are live until the next deploy";
    expect((await cmd("logs")).out).toEqual([rolledBack, "t0 - stdout loaded", "t1 r1 stderr boom", "t2 r1 warn careful"]);
    const warn = await cmd("logs", "--level", "warn");
    expect(warn.calls[1]!.path).toBe("/projects/demo/logs?level=warn");
    expect(warn.out).toEqual([rolledBack, "no log lines at warn or above: logs hold what room code prints and the errors of rooms and room hosts, so quiet rooms write none"]);
    expect((await cmd("logs", "--level", "loud")).err).toEqual(["irt: --level loud isn't a level; use debug, info, warn or error"]);
    expect((await cmd("logs", "--follow")).out).toEqual([rolledBack, "t2 r1 (match) stdout streamed"]);
    const room = await cmd("logs", "--room", "r9", "--follow");
    expect(room.calls[1]!.path).toBe("/projects/demo/logs?room=r9&follow=1");
    expect((await cmd("logs", "--room", "r9")).out).toEqual([
      rolledBack,
      "no log lines from room r9: logs hold what room code prints and the errors of rooms and room hosts, so quiet rooms write none",
    ]);
    expect((await cmd("logs", "--since", "2026-11-05T00:00:00Z")).out).toEqual([
      rolledBack,
      "no log lines since 2026-11-05T00:00:00Z: logs hold what room code prints and the errors of rooms and room hosts, so quiet rooms write none",
    ]);
  });

  it("read logs --since as a length back from now or a time", async () => {
    const before = Date.now();
    const recent = await cmd("logs", "--since", "10m");
    const since = Date.parse(new URLSearchParams(recent.calls[1]!.path.split("?")[1]).get("since")!);
    expect(Math.abs(before - 10 * 60_000 - since)).toBeLessThan(5_000);
    const at = await cmd("logs", "--since", "2026-11-05T00:00:00+01:00");
    expect(at.calls[1]!.path).toBe("/projects/demo/logs?since=2026-11-04T23%3A00%3A00.000Z");
    expect((await cmd("logs", "--since", "yesterday")).err).toEqual([
      "irt: --since yesterday isn't a length or a time; use 10m, 2h, 1d or an ISO 8601 time such as 2026-11-11T21:00:00Z",
    ]);
  });

  it("list build jobs, and print a job's log, following it until the job ends", async () => {
    expect((await cmd("builds")).out).toEqual([
      "j2  f00dfac  main  running  -  -  Add a lobby",
      "j1  a1b2c3d  main  succeeded  1m 35s  $0.0079  tests ✓ 12  Faster trees",
    ]);
    const followed = await cmd("builds", "logs", "j1");
    expect(followed.out).toEqual(["t1 install added 212 packages", "t2 build built in 3.1s", "build job j1 succeeded; its build b7 is live"]);
    expect(followed.calls.map((c) => c.path)).toEqual([
      "/projects/demo/build-jobs/j1/log?after=0",
      "/projects/demo/build-jobs/j1/log?after=1",
      "/projects/demo/build-jobs/j1/log?after=2",
      "/projects/demo/build-jobs/j1",
    ]);
    const failed = await cmd("builds", "logs", "j9");
    expect(failed.code).toBe(1);
    expect(failed.out).toEqual([
      "t1 build error TS2304",
      "the log reached its limit, so its later lines were left out",
      "tests: 11 passed, 1 failed",
      "✗ src/room.test.ts › race > counts a lap\n    expected 2 to be 3",
    ]);
    expect(failed.err).toEqual(["irt: build job j9 failed: the tests failed: 11 passed, 1 failed"]);
    expect((await cmd("builds", "logs")).err).toEqual(["irt: use irt builds, or irt builds logs <id> with an ID from irt builds"]);
  }, 10_000);

  it("reject unknown commands and flags in one line", async () => {
    expect((await cmd("bogus")).err).toEqual(["irt: unknown command bogus; see `irt help`"]);
    const t = io();
    expect(await run(["rooms", "list", "--nope"], t)).toBe(1);
    expect(t.errors[0]).toMatch(/^irt: Unknown option '--nope'.*; see `irt help`$/);
  });

  it("name the command as npx ran it in usage and hints", async () => {
    const t = io({ npm_command: "exec" });
    expect(await run(["signin"], t)).toBe(1);
    expect(t.errors).toEqual(["irt: unknown command signin; see `npx @irtio/cli help`"]);
    expect(await run(["help"], t)).toBe(0);
    expect(t.lines[0]).toMatch(/^usage: npx @irtio\/cli <command> \[options\]\n/);
    expect(await run(["logs", "-h"], t)).toBe(0);
    expect(t.lines[1]).toMatch(/^usage: npx @irtio\/cli logs /);
  });
});

describe("project workflow", () => {
  let project: string;

  beforeAll(() => {
    // The scaffolded project imports the published entry points, which a fresh checkout hasn't built.
    const tsc = join(repo, "node_modules", "typescript", "bin", "tsc");
    for (const p of ["protocol", "room", "client", "testing", "physics", "cli"]) {
      const build = join(repo, "packages", p, "tsconfig.build.json");
      execFileSync(process.execPath, [tsc, "-p", existsSync(build) ? build : join(repo, "packages", p, "tsconfig.json")], { stdio: "inherit" });
    }
    project = join(mkdtempSync(join(tmpdir(), "irt-e2e-")), "e2e-game");
  }, 120_000);

  it("scaffolds a project whose test passes and which builds into the control server's format", async () => {
    const t = io();
    expect(await run(["init", project], t)).toBe(0);
    expect(t.lines).toEqual([
      `created ${project} for the project e2e-game`,
      "the slug comes from the directory's name; to change it, edit `project` in irt.config.ts or run irt init with --project <slug>",
      `next: cd ${project}, npm install, then npx @irtio/cli dev`,
      "to deploy: npx @irtio/cli login, npx @irtio/cli projects create e2e-game if it doesn't exist yet, then npx @irtio/cli deploy",
    ]);
    // A junction, which Windows lets any user make; elsewhere the type is ignored.
    symlinkSync(join(repo, "node_modules"), join(project, "node_modules"), "junction");
    expect((await loadConfig(project)).config).toEqual({ project: "e2e-game", rooms: { default: "src/room.ts" }, site: { dir: "web" } });

    const inProject = io({}, project);
    // A repository cloned into the project brings tests of its own, which the project's don't include.
    const vendored = join(project, "vendor", "lib", "src");
    mkdirSync(vendored, { recursive: true });
    writeFileSync(join(vendored, "lib.test.ts"), 'import { it } from "vitest";\nit("fails", () => { throw new Error("vendored"); });\n');
    execFileSync(process.execPath, [findBin(project, "vitest")!, "run"], { cwd: project, stdio: "pipe" });
    rmSync(join(project, "vendor"), { recursive: true });

    expect(await run(["build"], inProject)).toBe(0);
    expect(inProject.errors, "the scaffold imports no Node module a room host may not offer").toEqual([]);
    const tarball = join(project, ".irt", "build", "build.tar.gz");
    const entries = untar(gunzipSync(readFileSync(tarball)));
    expect(entries.map((e) => e.path).sort()).toEqual(["irt-build.json", "room/default.mjs", "room/default.mjs.map", "site/index.html", "site/project.js", "site/schema.js"]);
    const manifest = JSON.parse(entries.find((e) => e.path === "irt-build.json")!.data.toString());
    expect(manifest).toEqual({
      format: 2,
      sdk: SDK_VERSION,
      project: "e2e-game",
      site: { crossOriginIsolated: false, spa: false },
      types: {
        default: { entry: "default.mjs", schemaHash: hashHex(schema.hash), schema: manifestOf(schema), stateVersion: 1 },
      },
    });
    expect(entries.find((e) => e.path === "room/default.mjs")!.data.toString()).not.toMatch(/from "@irtio\//);
    const html = entries.find((e) => e.path === "site/index.html")!.data.toString();
    expect(html).toContain('{ "imports": { "@irtio/client": "https://irt.io/client/5.js" } }');
    expect(html).toContain('import { Player, schema } from "./schema.js";');
    // A browser asks for /favicon.ico without one, which logs a 404 on every page.
    expect(html).toContain('<link rel="icon" href="data:," />');
  }, 120_000);

  it("builds each room type into the manifest, a party as a native type with the empty schema", async () => {
    const path = join(project, "irt.config.ts");
    const good = readFileSync(path, "utf8");
    const rooms = 'rooms: { default: "src/room.ts", match: { room: "src/room.ts", size: "large", maxPlayers: 8, retention: "1d" }, chat: { party: { maxPlayers: 4, to: { type: "default" } } } },';
    writeFileSync(path, good.replace('rooms: { default: "src/room.ts" },', rooms));
    try {
      const t = io({}, project);
      expect(await run(["build", "--no-typecheck"], t)).toBe(0);
      const hash = hashHex(schema.hash);
      expect(t.lines.slice(1)).toEqual([`  room type default: schema ${hash}`, `  room type match: schema ${hash}, large, max 8 players, retention 1d`, "  room type chat: party of 1 to 4 players to default, small"]);
      const entries = untar(gunzipSync(readFileSync(join(project, ".irt", "build", "build.tar.gz"))));
      expect(entries.map((e) => e.path).filter((p) => p.startsWith("room/"))).toEqual(["room/default.mjs", "room/default.mjs.map", "room/match.mjs", "room/match.mjs.map"]);
      const kinds = manifestOf(schema);
      const manifest = entries.find((e) => e.path === "irt-build.json")!.data.toString();
      expect(Object.keys(JSON.parse(manifest))).toEqual(["format", "sdk", "project", "site", "types"]);
      expect(JSON.parse(manifest).types).toEqual({
        default: { entry: "default.mjs", schemaHash: hash, schema: kinds, stateVersion: 1 },
        match: { entry: "match.mjs", schemaHash: hash, schema: kinds, stateVersion: 1, size: "large", maxPlayers: 8, retention: "1d" },
        chat: {
          native: true,
          schemaHash: "0x92b23f35e1453d14",
          schema: manifestKinds(defineSchema({})),
          stateVersion: 1,
          tickRate: 20,
          size: "small",
          lobby: { minPlayers: 1, maxPlayers: 4, start: "allReady", countdown: 5, to: { type: "default", quickJoin: false }, stay: true, bots: null },
        },
      });
      expect(Object.keys(JSON.parse(manifest).types.match)).toEqual(["entry", "schemaHash", "schema", "stateVersion", "size", "maxPlayers", "retention"]);
    } finally {
      writeFileSync(path, good);
    }
  }, 60_000);

  it("builds a lobby's settings into the manifest with its defaults, and refuses bots its target doesn't run", async () => {
    const path = join(project, "irt.config.ts");
    const good = readFileSync(path, "utf8");
    const lobby = (extra: string) =>
      `rooms: { default: "src/room.ts", lobby: { lobby: { minPlayers: 2, maxPlayers: 4, to: { type: "default" }${extra} } } },`;
    try {
      writeFileSync(path, good.replace('rooms: { default: "src/room.ts" },', lobby("")));
      const t = io({}, project);
      expect(await run(["build", "--no-typecheck"], t)).toBe(0);
      expect(t.lines.at(-1)).toBe("  room type lobby: lobby of 2 to 4 players to default, small");
      const entries = untar(gunzipSync(readFileSync(join(project, ".irt", "build", "build.tar.gz"))));
      const manifest = JSON.parse(entries.find((e) => e.path === "irt-build.json")!.data.toString());
      expect(manifest.types.lobby.lobby).toEqual({ minPlayers: 2, maxPlayers: 4, start: "allReady", countdown: 5, to: { type: "default", quickJoin: false }, stay: false, bots: null });

      writeFileSync(path, good.replace('rooms: { default: "src/room.ts" },', lobby(', bots: { behaviour: "racer" }')));
      const refused = io({}, project);
      expect(await run(["build", "--no-typecheck"], refused)).toBe(1);
      expect(refused.errors.join("\n")).toContain('rooms.lobby.lobby.bots.behaviour is "racer", which room type default doesn\'t declare in its bots');
    } finally {
      writeFileSync(path, good);
    }
  }, 60_000);

  it("scaffolds the physics template, whose prediction test passes and whose page needs no build", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "irt-init-")), "ball-pit");
    const t = io();
    expect(await run(["init", dir, "--template", "physics"], t)).toBe(0);
    symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "junction");
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const physics = JSON.parse(readFileSync(join(repo, "packages", "physics", "package.json"), "utf8"));
    expect(pkg.dependencies["@irtio/physics"]).toBe(`^${SDK_VERSION}`);
    // The room's Rapier is the one irt.io's physics bundle has built in.
    expect(pkg.dependencies["@dimforge/rapier2d-compat"]).toBe(physics.peerDependencies["@dimforge/rapier2d-compat"]);
    const html = readFileSync(join(dir, "web", "index.html"), "utf8");
    expect(html).toContain('"@irtio/physics/rapier2d": "https://irt.io/physics/5/rapier2d.js"');
    expect(html).toContain('import { Ball, Player, schema, stepper, Wall } from "./shared.js";');

    execFileSync(process.execPath, [findBin(dir, "vitest")!, "run"], { cwd: dir, stdio: "pipe" });
    const inProject = io({}, dir);
    const built = await run(["build"], inProject);
    expect(inProject.errors).toEqual([]);
    expect(built).toBe(0);
    const entries = untar(gunzipSync(readFileSync(join(dir, ".irt", "build", "build.tar.gz"))));
    expect(entries.map((e) => e.path).sort()).toEqual(["irt-build.json", "room/default.mjs", "room/default.mjs.map", "site/index.html", "site/project.js", "site/shared.js"]);

    expect(await run(["init", join(dir, "x"), "--template", "pinball"], t)).toBe(1);
    expect(t.errors).toEqual(["irt: --template pinball isn't a template; use default or physics"]);
  }, 120_000);

  it("scaffolds for the project --project names", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "irt-init-")), "Game Dir");
    const t = io();
    expect(await run(["init", dir, "--project", "space-race"], t)).toBe(0);
    expect(t.lines[0]).toBe(`created ${dir} for the project space-race`);
    expect(readFileSync(join(dir, "irt.config.ts"), "utf8")).toContain('project: "space-race"');
    const page = readFileSync(join(dir, "web", "index.html"), "utf8");
    expect(page).toContain("connect(`${PROJECT}main`, { schema })");
    const project = readFileSync(join(dir, "web", "project.js"), "utf8");
    expect(project).toContain('"https://rooms.irt.io/space-race/"');
    for (const [pageUrl, expected] of [
      ["http://localhost:8000/", "http://localhost:8000/space-race/"],
      ["http://192.168.1.20:8123/", "http://192.168.1.20:8123/space-race/"],
      ["http://[::1]:8000/", "http://[::1]:8000/space-race/"],
      ["https://space-race.irt-serve.com/", "https://rooms.irt.io/space-race/"],
      ["https://localhost.example.com/", "https://rooms.irt.io/space-race/"],
    ]) {
      expect(runInNewContext(project.replace("export const PROJECT", "const PROJECT") + "\nPROJECT;", { location: new URL(pageUrl!) })).toBe(expected);
    }
    expect(page).not.toContain("irt.config");
    // So `for (const b of document.querySelectorAll(...))` type-checks.
    const tsconfig = JSON.parse(readFileSync(join(dir, "tsconfig.json"), "utf8"));
    expect(tsconfig.compilerOptions.lib).toContain("DOM.Iterable");
    // A client copied into web/ from another game isn't checked until it's added.
    expect(tsconfig.include).toEqual(["src", "web/schema.js", "irt.config.ts", "irt.sim.ts"]);
    // So room code's Buffer and node:buffer, which room hosts offer, type-check.
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).devDependencies["@types/node"]).toMatch(/^\^24\./);
    // So npm 11 doesn't warn about esbuild's install script on every install.
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).allowScripts).toEqual({ esbuild: true });
    expect(await run(["init", join(dir, "x"), "--project", "Bad_Slug"], t)).toBe(1);
    expect(t.errors).toEqual(["irt: --project Bad_Slug isn't a project slug; use 3 to 40 characters of a-z, 0-9 and -, starting with a letter"]);
  });

  it("leaves cd out of the next steps when scaffolding the current directory", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "irt-init-")), "rocket-race");
    mkdirSync(dir);
    const t = io({}, dir);
    expect(await run(["init", "."], t)).toBe(0);
    expect(t.lines.at(-2)).toBe("next: npm install, then npx @irtio/cli dev");
  });

  it("scaffolds beside files it wouldn't overwrite, and refuses ones it would", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "irt-init-")), "notes-game");
    mkdirSync(join(dir, ".git"), { recursive: true });
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "NOTES.md"), "mine\n");
    writeFileSync(join(dir, "src", "words.ts"), "export const words = [];\n");
    const t = io();
    expect(await run(["init", dir], t)).toBe(0);
    expect(readFileSync(join(dir, "NOTES.md"), "utf8")).toBe("mine\n");
    expect(readFileSync(join(dir, "src", "words.ts"), "utf8")).toBe("export const words = [];\n");
    expect(existsSync(join(dir, "src", "room.ts"))).toBe(true);

    writeFileSync(join(dir, "src", "room.ts"), "// my room\n");
    const again = io();
    expect(await run(["init", dir], again)).toBe(1);
    expect(again.errors).toEqual([`irt: ${dir} already has irt.config.ts, package.json, tsconfig.json and 7 more, which init would overwrite; move them, or run \`irt init <new directory>\``]);
    expect(readFileSync(join(dir, "src", "room.ts"), "utf8")).toBe("// my room\n");
  });

  it("leaves login and projects create out of the deploy step when the API says the project exists", async () => {
    const root = mkdtempSync(join(tmpdir(), "irt-init-"));
    const next = async (slug: string) => {
      const t = io({ IRT_TOKEN: "irt_pat_ada", IRT_API_URL: apiUrl });
      calls.length = 0;
      expect(await run(["init", join(root, slug), "--project", slug], t)).toBe(0);
      expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET /projects/${slug}`]);
      return t.lines.slice(-2);
    };
    expect(await next("demo")).toEqual([`next: cd ${join(root, "demo")}, npm install, then npx @irtio/cli dev`, "to deploy: npx @irtio/cli deploy"]);
    expect(await next("fresh")).toEqual([
      `next: cd ${join(root, "fresh")}, npm install, then npx @irtio/cli dev`,
      "to deploy: npx @irtio/cli projects create fresh, then npx @irtio/cli deploy",
    ]);
  });

  it("rejects an invalid setting in irt.config.ts in one line before uploading", async () => {
    const path = join(project, "irt.config.ts");
    const good = readFileSync(path, "utf8");
    writeFileSync(path, good.replace('  site: { dir: "web" },\n', '  site: { dir: "web" },\n  settings: { rooms: { retention: "2y" } },\n'));
    const t = io({ IRT_TOKEN: "irt_key_ci", IRT_API_URL: apiUrl }, project);
    calls.length = 0;
    try {
      expect(await run(["deploy"], t)).toBe(1);
      expect(t.errors).toEqual([
        'irt: irt.config.ts: settings.rooms.retention is "2y"; it must be "none", a number of hours or days such as "12h" or "7d" up to 365 days, or "forever"',
      ]);
      expect(calls).toEqual([]);
    } finally {
      writeFileSync(path, good);
    }
  }, 60_000);

  it("warns, without failing, when room code imports a Node module a room host may not offer", async () => {
    const path = join(project, "src", "room.ts");
    const good = readFileSync(path, "utf8");
    writeFileSync(path, `import { readFileSync } from "node:fs";\nimport { createHash } from "node:crypto";\nexport const read = [readFileSync, createHash];\n${good}`);
    try {
      const t = io({}, project);
      expect(await run(["build", "--no-typecheck"], t)).toBe(0);
      expect(t.errors).toEqual([expect.stringMatching(/^warning: src\/room\.ts imports node:fs, which a room host may not offer; room code can rely on web APIs/)]);
    } finally {
      writeFileSync(path, good);
    }
  }, 60_000);

  it("bundles a text file room code imports as its contents", async () => {
    const path = join(project, "src", "room.ts");
    const good = readFileSync(path, "utf8");
    writeFileSync(join(project, "src", "words.txt"), "apple\nbanana\n");
    writeFileSync(path, `import words from "./words.txt";\nexport const dictionary = new Set(words.split("\\n"));\n${good}`);
    try {
      const out = join(project, ".irt", "words-build");
      expect(await run(["build", "--no-typecheck", "--out", out], io({}, project))).toBe(0);
      expect(readFileSync(join(out, "stage", "room", "default.mjs"), "utf8")).toContain("apple\\nbanana\\n");
    } finally {
      writeFileSync(path, good);
      unlinkSync(join(project, "src", "words.txt"));
    }
  }, 60_000);

  it("refuses to build or deploy a project with type errors unless told not to check", async () => {
    const path = join(project, "src", "room.ts");
    const good = readFileSync(path, "utf8");
    writeFileSync(path, `${good}\nexport const wrong: number = "not a number";\n`);
    const t = io({ IRT_TOKEN: "irt_key_ci", IRT_API_URL: apiUrl }, project);
    calls.length = 0;
    try {
      expect(await run(["build"], t)).toBe(1);
      expect(t.errors).toEqual([
        expect.stringMatching(/^src\/room\.ts\(\d+,\d+\): error TS2322: Type 'string' is not assignable to type 'number'\.$/),
        "irt: the project has type errors (tsc exited with 2); fix them, or pass --no-typecheck to build anyway",
      ]);
      expect(await run(["deploy"], t)).toBe(1);
      expect(calls).toEqual([]);
      expect(await run(["build", "--no-typecheck"], io({}, project))).toBe(0);
    } finally {
      writeFileSync(path, good);
    }
  }, 60_000);

  it("warns when voice is on in only one of the project's settings and the room's definition", () => {
    const dir = mkdtempSync(join(tmpdir(), "irt-voice-"));
    writeFileSync(join(dir, "call.mjs"), "export default { voice: { audible: () => [] } };");
    writeFileSync(join(dir, "quiet.mjs"), "export default {};");
    writeFileSync(join(dir, "broken.mjs"), "throw new Error('loads badly');");
    const types = voiceTypes({ call: join(dir, "call.mjs"), quiet: join(dir, "quiet.mjs"), broken: join(dir, "broken.mjs") });
    expect(types).toEqual(["call"]);
    expect(voiceWarning(false, types)).toMatch(/^warning: room type call declares voice, but the project's voice.enabled is off/);
    expect(voiceWarning(true, [])).toMatch(/^warning: the project's voice.enabled is on, but no room type declares voice/);
    expect(voiceWarning(true, types)).toBeUndefined();
    expect(voiceWarning(false, [])).toBeUndefined();
  });

  it("names why a room module failed to load, and one that never finishes loading", () => {
    const dir = mkdtempSync(join(tmpdir(), "irt-load-"));
    writeFileSync(join(dir, "throws.mjs"), "console.error('an Error the room printed'); throw new TypeError('cannot read the map');");
    writeFileSync(join(dir, "hangs.mjs"), "setInterval(() => {}, 1000); await new Promise(() => {}); export default {};");
    expect(() => inspectRoom(join(dir, "throws.mjs"), "throws")).toThrow(/^loading room type throws failed: cannot read the map$/);
    expect(() => voiceTypes({ quick: join(dir, "throws.mjs"), slow: join(dir, "hangs.mjs") })).toThrow(/^room type slow's module didn't finish loading in 15 s/);
  }, 30_000);

  it("deploys a build and makes it live", async () => {
    const t = io({ IRT_TOKEN: "irt_key_ci", IRT_API_URL: apiUrl }, project);
    calls.length = 0;
    expect(await run(["deploy"], t)).toBe(0);
    expect(t.lines).toEqual([
      "deployed build b1 to e2e-game; it's live",
      "room state of type default: version 1 to 2; rooms run this build's migrations when they wake:",
      "  removed score.moves (u32), so room state that has it won't load",
      "2 running rooms on other builds stay on their builds until they next hibernate, within a minute of their last player leaving, then wake on build b1 (rooms.buildUpdate is hibernate). Until then a page from build b1's site gets 4004 from them if the schema changed, and calls the build adds fail there; `irt restart` moves them now",
      "  site:    https://e2e-game.irt-serve.com",
      "  project: https://rooms.irt.io/e2e-game/, which room URLs go under",
    ]);
expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /projects/e2e-game/builds", "GET /projects/e2e-game/builds", "POST /projects/e2e-game/builds/b1/live", "GET /projects/e2e-game", "GET /projects/e2e-game/rooms"]);
    expect(calls[0]!.type).toBe("application/gzip");
    expect(untar(gunzipSync(calls[0]!.body)).some((e) => e.path === "irt-build.json")).toBe(true);

    const staging = io({ IRT_TOKEN: "irt_key_ci", IRT_API_URL: apiUrl, IRT_ROOMS_URL: "http://127.0.0.1:7405/" }, project);
    expect(await run(["deploy", "--no-typecheck", "--project", "e2e-staging"], staging)).toBe(0);
    expect(staging.lines[1]).toBe(
      "build b8 crash-looped and was rolled back to build b7 at 2026-12-16T18:59:56Z: 5 crashes within 5 minutes of going live; the last: room main stopped: boom; this deploy replaces build b7",
    );
    expect(staging.lines.slice(-2)).toEqual([
      "  site:    http://e2e-staging.localhost:7410",
      "  project: http://127.0.0.1:7405/e2e-staging/, which room URLs go under",
    ]);
    calls.length = 0;
    expect(await run(["deploy", "--no-live"], t)).toBe(0);
    expect(calls).toHaveLength(1);

    const missing = io({ IRT_TOKEN: "irt_pat_ada", IRT_API_URL: apiUrl }, project);
    expect(await run(["deploy", "--no-typecheck", "--project", "racer"], missing)).toBe(1);
    expect(missing.errors).toEqual([
      "irt: there's no project racer in your account; create it with `irt projects create racer`, or run `irt projects list` and set `project` in irt.config.ts to one of yours",
    ]);
  }, 60_000);

  it("prints irt-serve.com for a site when the control server doesn't say where, and no site when it says none", async () => {
    const old = io({ IRT_TOKEN: "irt_key_ci", IRT_API_URL: apiUrl }, project);
    expect(await run(["deploy", "--no-typecheck", "--project", "e2e-old"], old)).toBe(0);
    expect(old.lines).toEqual([
      "deployed build b1 to e2e-old; it's live",
      "running rooms on other builds stay on their builds until they next hibernate, within a minute of their last player leaving, then wake on build b1 (rooms.buildUpdate is hibernate). Until then a page from build b1's site gets 4004 from them if the schema changed, and calls the build adds fail there; `irt restart` moves them now",
      "  site:    https://e2e-old.irt-serve.com",
      "  project: https://rooms.irt.io/e2e-old/, which room URLs go under",
    ]);
    const none = io({ IRT_TOKEN: "irt_key_ci", IRT_API_URL: apiUrl }, project);
    expect(await run(["deploy", "--no-typecheck", "--project", "e2e-nosite"], none)).toBe(0);
    expect(none.lines).toEqual([
      "deployed build b1 to e2e-nosite; it's live",
      "no running room is on another build; rooms wake on build b1",
      "  project: https://rooms.irt.io/e2e-nosite/, which room URLs go under",
    ]);
  }, 60_000);

  it("points a deploy refused for a schema change at irt migrate create", async () => {
    const t = io({ IRT_TOKEN: "irt_key_ci" }, project);
    expect(await run(["deploy", "--no-typecheck", "--project", "e2e-refused"], t)).toBe(1);
    expect(t.errors).toEqual([
      "build b4 isn't live; these changes to room type default's room state need a version bump and a migration:",
      "  removed player.hp (u8), so room state that has it won't load",
      "irt migrate create <name> prints the migration step these changes need",
      "irt: build b4 can't replace the live build b2: it changes room state without a version bump",
    ]);
  }, 60_000);

  it("prints the migration step from the live build's room state to the project's", async () => {
    const t = io({ IRT_TOKEN: "irt_key_ci" }, project);
    calls.length = 0;
    expect(await run(["migrate", "create", "hp-to-color"], t)).toBe(0);
    expect(t.errors).toEqual([]);
    expect(calls.map((c) => [`${c.method} ${c.path}`, JSON.parse(c.body.toString())])).toEqual([
      ["POST /projects/e2e-game/schema-check", { type: "default", schema: manifestOf(schema), stateVersion: 1 }],
    ]);
    expect(t.lines.join("\n")).toBe(
      [
        "room type default is at version 3 in the live build b9 and 1 here; 1 change needs one",
        "set `version: 4` in defineRoom and add this to its `migrations`:",
        "",
        "// hp-to-color: room state from version 3 to 4.",
        "// Compared with the live build's:",
        "//   removed player.hp (u8), so room state that has it won't load",
        "//   added player.color (string); room state without it loads with its default value",
        "// A rename shows as a removal plus an addition: move the old values to the new name before deleting them.",
        "4: (data) => {",
        "  for (const e of data.entities) {",
        '    if (e.kind === "player") {',
        "      delete e.values.hp;",
        "    }",
        "  }",
        "  return data;",
        "},",
      ].join("\n"),
    );
    expect(await run(["migrate", "create", "x", "--type", "lobby"], t)).toBe(1);
    expect(t.errors).toEqual(["irt: irt.config.ts has no room type lobby"]);
  }, 60_000);

  it("runs the room host and site locally with the sites Worker's headers", async () => {
    const path = join(project, "irt.config.ts");
    writeFileSync(path, readFileSync(path, "utf8").replace('site: { dir: "web" }', 'site: { dir: "web", crossOriginIsolated: true, spa: true }'));
    const t = io({}, project);
    const { config } = await loadConfig(project);
    const server = await dev(t, project, { ...config, settings: { ...config.settings, data: { player: { clientWrite: ["settings"] } } } }, 0, false);
    try {
      const page = await fetch(`${server.url}/`);
      expect(page.status).toBe(200);
      expect(page.headers.get("cross-origin-opener-policy")).toBe("same-origin");
      expect(page.headers.get("cross-origin-embedder-policy")).toBe("require-corp");
      const html = await page.text();
      expect(server.project).toBe(`${server.url}/e2e-game/`);
      expect(html, "the page is served as the site has it").toBe(readFileSync(join(project, "web", "index.html"), "utf8"));
      expect((await fetch(`${server.url}/schema.js`)).headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      expect((await fetch(`${server.url}/some/route`)).status).toBe(200);
      expect((await fetch(`${server.url}/api/x`)).status).toBe(404);

      const client = await connect(`${server.project}main`, { schema });
      await client.calls.move({ dx: 1, dy: 0 });
      await until(() => client.state.moves === 1);
      const inspected = await (await fetch(`${server.url}/v1/dev/rooms/e2e-game/main`)).json();
      expect(inspected).toMatchObject({ state: { moves: 1 }, connections: [{ player: client.player }] });
      expect((await fetch(`${server.url}/v1/dev/`)).headers.get("content-type")).toBe("text/html; charset=utf-8");
      const listed = await (await fetch(`${server.url}/v1/projects/e2e-game/rooms?status=all`)).json();
      expect(listed).toEqual({ rooms: [expect.objectContaining({ id: "main", status: "active", players: 1, url: `${server.project}main` })], cursor: null });
      expect((await fetch(`${server.url}/v1/projects/other-game/rooms`)).status).toBe(404);
      const data = dataClient(server.project);
      await data.playerData.set("settings", { volume: 2 });
      client.close();
      await server.reload();
      const again = await connect(`${server.project}main`, { schema });
      expect(again.state.moves).toBe(1);
      again.close();
      expect(await data.playerData.get("settings")).toEqual({ value: { volume: 2 }, version: 1 });
      expect(existsSync(join(project, ".irt", "data", "data.sqlite"))).toBe(true);
      expect(readFileSync(join(project, ".irt", "dev", "url"), "utf8")).toBe(server.url);
    } finally {
      await server.close();
    }
    expect(existsSync(join(project, ".irt", "dev", "url"))).toBe(false);
  }, 60_000);

  it("generates a dev signing key that player tokens are signed with, as a project's", async () => {
    const { config } = await loadConfig(project);
    const server = await dev(io({}, project), project, config, 0, false);
    try {
      expect(server.signingKey).toBe(readFileSync(join(project, ".irt", "data", "signing-key"), "utf8").trim());
      const token = await playerToken({ key: server.signingKey!, project: "e2e-game", player: "ada" });
      const client = await connect(`${server.project}signed`, { schema, token });
      expect(client.player).toBe("ada");
      client.close();
    } finally {
      await server.close();
    }
  }, 60_000);

  it("runs every room type locally, parties included", async () => {
    const { config } = await loadConfig(project);
    const server = await dev(io({}, project), project, { ...config, rooms: { default: "src/room.ts", duel: "src/room.ts", chat: { party: { maxPlayers: 4, to: { type: "default" } } } } }, 0, false);
    try {
      const plain = await connect(`${server.project}types-a`, { schema });
      const duel = await connect(`${server.project}types-b`, { type: "duel", schema });
      const chat = await connect(`${server.project}types-c`, { type: "chat" });
      await expect(connect(`${server.project}types-a`, { type: "duel", schema })).rejects.toMatchObject({ code: 4015 });
      for (const c of [plain, duel, chat]) c.close();
    } finally {
      await server.close();
    }
  }, 60_000);

  it("deletes every local room with --reset, on its first start only", async () => {
    const { config } = await loadConfig(project);
    const rooms = async (url: string) => {
      const running = (await (await fetch(`${url}/v1/dev/rooms`)).json()) as { rooms: { id: string }[] };
      const kept = (await (await fetch(`${url}/v1/dev/stored`)).json()) as { rooms: { id: string }[] };
      return [...running.rooms, ...kept.rooms].map((r) => r.id).sort();
    };
    const first = await dev(io({}, project), project, config, 0, false);
    try {
      const client = await connect(`${first.project}reset-a`, { schema });
      await client.calls.move({ dx: 1, dy: 0 });
      client.close();
      expect(await rooms(first.url)).toContain("reset-a");
    } finally {
      await first.close();
    }
    const t = io({}, project);
    const server = await dev(t, project, config, 0, false, true);
    try {
      expect(await rooms(server.url)).toEqual([]);
      expect(t.lines.some((l) => l.includes("deleted") && l.includes("room state"))).toBe(true);
      const client = await connect(`${server.project}reset-b`, { schema });
      client.close();
      // One left in the shell doesn't reach the room hosts after the first either.
      process.env.IRT_RESET = "1";
      await server.reload();
      expect(await rooms(server.url)).toEqual(["reset-b"]);
    } finally {
      delete process.env.IRT_RESET;
      await server.close();
    }
  }, 60_000);

  it("sends irt rooms to the project's irt dev while it runs, and prints a migration against its rooms' room state", async () => {
    const { config } = await loadConfig(project);
    const server = await dev(io({}, project), project, config, 0, false);
    const schemaFile = join(project, "web", "schema.js");
    const original = readFileSync(schemaFile, "utf8");
    const step = (against: string) =>
      [
        `room type default is at version 1 in ${against} and 1 here; 1 change needs one`,
        "set `version: 2` in defineRoom and add this to its `migrations`:",
        "",
        "// color-to-hp: room state from version 1 to 2.",
        `// Compared with ${against}:`,
        "//   removed player.color (string), so room state that has it won't load",
        "//   added player.hp (u8); room state without it loads with its default value",
        "// A rename shows as a removal plus an addition: move the old values to the new name before deleting them.",
        "2: (data) => {",
        "  for (const e of data.entities) {",
        '    if (e.kind === "player") {',
        "      delete e.values.color;",
        "    }",
        "  }",
        "  return data;",
        "},",
      ].join("\n");
    try {
      const client = await connect(`${server.project}cli-local`, { schema });
      await client.calls.move({ dx: 1, dy: 0 });
      await until(() => client.state.moves === 1);
      const port = new URL(server.url).port;
      // No login, and an API that isn't there: only irt dev answers.
      const cli = async (...args: string[]) => {
        const t = io({ IRT_API_URL: "http://127.0.0.1:9" }, project);
        const code = await run(args, t);
        return { code, out: t.lines, err: t.errors };
      };
      const using = `using irt dev on :${port} (--remote for the deployed project)`;
      const listed = await cli("rooms", "list");
      expect(listed.err).toEqual([using]);
      expect(listed.out).toContain("cli-local  active  1 players  type default");
      const deeper = io({}, join(project, "src"));
      expect(await run(["rooms", "list", "--local"], deeper)).toBe(0);
      expect(deeper.lines).toContain("cli-local  active  1 players  type default");
      const profiled = await cli("rooms", "profile", "cli-local");
      expect(profiled).toMatchObject({ code: 0, err: [using] });
      expect(profiled.out[0]).toMatch(/^last \d+ ms, in milliseconds:$|^no ticks in the last window/);
      const recorder = io({ IRT_API_URL: "http://127.0.0.1:9" }, project);
      const recording = run(["rooms", "profile", "cli-local", "--record"], recorder);
      await until(() => recorder.errors.some((line) => line.startsWith("recording since ")));
      expect(recorder.errors).toEqual([using, expect.stringMatching(/^recording since \d{4}-.*; press Ctrl-C to stop and print the profile$/)]);
      await client.calls.move({ dx: 1, dy: 0 });
      // A second Ctrl-C while the profile is fetched doesn't lose it.
      process.emit("SIGINT");
      process.emit("SIGINT");
      expect(await recording).toBe(0);
      expect(recorder.errors.at(-1)).toBe("stopping…");
      expect(recorder.lines[0]).toMatch(/^recorded \d+\.\d s from \d{4}-.*, in milliseconds:$/);
      expect(recorder.lines).toContainEqual(expect.stringMatching(/^call +1 × p50 [\d.]+  p95 [\d.]+  max [\d.]+  total [\d.]+$/));
      // The scaffold's room has none of onCreate, onWake and onHibernate, so nothing says their last runs.
      expect(recorder.lines.some((line) => line.startsWith("last runs:"))).toBe(false);
      // A room records one at a time; --stop stops one started elsewhere and prints it.
      const recordingUrl = `${server.url}/v1/dev/rooms/e2e-game/cli-local/profile/recording`;
      expect((await fetch(recordingUrl, { method: "POST" })).status).toBe(200);
      const twice = await cli("rooms", "profile", "cli-local", "--record");
      expect([twice.code, twice.err.at(-1)]).toEqual([1, expect.stringMatching(/has recorded a profile since .*; stop it with `irt rooms profile cli-local --stop` or the inspector's Stop recording button$/)]);
      const stopped = await cli("rooms", "profile", "cli-local", "--stop");
      expect(stopped.code).toBe(0);
      expect(stopped.out[0]).toMatch(/^recorded \d+\.\d s from /);
      expect((await cli("rooms", "profile", "cli-local", "--stop")).err.at(-1)).toMatch(/isn't recording a profile/);
      // A restart of the room host ends the recording, which --record notices and reports.
      const ended = io({ IRT_API_URL: "http://127.0.0.1:9" }, project);
      const cutShort = run(["rooms", "profile", "cli-local", "--record"], ended);
      await until(() => ended.errors.some((line) => line.startsWith("recording since ")));
      expect((await fetch(`${server.url}/v1/dev/host/restart`, { method: "POST" })).status).toBe(200);
      expect(await cutShort).toBe(1);
      expect(ended.errors.at(-1)).toMatch(/^irt: the recording ended before it was stopped: irt dev's room host restarted/);
      // The client reconnects to the new room host, as the commands below expect it to have.
      await vi.waitFor(async () => expect((await (await fetch(`${server.url}/v1/dev/rooms`)).json()).rooms).toMatchObject([{ id: "cli-local", status: "active", connections: 1 }]), { timeout: 10_000 });
      // The default room has no fetch() and refuses messages, so irt dev answers each with its error.
      const fetched = await cli("rooms", "fetch", "cli-local", "/scores");
      expect(fetched.code).toBe(1);
      expect(fetched.err.at(-1)).toMatch(/^irt: GET \/scores failed with 4\d\d: /);
      const sent = await cli("rooms", "send", "cli-local", '{"type":"reset"}');
      expect(sent.code).toBe(1);
      expect(sent.err.at(-1)).toMatch(/^irt: POST \/projects\/e2e-game\/rooms\/cli-local\/messages failed with 422: /);
      const shown = await cli("rooms", "show", "cli-local", "--local");
      expect(shown).toMatchObject({ code: 0, err: [] });
      expect(shown.out[0]).toBe("cli-local  active  1 players");
      expect(shown.out[1]).toMatch(/^type default, build local, standard, not public$/);
      expect(shown.out[2]).toMatch(/^no maxPlayers: /);
      expect(shown.out[3]).toMatch(/^room state: /);
      expect(shown.out[4]).toBe("alarms: none set");
      expect((await cli("rooms", "create")).err.at(-1)).toBe(
        "irt: irt dev creates a room when a client first connects to it, not with irt rooms create; add --remote to create one in the deployed project",
      );
      expect((await cli("rooms", "delete", "cli-local")).err.at(-1)).toBe("irt: irt dev doesn't delete rooms; add --remote to delete one in the deployed project");
      const notLoggedIn = "irt: not logged in: run `irt login`, or start `irt dev` to use local rooms";
      expect((await cli("rooms", "list", "--remote")).err).toEqual([notLoggedIn]);
      expect((await cli("rooms", "list", "--project", "other-game")).err).toEqual(["irt dev serves e2e-game; using the deployed project other-game", notLoggedIn]);
      expect((await cli("rooms", "list", "--local", "--project", "other-game")).err).toEqual(["irt: irt dev serves the project e2e-game, not other-game"]);
      expect((await cli("rooms", "list", "--project", "E2e-Game")).err).toEqual([
        "irt: --project E2e-Game isn't a project slug; use 3 to 40 characters of a-z, 0-9 and -, starting with a letter",
      ]);

      // Listening on every interface, irt dev is called on loopback.
      const urlFile = join(project, ".irt", "dev", "url");
      writeFileSync(urlFile, server.url.replace("127.0.0.1", "0.0.0.0"));
      expect((await cli("rooms", "list", "--local")).out).toContain("cli-local  active  1 players  type default");
      writeFileSync(urlFile, server.url);

      writeFileSync(schemaFile, original.replace('color: "string"', 'hp: "u8"'));
      const against = await cli("migrate", "create", "color-to-hp", "--against", "cli-local");
      expect(against.err).toEqual([]);
      expect(against.out.join("\n")).toBe(step("room cli-local's room state"));
      const base = join(project, ".irt", "data", "rooms", "e2e-game", "cli-local", "base");
      expect((await cli("migrate", "create", "color-to-hp", "--against", base)).out.join("\n")).toBe(step(`the room state in ${base}`));
      const saved = (await (await fetch(`${server.url}/v1/dev/rooms/e2e-game/cli-local/saves`, { method: "POST" })).json()) as { id: string };
      const file = join(project, ".irt", "data", "dev", "saves", "e2e-game", "cli-local", `${saved.id}.bin`);
      expect((await cli("migrate", "create", "color-to-hp", "--against", file)).out.join("\n")).toBe(step(`the room state in ${file}`));
      expect((await cli("migrate", "create", "x", "--against", "nowhere")).err).toEqual(["irt: irt dev has no room nowhere in e2e-game; `irt rooms list --all` lists its rooms"]);
      // A directory isn't a file, so src names a room.
      expect((await cli("migrate", "create", "x", "--against", "src")).err).toEqual(["irt: irt dev has no room src in e2e-game; `irt rooms list --all` lists its rooms"]);
      expect((await cli("migrate", "create", "x", "--against", "web/")).err).toEqual(["irt: there's no file web/"]);
      const cut = join(project, ".irt", "cut.bin");
      writeFileSync(cut, readFileSync(base).subarray(0, 6));
      expect((await cli("migrate", "create", "x", "--against", cut)).err[0]).toMatch(/^irt: \S+cut\.bin isn't an irt dev saved state or a room's stored base \(/);
      client.close();
    } finally {
      writeFileSync(schemaFile, original);
      await server.close();
    }
    const t = io({}, project);
    expect(await run(["rooms", "list"], t)).toBe(1);
    expect(t.errors).toEqual(["irt: not logged in: run `irt login`, or start `irt dev` to use local rooms"]);
    expect(await run(["migrate", "create", "x", "--against", "cli-local"], t)).toBe(1);
    expect(t.errors.at(-1)).toBe("irt: there's no file cli-local, and irt dev isn't running in this project to read room cli-local from; start `irt dev`, or pass a saved state's file");
  }, 60_000);

  it("shows the room in front of what room code prints", async () => {
    const { config } = await loadConfig(project);
    const loud = join(project, "src", "loud.ts");
    writeFileSync(
      loud,
      `import room from "./room.js";
export default {
  ...room,
  onCreate({ room: r }: { room: { id: string } }) { console.log("created " + r.id); console.error("on stderr"); },
  onMessage() { throw new Error("boom"); },
};
`,
    );
    const t = io({}, project);
    const server = await dev(t, project, { ...config, rooms: { default: "src/loud.ts", loud: "src/loud.ts" } }, 0, false);
    try {
      const plain = await connect(`${server.project}loud-a`, { schema });
      const typed = await connect(`${server.project}loud-b`, { type: "loud", schema });
      await until(() => t.lines.includes("[loud-b (loud)] created loud-b") && t.errors.includes("[loud-b (loud)] on stderr"));
      expect(t.lines).toContain("[loud-a] created loud-a");
      expect(t.errors).toContain("[loud-a] on stderr");
      // The room SDK's own error lines print whole, after the room.
      typed.send({});
      await until(() => t.errors.some((l) => l.startsWith("[loud-b (loud)] {")));
      const error = t.errors.find((l) => l.startsWith("[loud-b (loud)] {"))!;
      expect(JSON.parse(error.slice("[loud-b (loud)] ".length))).toMatchObject({ level: "error", room: "loud-b", msg: "onMessage threw; the message was dropped" });
      for (const c of [plain, typed]) c.close();
    } finally {
      await server.close();
      unlinkSync(loud);
    }
  }, 60_000);

  it("names the hook a room stopped in, and the room whose code crashed the room host", async () => {
    const { config } = await loadConfig(project);
    const crash = join(project, "src", "crash.ts");
    writeFileSync(crash, `import room from "./room.js";\nexport default { ...room, onCreate() { setTimeout(() => { throw new Error("late boom"); }, 50); } };\n`);
    const stops = join(project, "src", "stops.ts");
    writeFileSync(stops, `import room from "./room.js";\nexport default { ...room, onCreate() { throw new Error("bad start"); } };\n`);
    const t = io({}, project);
    const server = await dev(t, project, { ...config, rooms: { default: "src/room.ts", crash: "src/crash.ts", stops: "src/stops.ts" } }, 0, false);
    try {
      await expect(connect(`${server.project}stops-a`, { type: "stops", schema })).rejects.toThrow();
      await until(() => t.errors.some((l) => l.startsWith("[stops-a (stops)] room stopped in onCreate: Error: bad start")));
      const client = await connect(`${server.project}crash-a`, { type: "crash", schema });
      await until(() => t.errors.some((l) => l.startsWith("[crash-a (crash)] room host crashed: Error: late boom")), 10_000);
      client.close();
      await until(() => t.errors.some((l) => /^irt dev: the room host exited with code 1 \d+ s after starting, so it isn't restarted/.test(l)), 10_000);
      await server.reload();
      expect((await fetch(`${server.url}/`)).status).toBe(200);
    } finally {
      await server.close();
      unlinkSync(crash);
      unlinkSync(stops);
    }
  }, 60_000);

  it("bundles CommonJS that requires Node's modules", async () => {
    const { config } = await loadConfig(project);
    const dep = join(project, "src", "dep.cjs");
    const cjs = join(project, "src", "cjs.ts");
    writeFileSync(dep, `const { EventEmitter } = require("events");\nmodule.exports = { made: () => new EventEmitter() instanceof EventEmitter };\n`);
    writeFileSync(cjs, `import room from "./room.js";\nimport dep from "./dep.cjs";\nexport default { ...room, onCreate() { console.log("emitter " + dep.made()); } };\n`);
    const t = io({}, project);
    const server = await dev(t, project, { ...config, rooms: { default: "src/room.ts", cjs: "src/cjs.ts" } }, 0, false);
    try {
      const client = await connect(`${server.project}cjs-a`, { type: "cjs", schema });
      await until(() => t.lines.includes("[cjs-a (cjs)] emitter true"));
      client.close();
    } finally {
      await server.close();
      unlinkSync(dep);
      unlinkSync(cjs);
    }
  }, 60_000);

  it("keeps the last good build and its site when a room's file doesn't bundle", async () => {
    const room = join(project, "src", "room.ts");
    const good = readFileSync(room, "utf8");
    const t = io({}, project);
    const server = await dev(t, project, (await loadConfig(project)).config, 0);
    try {
      writeFileSync(room, `${good}\nexport const broken = ;\n`);
      await until(() => t.errors.some((l) => l.startsWith("irt dev: bundling failed: ") && l.endsWith("; fix it and save again")), 10_000);
      expect((await fetch(`${server.url}/`)).status).toBe(200);
      const client = await connect(`${server.project}still`, { schema });
      client.close();
    } finally {
      await server.close();
      writeFileSync(room, good);
    }
  }, 60_000);

  it("runs a lobby locally that hands its people off to another type", async () => {
    const { config } = await loadConfig(project);
    const lobby = { minPlayers: 2, maxPlayers: 2, countdown: 0, to: { type: "default" } };
    const server = await dev(io({}, project), project, { ...config, rooms: { default: "src/room.ts", lobby: { lobby } } }, 0, false);
    try {
      const join = async (player: string) => {
        const room = await connect(`${server.project}lobby-a`, { type: "lobby", targets: { default: schema } });
        const moved = new Promise<string>((resolve, reject) =>
          room.addEventListener("handoff", ({ detail: h }) => (h.client ? resolve(h.room) : reject(h.error))),
        );
        await room.setLobbyReady(true);
        return { room, moved, player };
      };
      const [ada, bob] = [await join("ada"), await join("bob")];
      const [to, again] = await Promise.all([ada.moved, bob.moved]);
      expect(again).toBe(to);
      await until(() => ada.room.readyState === "closed" && bob.room.readyState === "closed", 5000);
    } finally {
      await server.close();
    }
  }, 60_000);

  it("rebuilds on changes to the room's files, not on a log it writes into the project", async () => {
    const t = io({}, project);
    // As `irt dev > dev.log` does: every line lands in a file the watcher sees, and keeps
    // landing in it after the file is deleted.
    mkdirSync(join(project, "scratch"));
    const log = join(project, "scratch", "dev.log");
    const fd = openSync(log, "a");
    const out = t.out;
    t.out = (l) => {
      out(l);
      writeSync(fd, `${l}\n`);
    };
    const server = await dev(t, project, (await loadConfig(project)).config, 0);
    try {
      const rebuilds = () => t.lines.filter((l) => l.startsWith("irt dev: rebuilt")).length;
      const room = join(project, "src", "room.ts");
      writeFileSync(room, `${readFileSync(room, "utf8")}\n`);
      await until(() => rebuilds() === 1, 10_000);
      expect(t.lines.at(-1)).toMatch(/^irt dev: rebuilt and restarted at .+, after a change to src\/room\.ts$/);
      await new Promise((r) => setTimeout(r, 1500));
      expect(rebuilds()).toBe(1);

      unlinkSync(log);
      writeFileSync(room, `${readFileSync(room, "utf8")}\n`);
      await until(() => rebuilds() === 2, 10_000);
      writeFileSync(join(project, ".notes"), "x");
      const gone = join(project, "output.txt");
      const other = openSync(gone, "w");
      unlinkSync(gone);
      for (let i = 0; i < 5; i++) {
        writeSync(other, "x");
        await new Promise((r) => setTimeout(r, 300));
      }
      closeSync(other);
      expect(rebuilds()).toBe(2);
    } finally {
      closeSync(fd);
      await server.close();
    }
  }, 60_000);

  it("rebuilds only the site for other files, keeping rooms running, restarts on irt.config.ts, and prints room code's output", async () => {
    const room = join(project, "src", "room.ts");
    const good = readFileSync(room, "utf8");
    writeFileSync(room, good.replace("  onJoin(connection, { room }) {\n", '  onJoin(connection, { room }) {\n    console.log(`joined ${room.id}`);\n'));
    const configPath = join(project, "irt.config.ts");
    const goodConfig = readFileSync(configPath, "utf8");
    const t = io({}, project);
    const server = await dev(t, project, (await loadConfig(project)).config, 0);
    try {
      const client = await connect(`${server.project}kept`, { schema });
      await until(() => t.lines.includes("[kept] joined kept"), 5000);
      writeFileSync(join(project, "web", "notes.txt"), "notes\n");
      writeFileSync(join(project, "web", "notes.txt.tmp.1432973.e5741a9fabb9"), "notes\n");
      await until(() => t.lines.some((l) => l.startsWith("irt dev: rebuilt")), 10_000);
      await new Promise((r) => setTimeout(r, 1000));
      expect(t.lines.filter((l) => l.startsWith("irt dev: rebuilt"))).toEqual([expect.stringMatching(/^irt dev: rebuilt the site at .+, after a change to web\/notes\.txt$/)]);
      expect(client.readyState, "the room host kept running").toBe("open");
      expect(await (await fetch(`${server.url}/`)).text(), "a site rebuilt alone is served as the site has it").toBe(readFileSync(join(project, "web", "index.html"), "utf8"));
      client.close();

      // An earlier test may have left the site cross-origin isolated, so flip whichever it is.
      const isolated = goodConfig.includes("crossOriginIsolated: true");
      writeFileSync(configPath, isolated ? goodConfig.replace("crossOriginIsolated: true", "crossOriginIsolated: false") : goodConfig.replace('site: { dir: "web" }', 'site: { dir: "web", crossOriginIsolated: true }'));
      await until(() => t.lines.filter((l) => l.startsWith("irt dev: rebuilt")).length === 2, 10_000);
      expect(t.lines.filter((l) => l.startsWith("irt dev: rebuilt"))[1]).toMatch(/^irt dev: rebuilt and restarted at .+, after a change to irt\.config\.ts$/);
      expect((await fetch(`${server.url}/`)).headers.get("cross-origin-opener-policy"), "the config is reloaded").toBe(isolated ? null : "same-origin");
    } finally {
      await server.close();
      writeFileSync(room, good);
      writeFileSync(configPath, goodConfig);
      unlinkSync(join(project, "web", "notes.txt"));
      unlinkSync(join(project, "web", "notes.txt.tmp.1432973.e5741a9fabb9"));
    }
  }, 60_000);

  it("doesn't rebuild a site with a build command for the temporary config file Vite writes or test output", async () => {
    const t = io({}, project);
    const { config } = await loadConfig(project);
    const server = await dev(t, project, { ...config, site: { dir: config.site!.dir, build: "node -e 0" } }, 0);
    const temp = join(project, "vite.config.ts.timestamp-1733664000000-3f2a9b.mjs");
    const outputs = ["test-results", "playwright-report", "coverage"].map((dir) => join(project, dir));
    try {
      writeFileSync(temp, "export default {};\n");
      for (const dir of outputs) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "result.txt"), "x");
      }
      await new Promise((r) => setTimeout(r, 1500));
      expect(t.lines.filter((l) => l.startsWith("irt dev: rebuilt"))).toEqual([]);
      writeFileSync(join(project, "notes.txt"), "x");
      await until(() => t.lines.some((l) => l.startsWith("irt dev: rebuilt the site")), 10_000);
    } finally {
      await server.close();
      for (const file of [temp, join(project, "notes.txt")]) rmSync(file, { force: true });
      for (const dir of outputs) rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("rebuilds a site with a build command for neither Markdown, files git ignores nor sed's temporary files", async () => {
    const t = io({}, project);
    const { config } = await loadConfig(project);
    const gitignore = join(project, ".gitignore");
    const scaffolded = readFileSync(gitignore, "utf8");
    const made = ["NOTES.md", "scratch-out/run.txt", "sedXk3fQ2", "page.txt"].map((f) => join(project, f));
    let server: DevServer | undefined;
    try {
      execFileSync("git", ["init", "-q"], { cwd: project });
      writeFileSync(gitignore, `${scaffolded}scratch-out/\n`);
      server = await dev(t, project, { ...config, site: { dir: config.site!.dir, build: "node -e 0" } }, 0);
      const rebuilds = () => t.lines.filter((l) => l.startsWith("irt dev: rebuilt"));
      mkdirSync(join(project, "scratch-out"), { recursive: true });
      for (const f of made.slice(0, 3)) writeFileSync(f, "x");
      await new Promise((r) => setTimeout(r, 1500));
      expect(rebuilds()).toEqual([]);
      writeFileSync(made[3]!, "x");
      await until(() => rebuilds().length === 1, 10_000);
      expect(rebuilds()[0]).toMatch(/after a change to page\.txt$/);
    } finally {
      await server?.close();
      for (const f of made) rmSync(f, { force: true });
      rmSync(join(project, "scratch-out"), { recursive: true, force: true });
      rmSync(join(project, ".git"), { recursive: true, force: true });
      writeFileSync(gitignore, scaffolded);
    }
  }, 60_000);

  it("rebuilds the site only for the files site.watch names", async () => {
    const t = io({}, project);
    const { config } = await loadConfig(project);
    const room = join(project, "src", "room.ts");
    const good = readFileSync(room, "utf8");
    const server = await dev(t, project, { ...config, site: { dir: config.site!.dir, build: "node -e 0", watch: ["./client/**/*.ts"] } }, 0);
    try {
      const rebuilds = () => t.lines.filter((l) => l.startsWith("irt dev: rebuilt"));
      mkdirSync(join(project, "client", "ui"), { recursive: true });
      writeFileSync(join(project, "client", "notes.txt"), "x");
      writeFileSync(join(project, "elsewhere.ts"), "x");
      await new Promise((r) => setTimeout(r, 1500));
      expect(rebuilds()).toEqual([]);
      writeFileSync(join(project, "client", "ui", "hud.ts"), "x");
      await until(() => rebuilds().length === 1, 10_000);
      expect(rebuilds()[0]).toMatch(/after a change to client\/ui\/hud\.ts$/);
      writeFileSync(room, `${good}\n`);
      await until(() => rebuilds().length === 2, 10_000);
      expect(rebuilds()[1], "the room's files restart whatever site.watch says").toMatch(/^irt dev: rebuilt and restarted .+src\/room\.ts$/);
    } finally {
      await server.close();
      writeFileSync(room, good);
      rmSync(join(project, "client"), { recursive: true, force: true });
      rmSync(join(project, "elsewhere.ts"), { force: true });
    }
  }, 60_000);

  it("rebuilds a project whose site has no build command only for the room's files and the site", async () => {
    const t = io({}, project);
    const { config } = await loadConfig(project);
    const server = await dev(t, project, { ...config, site: { dir: config.site!.dir } }, 0);
    try {
      const rebuilds = () => t.lines.filter((l) => l.startsWith("irt dev: rebuilt")).length;
      mkdirSync(join(project, "runs"), { recursive: true });
      writeFileSync(join(project, "runs", "x.txt"), "hi");
      await new Promise((r) => setTimeout(r, 1000));
      expect(rebuilds()).toBe(0);
      writeFileSync(join(project, config.site!.dir, "extra.txt"), "x");
      await until(() => rebuilds() === 1, 10_000);
      expect(t.lines.at(-1)).toMatch(/after a change to web\/extra\.txt$/);
    } finally {
      await server.close();
    }
  }, 60_000);

  it("checks for changes every second when it can't watch files, saying why", async () => {
    const t = io({}, project);
    const { config } = await loadConfig(project);
    watchFails.code = process.platform === "linux" ? "EMFILE" : "EPERM";
    let server: DevServer;
    try {
      server = await dev(t, project, { ...config, site: { dir: config.site!.dir } }, 0);
    } finally {
      watchFails.code = undefined;
    }
    const polled = join(project, config.site!.dir, "polled.txt");
    try {
      const why = process.platform === "linux" ? "this user's inotify instances are used up (fs.inotify.max_user_instances)" : "EPERM: watch";
      expect(t.errors).toEqual([`irt dev: can't watch files: ${why}; checking for changes every second instead, or pass --no-watch to not check`]);
      writeFileSync(polled, "x");
      await until(() => t.lines.some((l) => l.startsWith("irt dev: rebuilt")), 10_000);
      expect(t.lines.at(-1)).toMatch(/^irt dev: rebuilt the site at .+, after a change to web\/polled\.txt$/);
      expect(await (await fetch(`${server.url}/polled.txt`)).text()).toBe("x");
    } finally {
      await server.close();
      rmSync(polled, { force: true });
    }
  }, 60_000);

  it.skipIf(process.platform !== "linux")("watches each directory but dependencies and dot directories, and polls once a new one can't be watched", async () => {
    const t = io({}, project);
    const { config } = await loadConfig(project);
    for (const d of [".git/objects", "vendor/node_modules/lib", "web/old"]) mkdirSync(join(project, d), { recursive: true });
    watchFails.watched.length = 0;
    const server = await dev(t, project, { ...config, site: { dir: config.site!.dir } }, 0);
    const late = join(project, "web", "late");
    try {
      const watched = watchFails.watched.map((p) => p.slice(project.length + 1).replaceAll("\\", "/"));
      expect(watched).toEqual(expect.arrayContaining(["", "src", "web", "web/old", "vendor"]));
      expect(watched.filter((p) => p.includes("node_modules") || p.startsWith("."))).toEqual([]);

      watchFails.code = "ENOSPC";
      watchFails.path = late;
      mkdirSync(late);
      await until(() => t.errors.length === 1, 10_000);
      expect(t.errors).toEqual([
        "irt dev: can't watch files: this user's inotify watches are used up (fs.inotify.max_user_watches); checking for changes every second instead, or pass --no-watch to not check",
      ]);
      await until(() => t.lines.some((l) => l.startsWith("irt dev: rebuilt")), 10_000);
      writeFileSync(join(late, "page.txt"), "x");
      await until(() => t.lines.some((l) => l.endsWith("after a change to web/late/page.txt")), 10_000);
    } finally {
      watchFails.code = undefined;
      watchFails.path = "";
      await server.close();
      for (const d of [".git", "vendor", "web/old", "web/late"]) rmSync(join(project, d), { recursive: true, force: true });
    }
  }, 60_000);

  it.skipIf(process.platform !== "linux")("watches a directory removed and made again at once, and follows no symbolic link to one", async () => {
    const t = io({}, project);
    const { config } = await loadConfig(project);
    const outside = mkdtempSync(join(tmpdir(), "irt-linked-"));
    const gen = join(project, "web", "gen");
    mkdirSync(join(gen, "sub"), { recursive: true });
    const server = await dev(t, project, { ...config, site: { dir: config.site!.dir } }, 0);
    const rebuilds = () => t.lines.filter((l) => l.startsWith("irt dev: rebuilt"));
    const quiet = () => new Promise((r) => setTimeout(r, 600));
    try {
      rmSync(gen, { recursive: true });
      mkdirSync(join(gen, "sub"), { recursive: true });
      await until(() => rebuilds().length === 1, 10_000);
      await quiet();
      writeFileSync(join(gen, "sub", "b.txt"), "x");
      await until(() => rebuilds().length === 2, 10_000);
      expect(rebuilds()[1]).toMatch(/after a change to web\/gen\/sub\/b\.txt$/);

      watchFails.watched.length = 0;
      symlinkSync(outside, join(project, "web", "linked"));
      await until(() => rebuilds().length === 3, 10_000);
      await quiet();
      expect(watchFails.watched.filter((p) => p.includes("linked")), "as at the start, a link isn't followed").toEqual([]);
    } finally {
      await server.close();
      rmSync(gen, { recursive: true, force: true });
      rmSync(join(project, "web", "linked"), { force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  }, 60_000);

  it("leaves changes for the next start with --no-watch", async () => {
    const port = freePort();
    const child = spawn(process.execPath, [join(repo, "packages", "cli", "dist", "bin.js"), "dev", "--port", String(port), "--no-watch"], { cwd: project });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    const extra = join(project, "web", "unwatched.txt");
    try {
      await until(() => out.includes("picking up changes only when it starts (--no-watch)"), 30_000);
      writeFileSync(extra, "x");
      await new Promise((r) => setTimeout(r, 1500));
      expect(out).not.toContain("irt dev: rebuilt");
    } finally {
      const gone = new Promise<void>((r) => child.once("exit", () => r()));
      child.kill("SIGTERM");
      await gone;
      rmSync(extra, { force: true });
    }
  }, 60_000);

  it("prints a project URL that the testing guide's smoke test finds and connects under", async () => {
    const guide = readFileSync(join(repo, "docs", "guides", "testing.public.md"), "utf8");
    const pattern = /output\.match\(\/(.+)\/\)/.exec(guide)?.[1];
    if (!pattern) throw new Error("the testing guide's smoke test no longer matches the project URL with output.match(/…/)");
    const child = spawn(process.execPath, [join(repo, "packages", "cli", "dist", "bin.js"), "dev", "--port", "0", "--no-watch"], { cwd: project });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    try {
      await until(() => out.includes("project URL is"), 30_000);
      const found = new RegExp(pattern).exec(out)?.[1];
      expect(found).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/e2e-game\/$/);
      const client = await connect(`${found}smoke`, { schema, timeout: 5_000 });
      client.close();
    } finally {
      const gone = new Promise<void>((r) => child.once("exit", () => r()));
      child.kill("SIGTERM");
      await gone;
    }
  }, 60_000);

  it("records a room's profile from the CLI's own process until Ctrl-C, then prints it and exits 0", async () => {
    const port = freePort();
    const devChild = spawn(process.execPath, [join(repo, "packages", "cli", "dist", "bin.js"), "dev", "--port", String(port)], { cwd: project });
    let devOut = "";
    devChild.stdout.on("data", (d: Buffer) => (devOut += d.toString()));
    try {
      await until(() => devOut.includes("watching for changes"), 30_000);
      const client = await connect(`http://127.0.0.1:${port}/e2e-game/bin-record`, { schema });
      const child = spawn(process.execPath, [join(repo, "packages", "cli", "dist", "bin.js"), "rooms", "profile", "bin-record", "--record"], {
        cwd: project,
        env: { ...process.env, IRT_API_URL: "http://127.0.0.1:9" },
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (err += d.toString()));
      const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
      await until(() => err.includes("recording since "), 15_000);
      // Past a check of the recording, which the old wait never reached: it exited at once.
      await new Promise((r) => setTimeout(r, 2500));
      await client.calls.move({ dx: 1, dy: 0 });
      child.kill("SIGINT");
      expect(await exited, err).toBe(0);
      expect(out).toMatch(/^recorded \d+\.\d s from .*, in milliseconds:\n/);
      expect(out).toMatch(/\ncall +1 × p50/);
      client.close();
    } finally {
      const gone = new Promise<void>((r) => devChild.once("exit", () => r()));
      devChild.kill("SIGTERM");
      await gone;
    }
  }, 60_000);

  it("restarts a room host that exits unasked, unless it exits within 10 seconds of starting, when the next save does", async () => {
    const t = io({}, project);
    const { config } = await loadConfig(project);
    const server = await dev(t, project, { ...config, site: { dir: config.site!.dir } }, 0);
    // This process's own room host, whose command line names the project's build directory.
    const kill = () => {
      const pid = Number(execFileSync("pgrep", ["-P", String(process.pid), "-f", join(project, ".irt", "dev", "build")]).toString().trim());
      process.kill(pid, "SIGKILL");
    };
    const rebuilds = () => t.lines.filter((l) => l.startsWith("irt dev: rebuilt"));
    const saved = join(project, config.site!.dir, "saved.txt");
    try {
      kill();
      await until(() => t.errors.some((l) => l.includes("exited")), 10_000);
      expect(t.errors).toEqual([
        expect.stringMatching(/^irt dev: the room host exited on SIGKILL \d+ s after starting, so it isn't restarted; see its errors above, then save a file or restart irt dev$/),
      ]);
      writeFileSync(saved, "x");
      await until(() => rebuilds().length === 1, 10_000);
      expect(rebuilds()[0], "a save of a site file starts the room host too").toMatch(/^irt dev: rebuilt and restarted at .+, after a change to web\/saved\.txt$/);
      expect((await fetch(`${server.url}/saved.txt`)).ok).toBe(true);
      await new Promise((r) => setTimeout(r, 10_500));
      kill();
      await until(() => rebuilds().length === 2, 20_000);
      expect(t.errors.at(-1)).toBe("irt dev: the room host exited on SIGKILL; restarting it");
      expect((await fetch(`${server.url}/`)).ok).toBe(true);
    } finally {
      await server.close();
      rmSync(saved, { force: true });
    }
  }, 60_000);

  it("starts again after a room host that died before listening", async () => {
    const room = join(project, "src", "room.ts");
    const good = readFileSync(room, "utf8");
    const t = io({}, project);
    const server = await dev(t, project, (await loadConfig(project)).config, 0, false);
    try {
      // Killed by a signal before it listens, so it exits with no code.
      writeFileSync(room, `process.kill(process.pid, "SIGKILL");\n${good}`);
      await server.reload();
      expect(t.errors.at(-1)).toMatch(/^irt dev: irt-room-host exited with SIGKILL before listening/);
      writeFileSync(room, good);
      await server.reload();
      expect(t.lines.at(-1)).toMatch(/^irt dev: rebuilt and restarted at /);
      expect((await fetch(`${server.url}/`)).ok).toBe(true);
    } finally {
      writeFileSync(room, good);
      await server.close();
    }
  }, 60_000);

  it("touches .irt/dev/pid while it runs, and leaves the files another irt dev took over when it stops", async () => {
    const pidFile = join(project, ".irt", "dev", "pid");
    const urlFile = join(project, ".irt", "dev", "url");
    const server = await dev(io({}, project), project, (await loadConfig(project)).config, 0, false);
    try {
      const old = new Date(Date.now() - 120_000);
      utimesSync(pidFile, old, old);
      await new Promise((r) => setTimeout(r, 21_000));
      expect(Date.now() - statSync(pidFile).mtimeMs).toBeLessThan(25_000);
      writeFileSync(pidFile, "1");
      writeFileSync(urlFile, "http://127.0.0.1:1");
    } finally {
      await server.close();
    }
    expect(readFileSync(pidFile, "utf8")).toBe("1");
    expect(readFileSync(urlFile, "utf8")).toBe("http://127.0.0.1:1");
    rmSync(pidFile);
    rmSync(urlFile);
  }, 60_000);

  it("takes over .irt/dev/pid from a process that isn't this project's irt dev, and refuses while one is starting", async () => {
    const pidFile = join(project, ".irt", "dev", "pid");
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
    try {
      mkdirSync(join(project, ".irt", "dev"), { recursive: true });
      writeFileSync(pidFile, String(other.pid));
      const t = io({}, project);
      await expect(dev(t, project, (await loadConfig(project)).config, 0, false)).rejects.toThrow(
        `this project's irt dev is already running as process ${other.pid}; stop it with \`kill ${other.pid}\` first`,
      );
      // As after irt dev was killed outright long ago, and its process ID reused.
      const old = new Date(Date.now() - 120_000);
      utimesSync(pidFile, old, old);
      const server = await dev(t, project, (await loadConfig(project)).config, 0, false);
      try {
        expect(readFileSync(pidFile, "utf8")).toBe(String(process.pid));
      } finally {
        await server.close();
      }
    } finally {
      other.kill();
    }
  }, 60_000);

  it("stops the room host when irt dev gets SIGTERM, and names a port that's taken", async () => {
    const port = freePort();
    const child = spawn(process.execPath, [join(repo, "packages", "cli", "dist", "bin.js"), "dev", "--port", String(port)], { cwd: project });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    await until(() => out.includes("watching for changes"), 30_000);
    const exited = new Promise<string>((r) => child.once("exit", (code, signal) => r(`${code ?? signal}`)));
    child.kill("SIGTERM");
    const status = await exited;
    // This failed only in CI, so a failure says how irt dev exited and what still holds the port.
    const holder = () => spawnSync("sh", ["-c", `ss -ltnpH 'sport = :${port}'`]).stdout.toString();
    expect(listening(port), `irt dev exited with ${status}; port held by: ${holder()}\nstderr: ${err.slice(-2000)}`).toBe(false);

    const taken = createServer();
    await new Promise<void>((r) => taken.listen(port, "127.0.0.1", r));
    try {
      const t = io({}, project);
      expect(await run(["dev", "--port", String(port)], t)).toBe(1);
      expect(t.errors).toEqual([`irt: port ${port} is in use, perhaps by an irt dev or irt-room-host still running; stop it or pass --port`]);
    } finally {
      taken.close();
    }
  }, 60_000);

  it("refuses a second irt dev in the project on any port, naming the first, and stops its room host when it's killed outright", async () => {
    const port = freePort();
    const child = spawn(process.execPath, [join(repo, "packages", "cli", "dist", "bin.js"), "dev", "--port", String(port)], { cwd: project });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    await until(() => out.includes("watching for changes"), 30_000);
    for (const second of [port, freePort()]) {
      const t = io({}, project);
      expect(await run(["dev", "--port", String(second)], t)).toBe(1);
      expect(t.errors).toEqual([`irt: this project's irt dev is already running as process ${child.pid}; stop it with \`kill ${child.pid}\` first`]);
    }
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "the first keeps its site").toContain("<!doctype html>");
    const exited = new Promise<void>((r) => child.once("exit", () => r()));
    child.kill("SIGKILL");
    await exited;
    await until(() => !listening(port), 15_000);
  }, 60_000);
});

/** Whether something accepts connections on the port, checked by trying to listen on it. */
function listening(port: number): boolean {
  const r = spawnSync(process.execPath, ["-e", `require("net").createServer().once("error",()=>process.exit(1)).listen(${port},"127.0.0.1",()=>process.exit(0))`]);
  return r.status !== 0;
}

// Below the ephemeral ranges of Linux and macOS: once a test frees the port, another
// process's connection or port-0 listener on a busy CI machine can't take it.
function freePort(): number {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    if (!listening(port)) return port;
  }
}

function untar(buf: Buffer): { path: string; data: Buffer }[] {
  const out: { path: string; data: Buffer }[] = [];
  let at = 0;
  while (at + 512 <= buf.length && buf[at] !== 0) {
    const field = (o: number, n: number) => buf.subarray(at + o, at + o + n).toString().replace(/\0.*$/s, "");
    const prefix = field(345, 155);
    const name = field(0, 100);
    const size = parseInt(field(124, 12), 8);
    out.push({ path: prefix ? `${prefix}/${name}` : name, data: buf.subarray(at + 512, at + 512 + size) });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

async function until(test: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A schema's kinds as a standard type's manifest carries them, with restricted fields marked `ownerOnly`. */
function manifestOf(schema: { kinds: readonly { name: string; fields: readonly Field[] }[] }) {
  return schema.kinds.map((k) => ({ name: k.name, fields: k.fields.map(({ restricted, ...f }) => ({ ...f, ownerOnly: restricted })) }));
}
