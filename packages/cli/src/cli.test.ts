import { execFileSync, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { call, connect, dataClient, defineCalls, defineSchema, entity, json } from "@irtio/client";
import { hashHex, manifestKinds } from "@irtio/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Io } from "./api.js";
import { dev } from "./dev.js";
import { findBin, loadConfig, SDK_VERSION } from "./build.js";
import { roomTypes, validateConfig } from "./config.js";
import { run } from "./main.js";

// A native type's schema module, as the tests below write it into the project.
const WORLD = `import { defineSchema, entity, json } from "@irtio/client";
export const Ship = entity("ship", { x: "f32", y: "f32", flags: json<string[]>(["new"]) }, { writable: ["x", "y"], spawn: "self", onOwnerLeave: "delete", position: ["x", "y"], limits: { speed: 5 } });
export default defineSchema({ entities: [Ship] });
`;
const Ship = entity("ship", { x: "f32", y: "f32", flags: json<string[]>(["new"]) }, { writable: ["x", "y"], spawn: "self", onOwnerLeave: "delete", position: ["x", "y"], limits: { speed: 5 } });
const world = defineSchema({ entities: [Ship] });

// The declarations `irt init` scaffolds in web/schema.js.
const schema = defineSchema({
  state: entity("score", { moves: "u32" }),
  entities: [entity("player", { owner: "string", x: "f32", y: "f32", color: "string" }, { key: "owner" })],
  calls: defineCalls({ move: call({ dx: "i8", dy: "i8" }) }),
});

const repo = fileURLToPath(new URL("../../../", import.meta.url));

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
      return { status: 200, json: { projects: [{ slug: "demo", name: "Demo" }] } };
    case "POST /projects":
      return { status: 201, json: { slug: "x" } };
    case "GET /projects/demo/rooms": {
      const query = new URLSearchParams(path.split("?")[1]);
      if (query.get("status") !== "all") return { status: 200, json: { rooms: [{ id: "r1", status: "active", players: 2 }], cursor: null } };
      if (!query.has("cursor")) return { status: 200, json: { rooms: [{ id: "r1", status: "active", players: 2 }], cursor: "r1" } };
      return { status: 200, json: { rooms: [{ id: "r3", status: "hibernated", players: 0 }], cursor: null } };
    }
    case "GET /projects/e2e-game":
      return { status: 200, json: { slug: "e2e-game", clientConfig: { project: "https://rooms.irt.io/e2e-game/" } } };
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
        json: { id: "r1", status: "hibernated", build: "b2", size: "standard", public: true, joinCode: null, players: 0, stateBytes: 2_150_000 },
      };
    case "GET /projects/demo/rooms/r4":
      return { status: 200, json: { id: "r4", status: "active", build: "b2", size: "large", public: false, joinCode: "K7QX2M", players: 1, stateBytes: null } };
    case "GET /projects/demo/rooms/r4/profile":
      return { status: 200, json: { window: 1000, profile: { tick: { count: 20, total: 4.1, p50: 0.18, p95: 0.4, max: 0.9 }, interest: { count: 20, total: 1, p50: 0.05, p95: 0.08, max: 0.1 } } } };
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
      return { status: 200, json: { slug: "demo", name: "Demo", region: "eu", liveBuild: "b2", settings: { rooms: { buildUpdate: "hibernate" } } } };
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
          days: [{ date: "2026-11-02", roomHours: { standard: 1.5 }, connections: 12, messages: 90, bytesIn: 1_000_000, bytesOut: 2_500_000, voiceMinutes: 0, cost: 0.42 }],
        },
      };
    case "GET /projects/demo/stats":
      return {
        status: 200,
        json: {
          from: "2026-11-03T10:00:00Z",
          to: "2026-11-04T10:00:00Z",
          builds: [
            { build: "b2", live: true, lastMinute: "t", peakPlayers: 8, peakRooms: 2, reconnects: 1, reportedByRooms: { errors: 0, ticks: 5400, tickMsAvg: 1.15, tickMsMax: 3.2, tickLoad: 0.023, tickLoadMax: 0.064 } },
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
    case "GET /projects/demo/logs":
      if (path.includes("follow=1")) return { status: 200, sse: [JSON.stringify({ at: "t2", room: "r1", roomType: "match", stream: "stdout", line: "streamed" })] };
      if (path.includes("since=") || path.includes("room=")) return { status: 200, json: { lines: [] } };
      return {
        status: 200,
        json: {
          lines: [
            { at: "t0", room: null, roomType: null, stream: "stdout", line: "loaded" },
            { at: "t1", room: "r1", roomType: "default", stream: "stderr", line: "boom" },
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
    expect(config({ dir: "dist", fallback: true })).toThrow("site.fallback isn't a field; site has dir, build, crossOriginIsolated and spa");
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
    const world = { native: true, schema: "src/world.ts", tickRate: 30, size: "small" };
    expect(roomTypes(config({ lobby: "src/lobby.ts", match: { room: "src/match.ts", size: "large", maxPlayers: 8, retention: "1d" }, chat: { native: true, size: "small" }, world }))).toEqual({
      lobby: { room: "src/lobby.ts" },
      match: { room: "src/match.ts", size: "large", maxPlayers: 8, retention: "1d" },
      chat: { native: true, size: "small" },
      world,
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
    expect(bad({ match: { room: "src/match.ts", maxPlayers: 1025 } })).toThrow(/rooms\.match\.maxPlayers is 1025; it must be an integer from 1 to 1024/);
    expect(bad({ match: { room: "src/match.ts", size: "standard", maxPlayers: 65 } })).toThrow(/from 1 to 64, the standard size's/);
    expect(bad({ match: { room: "src/match.ts", retention: "2y" } })).toThrow(/rooms\.match\.retention is "2y"/);
    expect(bad({ chat: { native: "relay" } })).toThrow('rooms.chat.native is "relay"; it must be true, for a native room type with no room code');
    expect(bad({ world: { native: true, schema: "" } })).toThrow('rooms.world.schema must name the module whose default export is the type\'s schema');
    expect(bad({ world: { native: true, schema: "src/world.ts", tickRate: 61 } })).toThrow("rooms.world.tickRate is 61; a native room ticks 1 to 60 times a second");
    expect(bad({ chat: { native: true, tickRate: 0 } })).toThrow("rooms.chat.tickRate is 0; a native room ticks 1 to 60 times a second");
    expect(bad({ match: { room: "src/match.ts", tickRate: 20 } })).toThrow("rooms.match.tickRate is only for a native room type");
    expect(bad({ chat: { native: true, room: "src/chat.ts" } })).toThrow("rooms.chat needs room, its room module, or native: true, but not both");
    expect(bad({ chat: { native: true, tick: 20 } })).toThrow("rooms.chat.tick isn't a field");
    expect(bad({ chat: "" })).toThrow('rooms.chat must name its room module, such as "src/chat.ts"');
  });

  it("checks lobby settings on native types against the build's other types", () => {
    const bad = (rooms: unknown) => () => config(rooms);
    const lobby = { minPlayers: 2, maxPlayers: 4, to: { type: "match" } };
    expect(roomTypes(config({ lobby: { native: true, size: "small", lobby }, match: "src/match.ts" })).lobby).toEqual({ native: true, size: "small", lobby });
    expect(bad({ lobby: { room: "src/lobby.ts", lobby }, match: "src/match.ts" })).toThrow("rooms.lobby.lobby is only for a native room type; room code with its own lobby uses room.handoff");
    expect(bad({ lobby: { native: true, lobby: { ...lobby, to: { type: "duel" } } }, match: "src/match.ts" })).toThrow('rooms.lobby.lobby.to.type is "duel", which isn\'t a room type of the build');
    expect(bad({ lobby: { native: true, lobby }, match: { room: "src/match.ts", maxPlayers: 2 } })).toThrow("rooms.lobby.lobby.maxPlayers is 4, more than room type match seats (2)");
    expect(bad({ lobby: { native: true, lobby: { ...lobby, bots: { behaviour: "racer" } } }, match: { native: true } })).toThrow("bots needs a standard to.type");
    expect(bad({ lobby: { native: true, maxPlayers: 4, lobby }, match: "src/match.ts" })).toThrow("rooms.lobby sets both maxPlayers and lobby.maxPlayers");
    expect(bad({ lobby: { native: true, size: "small", lobby: { ...lobby, maxPlayers: 33 } }, match: "src/match.ts" })).toThrow("rooms.lobby.lobby.maxPlayers is 33; it must be an integer from 1 to 32");
    expect(bad({ lobby: { native: true, lobby: { ...lobby, to: { type: "match", quickJoin: true } } }, match: "src/match.ts" })).toThrow("to.quickJoin needs stay: true");
  });
});

describe("auth", () => {
  it("logs in with the device flow and saves the token readable only by the user", async () => {
    const t = io();
    expect(await run(["login"], t)).toBe(0);
    expect(t.lines[0]).toBe("open https://app.irt.io/device and enter the code WXYZ-1234");
    const path = join(t.env.HOME!, ".config", "irt", "credentials.json");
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
    const code = await run([...args, "--project", "demo"], t);
    return { code, out: t.lines, err: t.errors, calls: [...calls] };
  };

  it("list, create, delete and message rooms", async () => {
    expect((await cmd("rooms", "list")).out).toEqual(["r1  active  2 players"]);
    const all = await cmd("rooms", "list", "--all");
    expect(all.out).toEqual(["r1  active  2 players", "r3  hibernated  0 players"]);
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
      "build b2, standard, public",
      "room state: 2.1 MB as last saved; a room stops at 32 MB",
    ]);
    expect((await cmd("rooms", "show", "r4")).out).toEqual(["r4  active  1 players", "build b2, large, not public, join code K7QX2M", "room state: none saved yet"]);
    expect((await cmd("rooms", "show")).err).toEqual(["irt: irt rooms show needs a room ID"]);
  });

  it("show a deployed room's tick profile", async () => {
    expect((await cmd("rooms", "profile", "r4")).out).toEqual([
      "last 1000 ms, in milliseconds:",
      "tick              20 × p50 0.18  p95 0.4  max 0.9",
      "interest          20 × p50 0.05  p95 0.08  max 0.1",
    ]);
  });

  it("list a command's flags with --help", async () => {
    const help = await cmd("rooms", "--help");
    expect(help.calls).toEqual([]);
    expect(help.out[0]).toContain("usage: irt rooms list [--public] [--all] | show <id> | profile <id> | create [id] [--type <room type>] [--public] [--join-code]");
    expect(help.out[0]).toContain("| delete <id> | send <id> <json>");
    expect(help.out[0]).toContain("--project <slug>");
    expect((await cmd("logs", "-h")).out[0]).toMatch(/^usage: irt logs \[--follow\] \[--since <time>\] \[--room <id>\]\n {28}each line shows its room/);
    expect((await cmd("rooms")).err).toEqual([
      "irt: use irt rooms list [--public] [--all] | show <id> | profile <id> | create [id] [--type <room type>] [--public] [--join-code] [--retention <value>] | delete <id> | send <id> <json> | fetch <id> <path> [--method <method>] [--data <body>]",
    ]);
  });

  it("manage secrets and projects", async () => {
    expect((await cmd("secrets", "list")).out).toEqual(["PAYMENTS_KEY"]);
    const set = await cmd("secrets", "set", "PAYMENTS_KEY", "sk_live");
    expect([set.calls[0]!.method, JSON.parse(set.calls[0]!.body.toString())]).toEqual(["PUT", { value: "sk_live" }]);
    expect((await cmd("secrets", "unset", "PAYMENTS_KEY")).calls[0]!.method).toBe("DELETE");
    expect((await cmd("projects", "list")).out).toEqual(["demo  Demo"]);
    expect(JSON.parse((await cmd("projects", "create", "x", "X Game")).calls[0]!.body.toString())).toEqual({ slug: "x", name: "X Game" });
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
      "1 active room, 2 players",
    ]);
    const used = await cmd("usage", "--from", "2026-11-01", "--to", "2026-11-02");
    expect(used.calls[0]!.path).toBe("/projects/demo/usage?from=2026-11-01&to=2026-11-02");
    expect(used.out).toEqual(["2026-11-02  standard 1.50h, 12 connections, 3.5 MB  $0.42", "total $0.42 from 2026-11-01 to 2026-11-02"]);
    expect((await cmd("usage", "--from", "yesterday")).err).toEqual(["irt: --from yesterday isn't a date; use YYYY-MM-DD, in UTC"]);
  });

  it("show each build's stats, or one build's by minute", async () => {
    const all = await cmd("stats", "--from", "2026-11-03T10:00:00Z");
    expect(all.calls[0]!.path).toBe("/projects/demo/stats?from=2026-11-03T10%3A00%3A00Z");
    expect(all.out).toEqual([
      "build b2 (live)  peak 8 players, 2 rooms, 1 reconnects, 0 errors, 5400 ticks, tick avg 1.15 ms, max 3.20 ms, load 2%, peak 6%",
      "build b1  peak 1 players, 1 rooms, 0 reconnects, 2 errors, no ticks",
      "tick cost is the room hosts' own measurement, per build; irt dev's inspector shows it per room and hook",
    ]);
    const one = await cmd("stats", "--build", "b2");
    expect(one.calls[0]!.path).toBe("/projects/demo/builds/b2/stats");
    expect(one.out).toEqual(["2026-11-04T10:05:00Z  peak 8 players, 2 rooms, 0 reconnects, 0 errors, 1800 ticks, tick avg 1.10 ms, max 2.50 ms"]);
  });

  it("roll back to the build before the live one, saying what happens to running rooms", async () => {
    const back = await cmd("rollback");
    expect(back.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /projects/demo", "GET /projects/demo/builds", "POST /projects/demo/builds/b1/live"]);
    expect(back.out).toEqual([
      "rolled demo back to build b1; it's live, with its site and its declared settings",
      "  room type default: schema 0x00000009",
      "running rooms move from build b2 to build b1 now: each hibernates and wakes on it, a few a second on each host, and its clients reconnect (rooms.buildUpdate is restart)",
      "room state of type default: version 2 to 1, a rollback; rooms at a newer version wake from their room state from before the migration, losing progress since then; rooms with none kept, such as rooms created since or whose kept state expired after 7 days, fail to wake",
    ]);
    const named = await cmd("rollback", "b3");
    expect(named.calls.at(-1)!.path).toBe("/projects/demo/builds/b3/live");
    expect(named.out).toEqual([
      "rolled demo back to build b3; it's live, with its site and its declared settings",
      "  room type default: schema 0x0000000a",
      "  room type match: schema 0x0000000b, large, max 8 players",
      "  room type chat: native, schema 0x9437de34",
      "running rooms stay on build b2 until they next hibernate, then wake on build b3 (rooms.buildUpdate is hibernate)",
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

  it("print logs, and stream them with --follow", async () => {
    expect((await cmd("logs")).out).toEqual(["t0 - stdout loaded", "t1 r1 stderr boom"]);
    expect((await cmd("logs", "--follow")).out).toEqual(["t2 r1 (match) stdout streamed"]);
    const room = await cmd("logs", "--room", "r9", "--follow");
    expect(room.calls[0]!.path).toBe("/projects/demo/logs?room=r9&follow=1");
    expect((await cmd("logs", "--room", "r9")).out).toEqual([
      "no log lines from room r9: logs hold what room code prints and the errors of rooms and room hosts, so quiet rooms write none",
    ]);
    expect((await cmd("logs", "--since", "2026-11-05T00:00:00Z")).out).toEqual([
      "no log lines since 2026-11-05T00:00:00Z: logs hold what room code prints and the errors of rooms and room hosts, so quiet rooms write none",
    ]);
  });

  it("reject unknown commands and flags in one line", async () => {
    expect((await cmd("bogus")).err).toEqual(["irt: unknown command bogus; see `irt help`"]);
    const t = io();
    expect(await run(["rooms", "list", "--nope"], t)).toBe(1);
    expect(t.errors[0]).toMatch(/^irt: Unknown option '--nope'.*; see `irt help`$/);
  });
});

describe("project workflow", () => {
  let project: string;

  beforeAll(() => {
    // The scaffolded project imports the published entry points, which a fresh checkout hasn't built.
    const tsc = join(repo, "node_modules", "typescript", "bin", "tsc");
    for (const p of ["protocol", "room", "client", "testing", "cli"]) {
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
      `next: cd ${project}, npm install, npx @irtio/cli projects create e2e-game if it doesn't exist yet, then npx @irtio/cli dev`,
    ]);
    // A junction, which Windows lets any user make; elsewhere the type is ignored.
    symlinkSync(join(repo, "node_modules"), join(project, "node_modules"), "junction");
    expect((await loadConfig(project)).config).toEqual({ project: "e2e-game", rooms: { default: "src/room.ts" }, site: { dir: "web" } });

    const inProject = io({}, project);
    execFileSync(process.execPath, [findBin(project, "vitest")!, "run"], { cwd: project, stdio: "pipe" });

    expect(await run(["build"], inProject)).toBe(0);
    expect(inProject.errors, "the scaffold imports no Node module a room host may not offer").toEqual([]);
    const tarball = join(project, ".irt", "build", "build.tar.gz");
    const entries = untar(gunzipSync(readFileSync(tarball)));
    expect(entries.map((e) => e.path).sort()).toEqual(["irt-build.json", "room/default.mjs", "room/default.mjs.map", "site/index.html", "site/schema.js"]);
    const manifest = JSON.parse(entries.find((e) => e.path === "irt-build.json")!.data.toString());
    expect(manifest).toEqual({
      format: 2,
      sdk: SDK_VERSION,
      site: { crossOriginIsolated: false, spa: false },
      types: {
        default: { entry: "default.mjs", schemaHash: hashHex(schema.hash), schema: schema.kinds.map((k) => ({ name: k.name, fields: k.fields })), stateVersion: 1 },
      },
    });
    expect(entries.find((e) => e.path === "room/default.mjs")!.data.toString()).not.toMatch(/from "@irtio\//);
    const html = entries.find((e) => e.path === "site/index.html")!.data.toString();
    expect(html).toContain('{ "imports": { "@irtio/client": "https://irt.io/client/5.js" } }');
    expect(html).toContain('import { Player, schema } from "./schema.js";');
    // A browser asks for /favicon.ico without one, which logs a 404 on every page.
    expect(html).toContain('<link rel="icon" href="data:," />');
  }, 120_000);

  it("builds each room type into the manifest, a native type without a schema with the empty schema", async () => {
    const path = join(project, "irt.config.ts");
    const good = readFileSync(path, "utf8");
    const rooms = 'rooms: { default: "src/room.ts", match: { room: "src/room.ts", size: "large", maxPlayers: 8, retention: "1d" }, chat: { native: true, size: "small" } },';
    writeFileSync(path, good.replace('rooms: { default: "src/room.ts" },', rooms));
    try {
      const t = io({}, project);
      expect(await run(["build", "--no-typecheck"], t)).toBe(0);
      const hash = hashHex(schema.hash);
      expect(t.lines.slice(1)).toEqual([`  room type default: schema ${hash}`, `  room type match: schema ${hash}, large, max 8 players, retention 1d`, "  room type chat: native, schema 0x92b23f35e1453d14, small"]);
      const entries = untar(gunzipSync(readFileSync(join(project, ".irt", "build", "build.tar.gz"))));
      expect(entries.map((e) => e.path).filter((p) => p.startsWith("room/"))).toEqual(["room/default.mjs", "room/default.mjs.map", "room/match.mjs", "room/match.mjs.map"]);
      const kinds = schema.kinds.map((k) => ({ name: k.name, fields: k.fields }));
      const manifest = entries.find((e) => e.path === "irt-build.json")!.data.toString();
      expect(Object.keys(JSON.parse(manifest))).toEqual(["format", "sdk", "site", "types"]);
      expect(JSON.parse(manifest).types).toEqual({
        default: { entry: "default.mjs", schemaHash: hash, schema: kinds, stateVersion: 1 },
        match: { entry: "match.mjs", schemaHash: hash, schema: kinds, stateVersion: 1, size: "large", maxPlayers: 8, retention: "1d" },
        chat: { native: true, schemaHash: "0x92b23f35e1453d14", schema: manifestKinds(defineSchema({})), stateVersion: 1, tickRate: 20, size: "small" },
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
      `rooms: { default: "src/room.ts", lobby: { native: true, size: "small", lobby: { minPlayers: 2, maxPlayers: 4, to: { type: "default" }${extra} } } },`;
    try {
      writeFileSync(path, good.replace('rooms: { default: "src/room.ts" },', lobby("")));
      const t = io({}, project);
      expect(await run(["build", "--no-typecheck"], t)).toBe(0);
      expect(t.lines.at(-1)).toBe("  room type lobby: native, schema 0x92b23f35e1453d14, small, lobby of 2 to 4 players to default");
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

  it("builds a native type's schema and rules into the manifest, and refuses one it can't serve", async () => {
    const path = join(project, "irt.config.ts");
    const good = readFileSync(path, "utf8");
    const schemaPath = join(project, "src", "world.ts");
    writeFileSync(path, good.replace('rooms: { default: "src/room.ts" },', 'rooms: { default: "src/room.ts", world: { native: true, schema: "src/world.ts", tickRate: 30, size: "small" } },'));
    try {
      writeFileSync(schemaPath, WORLD);
      const t = io({}, project);
      expect(await run(["build", "--no-typecheck"], t)).toBe(0);
      expect(t.lines.at(-1)).toBe(`  room type world: native, schema ${hashHex(world.hash)}, small`);
      const entries = untar(gunzipSync(readFileSync(join(project, ".irt", "build", "build.tar.gz"))));
      expect(entries.map((e) => e.path).filter((p) => p.startsWith("room/world"))).toEqual([]);
      const manifest = JSON.parse(entries.find((e) => e.path === "irt-build.json")!.data.toString());
      expect(manifest.types.world).toEqual({
        native: true,
        schemaHash: hashHex(world.hash),
        schema: manifestKinds(world),
        stateVersion: 1,
        tickRate: 30,
        size: "small",
      });
      expect(manifest.types.world.schema[2].fields[2]).toEqual({ name: "flags", type: "json", writable: false, ownerOnly: false, initial: '["new"]' });
      expect(manifest.types.world.schema[2].rules).toEqual({ spawn: "self", ownership: { mode: "fixed", onLeave: "delete" }, position: ["x", "y"], limits: { speed: 5, ranges: {} } });

      const refused = async (source: string, message: string) => {
        writeFileSync(schemaPath, source);
        const t = io({}, project);
        expect(await run(["build", "--no-typecheck"], t)).toBe(1);
        expect(t.errors.join("\n")).toContain(message);
      };
      await refused(WORLD.replace('onOwnerLeave: "delete", ', ""), 'room type world\'s schema: ship: spawn "self" needs onOwnerLeave "delete"');
      await refused(WORLD.replace("defineSchema({ entities", 'defineSchema({ state: entity("score", { n: "u8" }), entities'), "its state and private kinds must have no fields");
      await refused(`export const x = 1;\n`, "has no schema as its default export");
    } finally {
      writeFileSync(path, good);
      unlinkSync(schemaPath);
    }
  }, 60_000);

  it("scaffolds for the project --project names", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "irt-init-")), "Game Dir");
    const t = io();
    expect(await run(["init", dir, "--project", "space-race"], t)).toBe(0);
    expect(t.lines[0]).toBe(`created ${dir} for the project space-race`);
    expect(readFileSync(join(dir, "irt.config.ts"), "utf8")).toContain('project: "space-race"');
    const page = readFileSync(join(dir, "web", "index.html"), "utf8");
    expect(page).toContain(`connect("main", { schema })`);
    expect(page).not.toContain("irt.config");
    // So `for (const b of document.querySelectorAll(...))` type-checks.
    expect(JSON.parse(readFileSync(join(dir, "tsconfig.json"), "utf8")).compilerOptions.lib).toContain("DOM.Iterable");
    expect(await run(["init", join(dir, "x"), "--project", "Bad_Slug"], t)).toBe(1);
    expect(t.errors).toEqual(["irt: --project Bad_Slug isn't a project slug; use 3 to 40 characters of a-z, 0-9 and -, starting with a letter"]);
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
    expect(again.errors).toEqual([`irt: ${dir} already has irt.config.ts, package.json, tsconfig.json and 5 more, which init would overwrite; move them, or run \`irt init <new directory>\``]);
    expect(readFileSync(join(dir, "src", "room.ts"), "utf8")).toBe("// my room\n");
  });

  it("leaves projects create out of the next steps when the API says the project exists", async () => {
    const root = mkdtempSync(join(tmpdir(), "irt-init-"));
    const next = async (slug: string) => {
      const t = io({ IRT_TOKEN: "irt_pat_ada", IRT_API_URL: apiUrl });
      calls.length = 0;
      expect(await run(["init", join(root, slug), "--project", slug], t)).toBe(0);
      expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET /projects/${slug}`]);
      return t.lines.at(-1);
    };
    expect(await next("demo")).toBe(`next: cd ${join(root, "demo")}, npm install, then npx @irtio/cli dev`);
    expect(await next("fresh")).toBe(`next: cd ${join(root, "fresh")}, npm install, npx @irtio/cli projects create fresh, then npx @irtio/cli dev`);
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

  it("deploys a build and makes it live", async () => {
    const t = io({ IRT_TOKEN: "irt_key_ci", IRT_API_URL: apiUrl }, project);
    calls.length = 0;
    expect(await run(["deploy"], t)).toBe(0);
    expect(t.lines).toEqual([
      "deployed build b1 to e2e-game; it's live",
      "room state of type default: version 1 to 2; rooms run this build's migrations when they wake:",
      "  removed score.moves (u32), so room state that has it won't load",
      "  site:    https://e2e-game.irt-serve.com",
      "  project: https://rooms.irt.io/e2e-game/, which room URLs resolve against",
    ]);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /projects/e2e-game/builds", "POST /projects/e2e-game/builds/b1/live"]);
    expect(calls[0]!.type).toBe("application/gzip");
    expect(untar(gunzipSync(calls[0]!.body)).some((e) => e.path === "irt-build.json")).toBe(true);

    const staging = io({ IRT_TOKEN: "irt_key_ci", IRT_API_URL: apiUrl, IRT_ROOMS_URL: "http://127.0.0.1:7405/" }, project);
    expect(await run(["deploy", "--no-typecheck", "--project", "e2e-staging"], staging)).toBe(0);
    expect(staging.lines.slice(-2)).toEqual([
      "  site:    http://e2e-staging.localhost:7410",
      "  project: http://127.0.0.1:7405/e2e-staging/, which room URLs resolve against",
    ]);
    calls.length = 0;
    expect(await run(["deploy", "--no-live"], t)).toBe(0);
    expect(calls).toHaveLength(1);
  }, 60_000);

  it("prints irt-serve.com for a site when the control server doesn't say where, and no site when it says none", async () => {
    const old = io({ IRT_TOKEN: "irt_key_ci", IRT_API_URL: apiUrl }, project);
    expect(await run(["deploy", "--no-typecheck", "--project", "e2e-old"], old)).toBe(0);
    expect(old.lines).toEqual([
      "deployed build b1 to e2e-old; it's live",
      "  site:    https://e2e-old.irt-serve.com",
      "  project: https://rooms.irt.io/e2e-old/, which room URLs resolve against",
    ]);
    const none = io({ IRT_TOKEN: "irt_key_ci", IRT_API_URL: apiUrl }, project);
    expect(await run(["deploy", "--no-typecheck", "--project", "e2e-nosite"], none)).toBe(0);
    expect(none.lines).toEqual([
      "deployed build b1 to e2e-nosite; it's live",
      "  project: https://rooms.irt.io/e2e-nosite/, which room URLs resolve against",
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
      ["POST /projects/e2e-game/schema-check", { type: "default", schema: schema.kinds.map((k) => ({ name: k.name, fields: k.fields })), stateVersion: 1 }],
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
      expect(html).toContain(`<meta name="irt-project" content="${server.project}"></head>`);
      expect((await fetch(`${server.url}/schema.js`)).headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      expect((await fetch(`${server.url}/some/route`)).status).toBe(200);
      expect((await fetch(`${server.url}/api/x`)).status).toBe(404);

      const client = await connect("main", { project: server.project, schema });
      await client.calls.move({ dx: 1, dy: 0 });
      await until(() => client.state.moves === 1);
      const inspected = await (await fetch(`${server.url}/v1/dev/rooms/e2e-game/main`)).json();
      expect(inspected).toMatchObject({ state: { moves: 1 }, connections: [{ player: client.player }] });
      expect((await fetch(`${server.url}/v1/dev/`)).headers.get("content-type")).toBe("text/html; charset=utf-8");
      const data = dataClient({ project: server.project });
      await data.playerData.set("settings", { volume: 2 });
      client.close();
      await server.reload();
      const again = await connect("main", { project: server.project, schema });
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

  it("runs every room type locally, native types without a schema included", async () => {
    const { config } = await loadConfig(project);
    const server = await dev(io({}, project), project, { ...config, rooms: { default: "src/room.ts", duel: "src/room.ts", chat: { native: true } } }, 0, false);
    try {
      const plain = await connect("types-a", { project: server.project, schema });
      const duel = await connect("types-b", { project: server.project, type: "duel", schema });
      const chat = await connect("types-c", { project: server.project, type: "chat" });
      await expect(connect("types-a", { project: server.project, type: "duel", schema })).rejects.toMatchObject({ code: 4015 });
      for (const c of [plain, duel, chat]) c.close();
    } finally {
      await server.close();
    }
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
      const plain = await connect("loud-a", { project: server.project, schema });
      const typed = await connect("loud-b", { project: server.project, type: "loud", schema });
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

  it("runs a lobby locally that hands its people off to another type", async () => {
    const { config } = await loadConfig(project);
    const lobby = { minPlayers: 2, maxPlayers: 2, countdown: 0, to: { type: "default" } };
    const server = await dev(io({}, project), project, { ...config, rooms: { default: "src/room.ts", lobby: { native: true, lobby } } }, 0, false);
    try {
      const join = async (player: string) => {
        const room = await connect("lobby-a", { project: server.project, type: "lobby", targets: { default: schema } });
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

  it("runs a native type locally from its schema module", async () => {
    const { config } = await loadConfig(project);
    const schemaPath = join(project, "src", "world.ts");
    writeFileSync(schemaPath, WORLD);
    const server = await dev(io({}, project), project, { ...config, rooms: { default: "src/room.ts", world: { native: true, schema: "src/world.ts", tickRate: 30 } } }, 0, false);
    try {
      const room = await connect("shared-a", { project: server.project, type: "world", schema: world });
      expect(room.tickRate).toBe(30);
      await until(() => [...room.entities.mine(Ship)].length === 1, 5000);
      room.close();
    } finally {
      await server.close();
      unlinkSync(schemaPath);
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
      const client = await connect("kept", { project: server.project, schema });
      await until(() => t.lines.includes("[kept] joined kept"), 5000);
      writeFileSync(join(project, "web", "notes.txt"), "notes\n");
      writeFileSync(join(project, "web", "notes.txt.tmp.1432973.e5741a9fabb9"), "notes\n");
      await until(() => t.lines.some((l) => l.startsWith("irt dev: rebuilt")), 10_000);
      await new Promise((r) => setTimeout(r, 1000));
      expect(t.lines.filter((l) => l.startsWith("irt dev: rebuilt"))).toEqual([expect.stringMatching(/^irt dev: rebuilt the site at .+, after a change to web\/notes\.txt$/)]);
      expect(client.readyState, "the room host kept running").toBe("open");
      expect(await (await fetch(`${server.url}/`)).text(), "a site rebuilt alone still declares the project URL").toContain(`content="${server.project}"`);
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
