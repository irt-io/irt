import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "@irtio/client";
import { playerToken as clientToken } from "@irtio/client/token";
import { decodeServer, encodeClient, kindRules, manifestKinds, PROTOCOL_VERSION } from "@irtio/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { ConfigError, hostConfig, USAGE } from "./config.js";
import { defineRoom, defineSchema, entity } from "./index.js";
import { DiskStorage, signToken } from "./local.js";
import { type LocalServer, startLocalServer } from "./server.js";


const Counter = entity("counter", { n: "u32" });
const schema = defineSchema({ state: Counter });
const counting = defineRoom({
  schema,
  onMessage(_message, { room }) {
    room.state.n += 1;
  },
});

const KEY_A = "a".repeat(43);
const KEY_B = "b".repeat(43);
const GUEST = "g".repeat(43);

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function problems(args: string[], env: Record<string, string>): string[] {
  try {
    hostConfig(args, env);
  } catch (e) {
    if (e instanceof ConfigError) return e.message.split("\n");
    throw e;
  }
  return [];
}

/** A build directory as irt build stages it. */
function buildDir(manifest: Record<string, unknown>, room = "export default {};\n"): string {
  const dir = tempDir("irt-build-");
  mkdirSync(join(dir, "room"));
  writeFileSync(join(dir, "room", "index.mjs"), room);
  writeFileSync(join(dir, "irt-build.json"), JSON.stringify({ format: 1, entry: "index.mjs", ...manifest }));
  return dir;
}

describe("room host config", () => {
  it("defaults to loopback on 7350 with room state in .irt", () => {
    const dir = buildDir({});
    const data = join(tempDir("irt-data-"), "nested");
    const config = hostConfig([dir], { IRT_DATA: data });
    expect(config).toEqual({
      types: { default: { module: join(dir, "room", "index.mjs") } },
      server: { dataDir: data, port: 7350, hostname: "127.0.0.1", signingKeys: undefined, guestKey: undefined, settings: undefined, site: undefined, livekit: undefined, inspector: false },
      exitWithStdin: false,
    });
  });

  it("prints the usage without exactly one argument", () => {
    expect(() => hostConfig([], {})).toThrow(USAGE);
    expect(() => hostConfig(["a", "b"], {})).toThrow(USAGE);
  });

  it("reads keys, port, address and voice from the environment", () => {
    const config = hostConfig([buildDir({})], {
      IRT_DATA: tempDir("irt-data-"),
      IRT_PORT: "8080",
      IRT_HOSTNAME: "0.0.0.0",
      IRT_SIGNING_KEYS: `${KEY_A}, ${KEY_B}`,
      IRT_GUEST_KEY: GUEST,
      IRT_LIVEKIT_URL: "wss://voice.example.com",
      IRT_LIVEKIT_KEY: "key",
      IRT_LIVEKIT_SECRET: "s".repeat(32),
    });
    expect(config.socket).toBeUndefined();
    expect(config).toMatchObject({
      server: {
        port: 8080,
        hostname: "0.0.0.0",
        signingKeys: [KEY_A, KEY_B],
        guestKey: GUEST,
        livekit: { url: "wss://voice.example.com", apiKey: "key", apiSecret: "s".repeat(32) },
      },
    });
  });

  it("names every problem at once, without printing keys", () => {
    const found = problems([buildDir({})], {
      IRT_DATA: tempDir("irt-data-"),
      IRT_PORT: "70000",
      IRT_SIGNING_KEYS: `${KEY_A},short`,
      IRT_GUEST_KEY: KEY_A,
      IRT_SETTINGS: "{players:",
      IRT_INSPECTOR: "yes",
      IRT_LIVEKIT_URL: "http://voice.example.com",
    });
    expect(found).toEqual([
      'IRT_PORT is "70000"; it must be a port number from 0 to 65535',
      "IRT_SIGNING_KEYS key 2 is 5 characters; each must be at least 32, such as the output of openssl rand -base64 32",
      "IRT_GUEST_KEY is also in IRT_SIGNING_KEYS; the guest key must be a key of its own",
      expect.stringMatching(/^IRT_SETTINGS isn't JSON: /),
      'IRT_LIVEKIT_URL is "http://voice.example.com"; it must be a ws:// or wss:// URL',
      'IRT_INSPECTOR is "yes"; it must be 1 or 0',
    ]);
    expect(found.join("\n")).not.toContain("short");
  });

  it("names IRT_PUBLIC_URL for public files, with a site or without", () => {
    expect(hostConfig([buildDir({})], { IRT_DATA: tempDir("irt-data-"), IRT_PUBLIC_URL: "https://game.example.com" })).toMatchObject({
      server: { publicUrl: "https://game.example.com" },
    });
  });

  it("refuses an IRT_PUBLIC_URL with a path", () => {
    expect(problems([buildDir({})], { IRT_DATA: tempDir("irt-data-"), IRT_PUBLIC_URL: "https://game.example.com/my-game/" })).toEqual([
      'IRT_PUBLIC_URL is "https://game.example.com/my-game/"; it must be an http:// or https:// address with no path, such as https://game.example.com',
    ]);
  });

  it("rejects settings that aren't settings", () => {
    expect(problems([buildDir({})], { IRT_DATA: tempDir("irt-data-"), IRT_SETTINGS: '{"rooms":{"size":"huge"}}' })).toEqual([
      expect.stringContaining("IRT_SETTINGS.rooms.size"),
    ]);
  });

  it("rejects a data directory it can't write", () => {
    const file = join(tempDir("irt-data-"), "file");
    writeFileSync(file, "");
    expect(problems([buildDir({})], { IRT_DATA: file })).toEqual([expect.stringMatching(/^IRT_DATA is .*file, which isn't a directory this user can write: /)]);
  });

  it("serves a build directory's site and settings, with IRT_SETTINGS filling in the rest", () => {
    const dir = buildDir({ site: { crossOriginIsolated: true }, settings: { players: { guests: false } } });
    mkdirSync(join(dir, "site"));
    const config = hostConfig([dir], { IRT_DATA: tempDir("irt-data-"), IRT_SETTINGS: '{"players":{"quickJoin":true},"rooms":{"size":"large"}}' });
    expect(config).toMatchObject({
      server: {
        site: { dir: join(dir, "site"), crossOriginIsolated: true },
        settings: { players: { guests: false, quickJoin: true }, rooms: { size: "large" } },
      },
    });
  });

  it("refuses IRT_SETTINGS for a setting the build declares", () => {
    const dir = buildDir({ settings: { players: { guests: false } } });
    expect(problems([dir], { IRT_DATA: tempDir("irt-data-"), IRT_SETTINGS: '{"players":{"guests":true}}' })).toEqual([
      "IRT_SETTINGS sets players.guests, which the build declares in irt.config.ts; remove it from one of them",
    ]);
  });

  it("refuses a site from the environment for a build directory", () => {
    expect(problems([buildDir({})], { IRT_DATA: tempDir("irt-data-"), IRT_SITE: tempDir("irt-site-") })).toEqual([
      "IRT_SITE is set, but the build directory serves its own site/; unset IRT_SITE",
    ]);
  });

  it("refuses a directory that isn't a build", () => {
    const dir = tempDir("irt-not-a-build-");
    expect(problems([dir], {})).toEqual([`${dir} is a directory without an irt-build.json; pass a room module, or a build directory as irt build makes it`]);
  });

  it("takes a room module and a site directory from the environment", () => {
    const module = join(buildDir({}), "room", "index.mjs");
    const site = tempDir("irt-site-");
    expect(hostConfig([module], { IRT_DATA: tempDir("irt-data-"), IRT_SITE: site, IRT_CROSS_ORIGIN_ISOLATED: "1" })).toMatchObject({
      types: { default: { module } },
      server: { site: { dir: site, crossOriginIsolated: true } },
    });
  });

  it("reads a format 2 build's room types, standard and native, with their settings", () => {
    const dir = buildDir({
      format: 2,
      entry: undefined,
      types: {
        lobby: { entry: "index.mjs", schemaHash: "0x1", schema: [], stateVersion: 1 },
        match: { entry: "index.mjs", schemaHash: "0x2", schema: [], stateVersion: 3, size: "large", maxPlayers: 8, retention: "1d" },
        chat: { native: true, schemaHash: "0x3", schema: manifestKinds(defineSchema({})), stateVersion: 1, tickRate: 20, size: "small" },
      },
    });
    const room = join(dir, "room", "index.mjs");
    const types = hostConfig([dir], { IRT_DATA: tempDir("irt-data-") }).types;
    expect(types).toMatchObject({
      lobby: { module: room },
      match: { module: room, size: "large", maxPlayers: 8, retention: "1d" },
      chat: { native: true, tickRate: 20, size: "small" },
    });
    expect(types.chat!.native && types.chat!.schema.hash).toBe(defineSchema({}).hash);
  });

  it("reads a native type's schema and tick rate from the manifest alone", () => {
    const Ship = entity("ship", { x: "f32", y: "f32" }, { writable: ["x", "y"], spawn: "anyone", position: ["x", "y"], limits: { speed: 4 } });
    const world = defineSchema({ entities: [Ship] });
    const dir = buildDir({ format: 2, entry: undefined, types: { sea: { native: true, schemaHash: "0x1", schema: manifestKinds(world), stateVersion: 1, tickRate: 30, size: "small" } } });
    const t = hostConfig([dir], { IRT_DATA: tempDir("irt-data-") }).types.sea!;
    expect(t).toMatchObject({ native: true, tickRate: 30, size: "small" });
    expect(t.native && [t.schema.hash, kindRules(t.schema.entities[0]!)]).toEqual([world.hash, kindRules(Ship)]);
    const bad = buildDir({ format: 2, entry: undefined, types: { sea: { native: true, schemaHash: "0x1", schema: [], stateVersion: 1, tickRate: 90 } } });
    expect(problems([bad], { IRT_DATA: tempDir("irt-data-") })).toEqual([expect.stringMatching(/types\.sea\.tickRate is 90/), expect.stringMatching(/types\.sea\.schema: a schema lists/)]);
  });

  it("names each bad room type in a format 2 build", () => {
    const dir = buildDir({
      format: 2,
      entry: undefined,
      types: {
        Lobby: { entry: "index.mjs" },
        match: { entry: "match.mjs", size: "small" },
        chat: { native: "relay" },
      },
    });
    const path = join(dir, "irt-build.json");
    expect(problems([dir], { IRT_DATA: tempDir("irt-data-") })).toEqual([
      expect.stringMatching(/types\.Lobby is a room type named "Lobby"; a type name is 1 to 32 characters/),
      expect.stringMatching(/types\.match\.size is "small".*only for native types/),
      `${path} names types.match.entry "match.mjs", which isn't in ${join(dir, "room")}`,
      `${path} types.chat.native is "relay"; it must be true`,
    ]);
    expect(problems([buildDir({ format: 2, types: {} })], {})).toEqual([expect.stringMatching(/must declare 1 to 32 room types in types$/)]);
    expect(problems([buildDir({ format: 3 })], {})).toEqual([expect.stringMatching(/is build format 3; this room host runs formats 1 and 2/)]);
  });

  it("needs only the module to connect to a room host socket", () => {
    expect(hostConfig([buildDir({})], { IRT_ROOM_HOST_SOCKET: "/run/irt.sock", IRT_BUILD: "b1", IRT_PORT: "nope" })).toMatchObject({ socket: "/run/irt.sock", build: "b1" });
  });
});

/**
 * Says hello to room r1 over WebSocket on `path` and returns the welcome's player and guest
 * token, or the close code and reason.
 */
function hello(
  server: LocalServer,
  token: string,
  project = "demo",
  path = `/${project}/r1`,
): Promise<{ player: string; guestToken: string } | { closed: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${server.url.replace(/^http/, "ws")}${path}`);
    ws.on("open", () => ws.send(encodeClient({ type: "hello", version: PROTOCOL_VERSION, project, room: "r1", token, schemaHash: schema.hash })));
    ws.on("message", (data: Buffer) => {
      const m = decodeServer(new Uint8Array(data));
      if (m.type === "welcome") {
        resolve({ player: m.player, guestToken: m.guestToken });
        ws.close();
      }
    });
    ws.on("close", (code, reason) => resolve({ closed: code, reason: reason.toString() }));
    ws.on("error", reject);
  });
}

function playerToken(key: string | Uint8Array, claims: Record<string, unknown> = {}): string {
  const iat = Math.floor(Date.now() / 1000);
  return signToken(key, { sub: "alice", aud: "demo", iat, exp: iat + 3600, ...claims });
}

describe("self-hosted sites", () => {
  const servers: LocalServer[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.close();
  });

  async function site(options: { crossOriginIsolated?: boolean | "credentialless"; spa?: boolean }, notFound = true): Promise<(path: string) => Promise<Response>> {
    const dir = tempDir("irt-site-");
    mkdirSync(join(dir, "about"));
    writeFileSync(join(dir, "index.html"), "home");
    writeFileSync(join(dir, "about", "index.html"), "about");
    writeFileSync(join(dir, "docs.html"), "docs");
    if (notFound) writeFileSync(join(dir, "404.html"), "lost");
    const server = await startLocalServer({ room: counting, port: 0, dataDir: tempDir("irt-data-"), site: { dir, ...options } });
    servers.push(server);
    return (path) => fetch(`${server.url}${path}`, { redirect: "manual" });
  }

  it("finds a path's file, directory index or .html page, and serves 404.html for anything else", async () => {
    const get = await site({});
    const dir = await get("/about?x=1");
    expect([dir.status, dir.headers.get("location")]).toEqual([301, "/about/?x=1"]);
    expect(await (await get("/about/")).text()).toBe("about");
    expect(await (await get("/docs")).text()).toBe("docs");
    const lost = await get("/lobby/42");
    expect([lost.status, await lost.text()]).toEqual([404, "lost"]);
  });

  it("serves index.html for unknown paths with no extension only in a single-page app", async () => {
    const get = await site({ spa: true }, false);
    const route = await get("/lobby/42");
    expect([route.status, await route.text()]).toEqual([200, "home"]);
    expect((await get("/missing.png")).status).toBe(404);
  });

  it("sends COEP credentialless when asked", async () => {
    const get = await site({ crossOriginIsolated: "credentialless" });
    expect((await get("/")).headers.get("cross-origin-embedder-policy")).toBe("credentialless");
  });
});

describe("self-hosted tokens", () => {
  const servers: LocalServer[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.close();
  });

  // Each server creates data.sqlite, which on CI's shared disks can take seconds, so a test
  // that starts several gets longer than the package's 20 seconds.
  const SERVERS_TIMEOUT = 60_000;

  async function start(opts: { dataDir?: string; signingKeys?: string[]; guestKey?: string } = {}): Promise<LocalServer> {
    const server = await startLocalServer({ room: counting, port: 0, dataDir: opts.dataDir ?? tempDir("irt-data-"), signingKeys: opts.signingKeys, guestKey: opts.guestKey });
    servers.push(server);
    return server;
  }

  it("accepts player tokens signed with any configured signing key, so keys rotate", async () => {
    const server = await start({ signingKeys: [KEY_A, KEY_B], guestKey: GUEST });
    expect(await hello(server, playerToken(KEY_A))).toMatchObject({ player: "alice", guestToken: "" });
    expect(await hello(server, playerToken(KEY_B, { sub: "bob" }))).toMatchObject({ player: "bob" });

    const rotated = await start({ signingKeys: [KEY_B], guestKey: GUEST });
    expect(await hello(rotated, playerToken(KEY_A))).toMatchObject({ closed: 4001 });
    expect(await hello(rotated, playerToken(KEY_B))).toMatchObject({ player: "alice" });
  }, SERVERS_TIMEOUT);

  it("generates a signing key as text a backend signs with, apart from the guest key", async () => {
    const dataDir = tempDir("irt-data-");
    const server = await start({ dataDir });
    expect(server.signingKeyFile).toBe(join(dataDir, "signing-key"));
    const key = readFileSync(server.signingKeyFile!, "utf8");
    expect(key).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(await hello(server, await clientToken({ key, project: "demo", player: "alice" }))).toMatchObject({ player: "alice" });
    expect(await hello(server, playerToken(readFileSync(join(dataDir, "key")))), "the guest key signs no player tokens").toMatchObject({ closed: 4001 });

    const again = await start({ dataDir });
    expect(readFileSync(again.signingKeyFile!, "utf8")).toBe(key);
    expect((await start({ signingKeys: [KEY_A] })).signingKeyFile).toBeUndefined();
  }, SERVERS_TIMEOUT);

  it("refuses to start with a signing key file too short to be one", async () => {
    const dataDir = tempDir("irt-data-");
    writeFileSync(join(dataDir, "signing-key"), "\n");
    await expect(start({ dataDir })).rejects.toThrow(`${join(dataDir, "signing-key")} holds a signing key of 0 characters`);
  });

  it("accepts tokens signed before aud, which name the project in prj", async () => {
    const server = await start({ signingKeys: [KEY_A], guestKey: GUEST });
    expect(await hello(server, playerToken(KEY_A, { aud: undefined, prj: "demo" }))).toMatchObject({ player: "alice" });
    expect(await hello(server, playerToken(KEY_A, { aud: ["other", "demo"] }))).toMatchObject({ player: "alice" });
  });

  it("refuses player tokens signed with the guest key, and guest tokens signed with a signing key", async () => {
    const server = await start({ signingKeys: [KEY_A], guestKey: GUEST });
    expect(await hello(server, playerToken(GUEST))).toMatchObject({ closed: 4001 });
    const forged = await hello(server, playerToken(KEY_A, { sub: "guest:forged" }));
    expect(forged).toMatchObject({ player: expect.stringMatching(/^guest:/) });
    expect(forged).not.toMatchObject({ player: "guest:forged" });
  });

  it("refuses player tokens the router would refuse", async () => {
    const server = await start({ signingKeys: [KEY_A], guestKey: GUEST });
    const now = Math.floor(Date.now() / 1000);
    expect(await hello(server, playerToken(KEY_A, { exp: now - 1 }))).toMatchObject({ closed: 4001 });
    expect(await hello(server, playerToken(KEY_A, { exp: now + 25 * 3600 }))).toMatchObject({ closed: 4001 });
    expect(await hello(server, playerToken(KEY_A, { aud: "other" }))).toMatchObject({ closed: 4001 });
    expect(await hello(server, playerToken(KEY_A, { aud: undefined }))).toMatchObject({ closed: 4001 });
    expect(await hello(server, playerToken(KEY_A, { prj: "other" }))).toMatchObject({ closed: 4001 });
    expect(await hello(server, playerToken(KEY_A, { room: "r2" }))).toMatchObject({ closed: 4001 });
    expect(await hello(server, playerToken(KEY_A, { sub: "x".repeat(129) }))).toMatchObject({ closed: 4001 });
  });

  it("keeps a guest's player ID across restarts with the configured guest key, whatever the data directory", async () => {
    const first = await start({ signingKeys: [KEY_A], guestKey: GUEST });
    const guest = await hello(first, "");
    if (!("guestToken" in guest)) throw new Error(`closed with ${guest.closed}`);
    expect(guest.player).toMatch(/^guest:/);
    await first.close();
    servers.length = 0;

    const again = await start({ signingKeys: [KEY_A], guestKey: GUEST });
    expect(await hello(again, guest.guestToken)).toMatchObject({ player: guest.player });
    const otherKey = await start({ signingKeys: [KEY_A], guestKey: KEY_B });
    expect(await hello(otherKey, guest.guestToken)).not.toMatchObject({ player: guest.player });
  }, SERVERS_TIMEOUT);

  it("serves a shared clip on disk to players, and no other clip", async () => {
    const dataDir = tempDir("irt-data-");
    const server = await start({ dataDir, signingKeys: [KEY_A], guestKey: GUEST });
    const storage = new DiskStorage(dataDir);
    const file = new Uint8Array([1, 2, 3]);
    storage.appendReplay("demo", "Lobby", "clips", "Ace", file, true);
    storage.shareClip("demo", "Lobby", "Ace");
    storage.appendReplay("demo", "Lobby", "clips", "kept", file, true);
    expect(storage.listReplays("demo", "Lobby", "clips").sort()).toEqual(["Ace", "kept"]);
    const get = (path: string, token?: string) => fetch(`${server.url}/v1/clips/demo/${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    const shared = await get("Lobby/Ace", playerToken(KEY_A));
    expect(shared.status).toBe(200);
    expect(new Uint8Array(await shared.arrayBuffer())).toEqual(file);
    expect((await get("Lobby/Ace")).status).toBe(200);
    expect((await get("Lobby/kept")).status).toBe(404);
    expect((await get("Lobby/nope")).status).toBe(404);
    expect((await get("Lobby/Ace", playerToken(KEY_B))).status).toBe(401);
  });

  it("takes connections on room URL paths, closing a hello for another room with 4002", async () => {
    const server = await start({ signingKeys: [KEY_A], guestKey: GUEST });
    expect(await hello(server, playerToken(KEY_A), "demo", "/demo/r1")).toMatchObject({ player: "alice" });
    expect(await hello(server, playerToken(KEY_A), "demo", "/demo/r2")).toEqual({
      closed: 4002,
      reason: "hello names room demo/r1, but the connection is for room demo/r2",
    });
    expect(await hello(server, playerToken(KEY_A), "demo", "/other/r1")).toMatchObject({ closed: 4002 });
    const long = `/${"a".repeat(40)}/${"r".repeat(64)}`;
    const cut = await hello(server, playerToken(KEY_A), "demo", long);
    expect(cut).toMatchObject({ closed: 4002 });
    expect(Buffer.byteLength((cut as { reason: string }).reason)).toBe(123);
    for (const path of ["/v1/ws", "/de/r1", "/demo/r1/x", "/demo/", "/Demo/r1"]) {
      await expect(hello(server, "", "demo", path), path).rejects.toThrow();
    }
  });

  it("checks HTTP API tokens with the same keys", async () => {
    const server = await start({ signingKeys: [KEY_A], guestKey: GUEST });
    const list = (token: string) => fetch(`${server.url}/v1/rooms/demo`, { headers: { Authorization: `Bearer ${token}` } });
    expect((await list(playerToken(KEY_A))).status).toBe(200);
    expect((await list(playerToken(KEY_B))).status).toBe(401);
  });
});

describe("self-hosted connections", () => {
  let server: LocalServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  /** A WebSocket to room r1 that has had its welcome. */
  function joined(server: LocalServer, player: string): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${server.url.replace(/^http/, "ws")}/demo/r1`);
      ws.on("open", () => ws.send(encodeClient({ type: "hello", version: PROTOCOL_VERSION, project: "demo", room: "r1", token: playerToken(KEY_A, { sub: player }), schemaHash: schema.hash })));
      ws.on("message", (data: Buffer) => {
        if (decodeServer(new Uint8Array(data)).type === "welcome") resolve(ws);
      });
      ws.on("close", (code) => reject(new Error(`closed with ${code}`)));
    });
  }

  it("drops a connection it hasn't heard from, and keeps a quiet one that answers its pings", async () => {
    server = await startLocalServer({ room: counting, port: 0, dataDir: tempDir("irt-data-"), signingKeys: [KEY_A], guestKey: GUEST, silentDrop: 2000 });
    const connections = () => server!.parent.runningRooms().find((r) => r.id === "r1")?.connections;
    // Alice's link stalls as soon as she's in: she reads nothing, so no pong answers the server's pings.
    const joining = performance.now();
    const alice = await joined(server, "alice");
    alice.pause();
    const bob = await joined(server, "bob");
    let bobClosed = false;
    bob.on("close", () => (bobClosed = true));
    while (connections() === 2 && performance.now() - joining < 30_000) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(connections()).toBe(1);
    expect(performance.now() - joining).toBeGreaterThanOrEqual(2000);
    // Bob, who sends nothing but answers pings, outlasts the deadline twice over.
    await new Promise((resolve) => setTimeout(resolve, 4000));
    expect(connections()).toBe(1);
    expect(bobClosed).toBe(false);
    bob.close();
    alice.terminate();
  }, 60_000);
});

describe("irt-room-host", () => {
  const children: ChildProcess[] = [];
  afterEach(() => {
    for (const c of children.splice(0)) c.kill("SIGKILL");
  });

  // vite-node's own script run with Node: Windows can't spawn the shim in node_modules/.bin.
  const viteNode = fileURLToPath(new URL("../../../node_modules/vite-node/dist/cli.mjs", import.meta.url));

  /** Runs src/bin.ts under vite-node, as the watchdog test does, and resolves its URL. */
  function run(args: string[], env: Record<string, string>): Promise<{ child: ChildProcess; url: string; output: () => string }> {
    const config = fileURLToPath(new URL("../vitest.config.ts", import.meta.url));
    const bin = fileURLToPath(new URL("./bin.ts", import.meta.url));
    const child = spawn(process.execPath, [viteNode, "-c", config, bin, "--", ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let out = "";
    child.stderr!.on("data", (d) => (out += d));
    return new Promise((resolve, reject) => {
      child.stdout!.on("data", (d) => {
        out += d;
        const m = /"msg":"listening","url":"([^"]+)"/.exec(out);
        if (m) resolve({ child, url: m[1]!, output: () => out });
      });
      child.on("exit", (code) => reject(new Error(`exited with ${code}: ${out}`)));
    });
  }

  function exited(child: ChildProcess): Promise<number | null> {
    return new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  }

  it("serves a build over WebSocket, answers /healthz, and saves room state when it drains on SIGTERM", async () => {
    // Inside the package, so the room's import of @irtio/room resolves to the workspace's source.
    const cache = fileURLToPath(new URL("../node_modules/.cache/", import.meta.url));
    mkdirSync(cache, { recursive: true });
    const dir = mkdtempSync(join(cache, "irt-selfhost-"));
    mkdirSync(join(dir, "room"));
    mkdirSync(join(dir, "site"));
    writeFileSync(join(dir, "site", "index.html"), "<p>site</p>");
    writeFileSync(join(dir, "site", "Theme.OGG"), "");
    writeFileSync(
      join(dir, "room", "index.ts"),
      `import { defineRoom, defineSchema, entity } from "@irtio/room";
export default defineRoom({
  schema: defineSchema({ state: entity("counter", { n: "u32" }) }),
  onMessage(_message, { room }) { room.state.n += 1; },
});
`,
    );
    writeFileSync(join(dir, "irt-build.json"), JSON.stringify({ format: 1, entry: "index.ts", site: { crossOriginIsolated: false }, settings: { players: { guests: false } } }));
    const env = { IRT_PORT: "0", IRT_DATA: join(dir, "data"), IRT_SIGNING_KEYS: KEY_A, IRT_GUEST_KEY: GUEST };

    const first = await run([dir], env);
    expect(await (await fetch(`${first.url}/healthz`)).text()).toBe("ok");
    expect(await (await fetch(first.url)).text()).toBe("<p>site</p>");
    expect((await fetch(`${first.url}/Theme.OGG`)).headers.get("content-type"), "as the sites Worker types it").toBe("audio/ogg");
    const resolved = await fetch(`${first.url}/demo/r1`, { headers: { accept: "application/json" } });
    expect(resolved.status, "a client dials the room URL itself").toBe(204);
    expect((await fetch(`${first.url}/v1/region`)).status, "a client sends the HTTP API here, with no 404 in the page's console").toBe(204);
    await expect(connect(`${first.url}/demo/r1`, { schema })).rejects.toMatchObject({ code: 4001 });
    const client = await connect(`${first.url}/demo/r1`, { schema, token: playerToken(KEY_A) });
    expect(client.player).toBe("alice");
    client.send({});
    client.send({});
    const deadline = Date.now() + 5000;
    while (client.state.n !== 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(client.state.n).toBe(2);
    // Windows can't send a child SIGTERM: kill() ends it at once, without the drain that saves the room.
    if (process.platform === "win32") return client.close();
    const exit = exited(first.child);
    first.child.kill("SIGTERM");
    expect(await exit, first.output()).toBe(0);
    expect(first.output()).toContain('"msg":"draining"');
    client.close();

    const second = await run([dir], env);
    const back = await connect(`${second.url}/demo/r1`, { schema, token: playerToken(KEY_A) });
    expect(back.state.n).toBe(2);
    expect(back.generation).toBe(2);
    back.close();
  }, 30_000);

  it("logs the signing key it generates, and serves the build's pages as its site has them", async () => {
    const dir = buildDir({ project: "my-game" });
    mkdirSync(join(dir, "site"));
    writeFileSync(join(dir, "site", "index.html"), "<head></head>");
    const host = await run([dir], { IRT_PORT: "0", IRT_DATA: join(dir, "data") });
    const deadline = Date.now() + 5000;
    while (!host.output().includes('"signingKey"') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    const line = host.output().split("\n").find((l) => l.includes('"signingKey"'));
    expect(JSON.parse(line!)).toMatchObject({ level: "info", msg: expect.stringContaining("playerToken()"), signingKey: join(dir, "data", "signing-key") });
    expect(await (await fetch(host.url)).text()).toBe("<head></head>");
  }, 30_000);

  it("exits with every config problem and code 2", async () => {
    const dir = buildDir({});
    const child = spawn(
      process.execPath,
      [viteNode, "-c", fileURLToPath(new URL("../vitest.config.ts", import.meta.url)), fileURLToPath(new URL("./bin.ts", import.meta.url)), "--", dir],
      { env: { ...process.env, IRT_DATA: join(dir, "data"), IRT_PORT: "x", IRT_GUEST_KEY: "short" }, stdio: ["ignore", "pipe", "pipe"] },
    );
    children.push(child);
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    expect(await exited(child)).toBe(2);
    expect(err).toContain('IRT_PORT is "x"');
    expect(err).toContain("IRT_GUEST_KEY is 5 characters");
  }, 30_000);
});
