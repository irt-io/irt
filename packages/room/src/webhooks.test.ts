import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@irtio/client";
import { encodeClient, PROTOCOL_VERSION } from "@irtio/protocol";
import { TestClock } from "@irtio/testing";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, hostConfig } from "./config.js";
import { defineRoom, defineSchema, entity } from "./index.js";
import { LocalParent, MemoryStorage } from "./local.js";
import { type LocalServer, startLocalServer } from "./server.js";
import { WEBHOOK_SECRET, webhookSecret, Webhooks } from "./webhooks.js";

const Counter = entity("counter", { n: "u32" });
const schema = defineSchema({ state: Counter });
const counting = defineRoom({ tickRate: 20, schema });
const SECRET = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;

interface Received {
  headers: IncomingHttpHeaders;
  raw: string;
  body: { id: string; type: string; project: string; room: string; url: string; at: string; data: Record<string, unknown> };
}

/** The verify function of the webhooks page, without the library. */
function verifyWebhook(rawBody: string, headers: Record<string, string>, secret: string): boolean {
  const id = headers["webhook-id"];
  const timestamp = headers["webhook-timestamp"];
  const signatures = headers["webhook-signature"];
  if (!id || !timestamp || !signatures) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;

  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest();
  return signatures.split(" ").some((s) => {
    const given = Buffer.from(s.replace(/^v1,/, ""), "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

const closing: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

/** A backend that takes webhooks, answering each with `status`. */
async function backend(status = 204): Promise<{ url: string; received: Received[]; next(type: string): Promise<Received> }> {
  const received: Received[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (d: string) => (raw += d));
    req.on("end", () => {
      received.push({ headers: req.headers, raw, body: JSON.parse(raw) });
      res.writeHead(status).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closing.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const next = async (type: string) => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const r = received.find((r) => r.body.type === type);
      if (r) return r;
      if (Date.now() > deadline) throw new Error(`no ${type} webhook; got ${received.map((r) => r.body.type).join(", ")}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks`, received, next };
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "irt-webhooks-"));
}

describe("webhooks from the room host", () => {
  it("are signed as the webhooks page says, with the room's local URL", async () => {
    const hooks = await backend();
    const dataDir = tempDir();
    const server: LocalServer = await startLocalServer({ room: counting, port: 0, dataDir, webhook: { url: hooks.url } });
    closing.push(() => server.close());
    const client = await connect(`${server.url}/demo/r1`, { schema });
    const joined = await hooks.next("player.joined");
    expect(joined.body).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{32}$/),
      type: "player.joined",
      project: "demo",
      room: "r1",
      url: `${server.url}/demo/r1`,
      at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
      data: { player: client.player, connection: 1 },
    });
    expect(joined.headers["content-type"]).toBe("application/json");
    expect(joined.headers["webhook-id"]).toBe(joined.body.id);
    const secret = readFileSync(join(dataDir, "webhook-secret"), "utf8").trim();
    expect(secret).toMatch(WEBHOOK_SECRET);
    expect(verifyWebhook(joined.raw, joined.headers as Record<string, string>, secret)).toBe(true);
    expect(verifyWebhook(joined.raw, joined.headers as Record<string, string>, SECRET)).toBe(false);

    client.close();
    expect((await hooks.next("player.left")).body.data).toEqual({ player: client.player, connection: 1, code: 1000 });
    expect(hooks.received.map((r) => r.body.type).slice(0, 2)).toEqual(["room.created", "room.active"]);
  });

  it("follow a room through a join, a leave, hibernation and deletion", async () => {
    const hooks = await backend();
    const clock = new TestClock();
    const webhooks = new Webhooks(hooks.url, SECRET);
    const parent = new LocalParent({
      room: counting,
      storage: new MemoryStorage(),
      signingKeys: ["k".repeat(43)],
      guestKey: "g".repeat(43),
      clock,
      settings: { rooms: { retention: "1h" } },
      events: (e) => webhooks.send(e, `http://127.0.0.1:7350/${e.project}/${e.room}`),
    });
    closing.push(() => parent.close());
    const handle = parent.accept({ send: () => {}, close: () => {} });
    handle.message(encodeClient({ type: "hello", version: PROTOCOL_VERSION, project: "demo", room: "r1", token: "", schemaHash: schema.hash }));
    await clock.advance(100);
    const joined = await hooks.next("player.joined");
    handle.closed(1006);
    const left = await hooks.next("player.left");
    await clock.advance(30_000);
    const hibernated = await hooks.next("room.hibernated");
    await clock.advance(3600_000);
    const deleted = await hooks.next("room.deleted");

    expect(hooks.received.map((r) => r.body.type)).toEqual(["room.created", "room.active", "player.joined", "player.left", "room.hibernated", "room.deleted"]);
    expect(hooks.received[0]!.body.data).toEqual({ type: "default", public: false, joinCode: null, retention: null });
    expect(hooks.received[1]!.body.data).toEqual({ generation: 1 });
    expect(left.body.data).toEqual({ ...joined.body.data, code: 1006 });
    expect(hibernated.body.data).toEqual({ generation: 1 });
    expect(deleted.body.data).toEqual({ reason: "expired" });
    for (const r of hooks.received) expect(verifyWebhook(r.raw, r.headers as Record<string, string>, SECRET)).toBe(true);
    expect(new Set(hooks.received.map((r) => r.body.id)).size).toBe(6);
  });

  it("delete a room with retention none when it empties, and survive a failing endpoint", async () => {
    const hooks = await backend(500);
    const clock = new TestClock();
    const webhooks = new Webhooks(hooks.url, SECRET);
    const errors: string[] = [];
    const error = console.error;
    console.error = (line: string) => errors.push(line);
    closing.push(() => void (console.error = error));
    const parent = new LocalParent({
      room: counting,
      storage: new MemoryStorage(),
      signingKeys: ["k".repeat(43)],
      guestKey: "g".repeat(43),
      clock,
      settings: { rooms: { retention: "none" } },
      events: (e) => webhooks.send(e, `http://127.0.0.1:7350/${e.project}/${e.room}`),
    });
    closing.push(() => parent.close());
    const handle = parent.accept({ send: () => {}, close: () => {} });
    handle.message(encodeClient({ type: "hello", version: PROTOCOL_VERSION, project: "demo", room: "r1", token: "", schemaHash: schema.hash }));
    await clock.advance(100);
    handle.closed(1000);
    await clock.advance(30_000);
    expect((await hooks.next("room.deleted")).body.data).toEqual({ reason: "retention" });
    // Lets the last delivery's 500 come back, so a line logged for it would be caught.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(errors, "logged once, not for each event").toHaveLength(1);
    expect(JSON.parse(errors[0]!)).toMatchObject({ level: "warn", msg: `webhook not delivered to ${hooks.url}: the endpoint answered 500` });
  });
});

describe("webhook config", () => {
  function problems(env: Record<string, string>): string[] {
    try {
      hostConfig([tempDir()], env);
    } catch (e) {
      if (e instanceof ConfigError) return e.message.split("\n").filter((p) => p.includes("WEBHOOK"));
      throw e;
    }
    return [];
  }

  it("takes an http or https URL and a whsec_ secret in standard base64", () => {
    expect(problems({ IRT_WEBHOOK_URL: "ftp://example.com" })).toEqual(['IRT_WEBHOOK_URL is "ftp://example.com"; it must be an http:// or https:// URL']);
    expect(problems({ IRT_WEBHOOK_URL: "http://127.0.0.1:8787/irt", IRT_WEBHOOK_SECRET: "whsec_abc-_" })).toEqual([
      "IRT_WEBHOOK_SECRET isn't whsec_ and standard base64; unset it to use the secret the room host keeps in IRT_DATA/webhook-secret",
    ]);
    expect(problems({ IRT_WEBHOOK_SECRET: SECRET })).toEqual(["IRT_WEBHOOK_SECRET is set without IRT_WEBHOOK_URL; set the URL to send webhooks to, or unset the secret"]);
    expect(problems({ IRT_WEBHOOK_URL: "http://127.0.0.1:8787/irt", IRT_WEBHOOK_SECRET: SECRET })).toEqual([]);
  });

  it("keeps a generated secret in the data directory across restarts", () => {
    const dir = tempDir();
    const secret = webhookSecret(dir);
    expect(secret).toMatch(WEBHOOK_SECRET);
    expect(Buffer.from(secret.slice(6), "base64")).toHaveLength(32);
    expect(webhookSecret(dir)).toBe(secret);
  });
});
