import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A room or player event as a webhook body carries it, before the ID, URL and time are added. */
export interface RoomEvent {
  type: string;
  project: string;
  room: string;
  data: Record<string, unknown>;
}

/** A webhook secret as Standard Webhooks libraries take one: `whsec_` and standard base64. */
export const WEBHOOK_SECRET = /^whsec_(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)$/;

/** The control server's limit on deliveries in flight to one endpoint. */
const CONCURRENCY = 32;
/** Events past this many waiting are dropped, as the control server's full queue drops them. */
const QUEUE = 1024;
const TIMEOUT = 5000;
/** A failing endpoint fails every event, so failures are logged at most this often. */
const LOG_EVERY = 60_000;

/** Reads the webhook secret from `dir`, creating it on first use, so a backend configured with it keeps working across restarts. */
export function webhookSecret(dir: string): string {
  const path = join(dir, "webhook-secret");
  mkdirSync(dir, { recursive: true });
  if (!existsSync(path)) writeFileSync(path, `whsec_${randomBytes(32).toString("base64")}\n`, { mode: 0o600, flag: "wx" });
  return readFileSync(path, "utf8").trim();
}

/**
 * Sends events to one URL as IRT's webhooks do: once, best effort, with no retries, signed as
 * Standard Webhooks signs.
 */
export class Webhooks {
  private readonly key: Buffer;
  private inFlight = 0;
  private readonly waiting: { id: string; body: string }[] = [];
  /** Events not delivered since the last failure logged. */
  private failed = 0;
  private lastLog = -Infinity;

  constructor(
    private readonly url: string,
    secret: string,
  ) {
    this.key = Buffer.from(secret.slice("whsec_".length), "base64");
  }

  /** Sends `event` for the room at `roomUrl`; it returns at once, and a failure is only logged. */
  send(event: RoomEvent, roomUrl: string): void {
    const id = randomBytes(16).toString("hex");
    const at = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const body = JSON.stringify({ id, type: event.type, project: event.project, room: event.room, url: roomUrl, at, data: event.data });
    if (this.inFlight < CONCURRENCY) void this.deliver(id, body);
    else if (this.waiting.length < QUEUE) this.waiting.push({ id, body });
    else this.fail("too many events waiting for the endpoint; event dropped");
  }

  private async deliver(id: string, body: string): Promise<void> {
    this.inFlight++;
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", this.key).update(`${id}.${timestamp}.${body}`).digest("base64");
    try {
      const res = await fetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": String(timestamp), "webhook-signature": `v1,${signature}` },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT),
      });
      await res.body?.cancel();
      if (res.status < 200 || res.status > 299) this.fail(`the endpoint answered ${res.status}`);
    } catch (e) {
      const cause = (e as { cause?: { code?: string } }).cause?.code;
      this.fail((e as Error).name === "TimeoutError" ? `no answer within ${TIMEOUT / 1000} seconds` : (cause ?? (e as Error).message));
    } finally {
      this.inFlight--;
      const next = this.waiting.shift();
      if (next) void this.deliver(next.id, next.body);
    }
  }

  private fail(why: string): void {
    this.failed++;
    const now = Date.now();
    if (now - this.lastLog < LOG_EVERY) return;
    console.error(JSON.stringify({ level: "warn", msg: `webhook not delivered to ${this.url}: ${why}`, undelivered: this.failed }));
    this.lastLog = now;
    this.failed = 0;
  }
}
