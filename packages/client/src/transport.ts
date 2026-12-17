import { CLIENT_MESSAGE_TYPES, Reader, SERVER_MESSAGE_TYPES, Writer } from "@irtio/protocol";
import { report } from "./error.js";

export type TransportKind = "webtransport" | "websocket";

/** A connection to the router, carrying whole client protocol messages. */
export interface Transport {
  /** What carries it, when the dial says; a custom dial can leave it out. */
  kind?: TransportKind;
  send(data: Uint8Array, unreliable: boolean): void;
  /**
   * Whether sends are queueing faster than the network takes them, as in a stall where the
   * connection stays open. The client then holds back what a later message replaces.
   */
  backedUp?(): boolean;
  close(code: number, reason: string): void;
  onmessage: (data: Uint8Array) => void;
  onclose: (code: number, reason: string) => void;
}

export interface MessageCount {
  messages: number;
  bytes: number;
}

export interface StateUpdateStats {
  update: number;
  /** 0 in a room without ticks. */
  tick: number;
  /** Messages the update was split into; each holds about 60 KB at most. */
  parts: number;
  /** The size of those messages together, as sent. */
  bytes: number;
  /** Whether it was a full update, as on joining or reconnecting, rather than a delta. */
  full: boolean;
}

const clientNames = names(CLIENT_MESSAGE_TYPES);
const serverNames = names(SERVER_MESSAGE_TYPES);

function names(types: Record<string, number>): string[] {
  const out: string[] = [];
  for (const [name, type] of Object.entries(types)) out[type] = name;
  return out;
}

/**
 * A client's traffic since it was created, across reconnects. Sizes are of client protocol
 * messages as encoded, type byte included, without the transport's own framing, such as a
 * WebSocket frame header or a WebTransport length prefix.
 */
export class WireStats {
  messagesIn = 0;
  bytesIn = 0;
  messagesOut = 0;
  bytesOut = 0;
  /** By server message type, such as "state", "ack", "pong" and "message". */
  readonly received: Record<string, MessageCount> = {};
  /** By client message type, such as "input", "ping", "write" and "message". */
  readonly sent: Record<string, MessageCount> = {};
  /** The last whole state update applied: its tick, parts and their size. Undefined until the first. */
  lastUpdate: StateUpdateStats | undefined;

  /** @internal */
  count(out: boolean, data: Uint8Array): void {
    const name = (out ? clientNames : serverNames)[data[0] ?? 0] ?? `type ${data[0]}`;
    const by = out ? this.sent : this.received;
    const c = (by[name] ??= { messages: 0, bytes: 0 });
    c.messages++;
    c.bytes += data.length;
    if (out) {
      this.messagesOut++;
      this.bytesOut += data.length;
    } else {
      this.messagesIn++;
      this.bytesIn += data.length;
    }
  }
}

/** A transport that counts what passes through it in `stats`. */
export function metered(t: Transport, stats: WireStats): Transport {
  const m: Transport = {
    kind: t.kind,
    send: (data, unreliable) => {
      stats.count(true, data);
      t.send(data, unreliable);
    },
    backedUp: () => t.backedUp?.() ?? false,
    close: (code, reason) => t.close(code, reason),
    onmessage: () => {},
    onclose: () => {},
  };
  t.onmessage = (data) => {
    stats.count(false, data);
    m.onmessage(data);
  };
  t.onclose = (code, reason) => m.onclose(code, reason);
  return m;
}

/** Opens a transport for the room at a room URL; rejects when it can't. */
export type Dial = (url: string) => Promise<Transport>;

/** Time and timers, so tests can control them. */
export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

export const systemClock: Clock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
};

/** How long WebTransport gets to connect before the client falls back to WebSocket. */
export const WEBTRANSPORT_TIMEOUT = 3000;
const MAX_DATAGRAM = 1200;
/** Bytes a WebSocket may have waiting to go before it counts as backed up: a few messages. */
const BACKED_UP_BYTES = 4096;
const MAX_STREAM_MESSAGE = 1024 * 1024;

/** A URL over HTTP(S), from one that may be ws: or wss:, with no trailing slash. */
export function httpBase(url: string): string {
  return url.replace(/^ws(s?):\/\//, "http$1://").replace(/\/+$/, "");
}

const WEBTRANSPORT_FAILED = "irt.webtransport-failed";
/**
 * WebTransport failed and WebSocket then connected, as on a network that blocks UDP, so later
 * dials in this page go straight to WebSocket. It's kept in sessionStorage too, so reloads of the
 * tab don't wait out the timeout again. Undefined until the first dial reads it.
 */
let webTransportFailed: boolean | undefined;

/**
 * A WebTransport session connected but failed before the router sent anything, as when
 * something on the path lets the handshake through and then drops the session. The next dial
 * goes to WebSocket, as a dial that fails outright does.
 */
let webTransportDropped = false;

function storedWebTransportFailed(): boolean {
  try {
    return typeof sessionStorage !== "undefined" && sessionStorage.getItem(WEBTRANSPORT_FAILED) === "1";
  } catch {
    return false;
  }
}

function rememberWebTransportFailed(): void {
  webTransportFailed = true;
  try {
    if (typeof sessionStorage !== "undefined") sessionStorage.setItem(WEBTRANSPORT_FAILED, "1");
  } catch {
    // Blocked storage; the page still remembers.
  }
}

/** Dials WebTransport first when the platform has it and the router is HTTPS, else WebSocket. */
export const defaultDial: Dial = async (room) => {
  const url = httpBase(room);
  webTransportFailed ??= storedWebTransportFailed();
  let failed = webTransportDropped;
  if (!webTransportFailed && !failed && typeof WebTransport !== "undefined" && url.startsWith("https://")) {
    try {
      return await dialWebTransport(url);
    } catch {
      failed = true;
    }
  }
  const t = await dialWebSocket(room);
  // Only when WebSocket connects: a router that's down fails both, which says nothing about UDP.
  if (failed) rememberWebTransportFailed();
  return t;
};

/** Dials the room at a room URL over WebSocket, as its ws: or wss: URL. */
export function dialWebSocket(room: string): Promise<Transport> {
  const url = httpBase(room).replace(/^http/, "ws");
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    let open = false;
    const t: Transport = {
      kind: "websocket",
      send: (data) => ws.send(data),
      backedUp: () => ws.bufferedAmount > BACKED_UP_BYTES,
      close: (code, reason) => ws.close(code, reason),
      onmessage: () => {},
      onclose: () => {},
    };
    ws.onopen = () => {
      open = true;
      resolve(t);
    };
    ws.onmessage = (ev: MessageEvent) => {
      if (ev.data instanceof ArrayBuffer) deliver(t, new Uint8Array(ev.data));
    };
    ws.onclose = (ev: CloseEvent) => {
      if (open) t.onclose(ev.code, ev.reason);
      else reject(new Error(`WebSocket to ${url} closed with ${ev.code} before opening`));
    };
    ws.onerror = () => {};
  });
}

/** A throw from handling one message would otherwise end the read loop, and with it every later message. */
function deliver(t: Transport, data: Uint8Array): void {
  try {
    t.onmessage(data);
  } catch (e) {
    report(e);
  }
}

async function dialWebTransport(url: string): Promise<Transport> {
  const wt = new WebTransport(url);
  const timer = setTimeout(() => wt.close(), WEBTRANSPORT_TIMEOUT);
  try {
    await wt.ready;
  } finally {
    clearTimeout(timer);
  }
  const stream = await wt.createBidirectionalStream();
  const writer = stream.writable.getWriter();
  const datagrams = wt.datagrams.writable.getWriter();
  let closed = false;
  let received = false;
  const t: Transport = {
    kind: "webtransport",
    send: (data, unreliable) => {
      if (unreliable && data.length <= MAX_DATAGRAM) {
        datagrams.write(data).catch(() => {});
        return;
      }
      writer.write(new Writer(data.length + 4).varint(data.length).raw(data).finish()).catch(() => {});
    },
    // A desiredSize of null is an errored stream, which the session's close reports.
    backedUp: () => (writer.desiredSize ?? 1) <= 0 || (datagrams.desiredSize ?? 1) <= 0,
    close: (code, reason) => wt.close({ closeCode: code, reason }),
    onmessage: () => {},
    onclose: () => {},
  };
  const done = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    t.onclose(code, reason);
  };
  wt.closed.then(
    (info) => done(info.closeCode ?? 1000, info.reason ?? ""),
    () => {
      if (!received) webTransportDropped = true;
      done(1006, "WebTransport session failed");
    },
  );
  void (async () => {
    const reader = stream.readable.getReader();
    let buf = new Uint8Array(0);
    for (;;) {
      const { value, done: end } = await reader.read().catch(() => ({ value: undefined, done: true as const }));
      if (end) return;
      const next = new Uint8Array(buf.length + value.length);
      next.set(buf);
      next.set(value, buf.length);
      buf = next;
      for (;;) {
        const r = new Reader(buf);
        let len: number;
        try {
          len = r.varint();
        } catch {
          if (buf.length < 8) break;
          len = Infinity;
        }
        if (len > MAX_STREAM_MESSAGE) {
          wt.close({ closeCode: 1002, reason: "malformed message length" });
          done(1002, "malformed message length from the router");
          return;
        }
        if (r.remaining < len) break;
        received = true;
        deliver(t, buf.slice(r.offset, r.offset + len));
        buf = buf.slice(r.offset + len);
      }
    }
  })();
  void (async () => {
    const reader = wt.datagrams.readable.getReader();
    for (;;) {
      const { value, done: end } = await reader.read().catch(() => ({ value: undefined, done: true as const }));
      if (end) return;
      received = true;
      deliver(t, value);
    }
  })();
  return t;
}
