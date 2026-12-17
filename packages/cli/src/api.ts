import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readProblem } from "@irtio/protocol";

/** An error whose message is one line telling the user what to do, with the HTTP status of the call that failed, if one did. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface Io {
  cwd: string;
  env: Record<string, string | undefined>;
  out(line: string): void;
  err(line: string): void;
}

/** The command the user ran the CLI as, for the commands its messages tell them to run. */
export function self(io: Io): string {
  // npx puts the package's bin on PATH for that one run only, so a bare `irt` would fail.
  return io.env.npm_command === "exec" ? "npx @irtio/cli" : "irt";
}

/** A call that got no response: the server isn't there, or took too long. */
export class Unreachable extends CliError {}

export const DEFAULT_API = "https://api.irt.io/v1";

/** How long a call to irt dev waits, past the 10 seconds its API gives a room to wake and answer. */
const DEV_TIMEOUT = 15_000;

export function apiBase(io: Io): string {
  return (io.env.IRT_API_URL ?? DEFAULT_API).replace(/\/+$/, "");
}

export const DEFAULT_ROOMS = "https://rooms.irt.io";

/** The project URL a deployed project's room URLs go under, such as `https://rooms.irt.io/my-game/`. */
export function projectUrl(io: Io, slug: string): string {
  return `${(io.env.IRT_ROOMS_URL ?? DEFAULT_ROOMS).replace(/\/+$/, "")}/${slug}/`;
}

export function credentialsPath(io: Io): string {
  const config = io.env.XDG_CONFIG_HOME ?? join(io.env.HOME ?? homedir(), ".config");
  return join(config, "irt", "credentials.json");
}

export function saveToken(io: Io, token: string): void {
  const path = credentialsPath(io);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ token, api: apiBase(io) }, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** A device code `irt login --no-wait` started, for `irt login --finish`. */
export interface PendingLogin {
  api: string;
  deviceCode: string;
  userCode: string;
  page: string;
  expiresAt: number;
}

function pendingLoginPath(io: Io): string {
  return join(dirname(credentialsPath(io)), "login.json");
}

export function savePendingLogin(io: Io, pending: PendingLogin): void {
  const path = pendingLoginPath(io);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(pending, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function readPendingLogin(io: Io): PendingLogin | undefined {
  const path = pendingLoginPath(io);
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PendingLogin;
  } catch {
    return undefined;
  }
}

export function forgetPendingLogin(io: Io): void {
  rmSync(pendingLoginPath(io), { force: true });
}

export function forgetToken(io: Io): boolean {
  const path = credentialsPath(io);
  if (!existsSync(path)) return false;
  rmSync(path);
  return true;
}

/** Whether there's a saved login or IRT_TOKEN, without checking that it's still valid. */
export function loggedIn(io: Io): boolean {
  return Boolean(io.env.IRT_TOKEN) || existsSync(credentialsPath(io));
}

function token(io: Io): string {
  if (io.env.IRT_TOKEN) return io.env.IRT_TOKEN;
  const path = credentialsPath(io);
  if (existsSync(path)) {
    try {
      const saved = JSON.parse(readFileSync(path, "utf8")) as { token?: unknown };
      if (typeof saved.token === "string") return saved.token;
    } catch {
      throw new CliError(`${path} is unreadable; run \`irt login\` again`);
    }
  }
  throw new CliError("not logged in; run `irt login`, or set IRT_TOKEN to an API key in CI");
}

export interface RequestOptions {
  body?: unknown;
  raw?: { data: Uint8Array; type: string };
  auth?: boolean;
  /** The token to send in place of IRT_TOKEN or the saved one. */
  token?: string;
  /** Returns the response for status codes listed here instead of throwing. */
  allow?: number[];
  /** Milliseconds to wait for the response before failing as unreachable. */
  timeout?: number;
  /** The base URL of another server with the API's routes, such as irt dev's, called without a token. */
  base?: string;
}

// fetch rejects with "fetch failed" and keeps the reason, such as ECONNREFUSED, in its cause.
function unreachable(io: Io, e: unknown, base?: string): Unreachable {
  const cause = (e as { cause?: unknown }).cause;
  const reason = cause instanceof Error ? cause.message : (e as Error).message;
  if (base !== undefined) return new Unreachable(`can't reach irt dev at ${new URL(base).origin} (${reason}); check that it's still running`);
  return new Unreachable(`can't reach ${apiBase(io)} (${reason}); check your network or IRT_API_URL`);
}

/** Calls the control server API and returns the JSON response, or throws a one-line CliError. */
export async function request<T = any>(io: Io, method: string, path: string, opts: RequestOptions = {}): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = {};
  if (opts.auth !== false && opts.base === undefined) headers.authorization = `Bearer ${opts.token ?? token(io)}`;
  let body: BodyInit | undefined;
  if (opts.raw) {
    headers["content-type"] = opts.raw.type;
    body = new Blob([opts.raw.data as Uint8Array<ArrayBuffer>]);
  } else if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const url = `${opts.base ?? apiBase(io)}${path}`;
  let res: Response;
  try {
    const timeout = opts.timeout ?? (opts.base === undefined ? undefined : DEV_TIMEOUT);
    res = await fetch(url, { method, headers, body, signal: timeout === undefined ? undefined : AbortSignal.timeout(timeout) });
  } catch (e) {
    throw unreachable(io, e, opts.base);
  }
  const text = await res.text();
  let json: any = undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    // A proxy's HTML error page; the status says enough.
  }
  if (res.ok || opts.allow?.includes(res.status)) return { status: res.status, body: json as T };
  const message: string = readProblem(json).detail ?? (text.slice(0, 200) || res.statusText);
  if (res.status === 401 && opts.base === undefined) throw new CliError(`${message}; run \`irt login\`, or check IRT_TOKEN`, 401);
  throw new CliError(`${method} ${path} failed with ${res.status}: ${message}`, res.status);
}

/**
 * Calls the control server API, or with `base` another server with its routes as `request`
 * does, and returns the response's status and text, whatever the status.
 */
export async function requestText(io: Io, method: string, path: string, raw?: { data: Uint8Array; type: string }, base?: string): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = base === undefined ? { authorization: `Bearer ${token(io)}` } : {};
  if (raw) headers["content-type"] = raw.type;
  let res: Response;
  try {
    res = await fetch(`${base ?? apiBase(io)}${path}`, {
      method,
      headers,
      body: raw && new Blob([raw.data as Uint8Array<ArrayBuffer>]),
      signal: base === undefined ? undefined : AbortSignal.timeout(DEV_TIMEOUT),
    });
  } catch (e) {
    throw unreachable(io, e, base);
  }
  if (res.status === 401 && base === undefined) throw new CliError("token invalid or expired; run `irt login`, or check IRT_TOKEN");
  return { status: res.status, text: await res.text() };
}

/** Streams the `data` of each server-sent event of a GET until the server ends it. */
export async function stream(io: Io, path: string, onData: (data: string) => void): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${apiBase(io)}${path}`, { headers: { authorization: `Bearer ${token(io)}`, accept: "text/event-stream" } });
  } catch (e) {
    throw unreachable(io, e);
  }
  if (!res.ok || !res.body) throw new CliError(`GET ${path} failed with ${res.status}; run \`irt login\` if your token expired`);
  const decoder = new TextDecoder();
  let buf = "";
  const reader = res.body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let end: number;
    while ((end = buf.indexOf("\n\n")) >= 0) {
      const event = buf.slice(0, end);
      buf = buf.slice(end + 2);
      const data = event
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data) onData(data);
    }
  }
}
