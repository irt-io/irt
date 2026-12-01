import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readProblem } from "@irtio/protocol";

/** An error whose message is one line telling the user what to do. */
export class CliError extends Error {}

export interface Io {
  cwd: string;
  env: Record<string, string | undefined>;
  out(line: string): void;
  err(line: string): void;
}

export const DEFAULT_API = "https://api.irt.io/v1";

export function apiBase(io: Io): string {
  return (io.env.IRT_API_URL ?? DEFAULT_API).replace(/\/+$/, "");
}

export const DEFAULT_ROOMS = "https://rooms.irt.io";

/** The project URL a deployed project's room URLs resolve against, such as `https://rooms.irt.io/my-game/`. */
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

export function forgetToken(io: Io): boolean {
  const path = credentialsPath(io);
  if (!existsSync(path)) return false;
  rmSync(path);
  return true;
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
  /** Returns the response for status codes listed here instead of throwing. */
  allow?: number[];
  /** Milliseconds to wait for the response before failing as unreachable. */
  timeout?: number;
}

// fetch rejects with "fetch failed" and keeps the reason, such as ECONNREFUSED, in its cause.
function unreachable(io: Io, e: unknown): CliError {
  const cause = (e as { cause?: unknown }).cause;
  const reason = cause instanceof Error ? cause.message : (e as Error).message;
  return new CliError(`can't reach ${apiBase(io)} (${reason}); check your network or IRT_API_URL`);
}

/** Calls the control server API and returns the JSON response, or throws a one-line CliError. */
export async function request<T = any>(io: Io, method: string, path: string, opts: RequestOptions = {}): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = {};
  if (opts.auth !== false) headers.authorization = `Bearer ${token(io)}`;
  let body: BodyInit | undefined;
  if (opts.raw) {
    headers["content-type"] = opts.raw.type;
    body = new Blob([opts.raw.data as Uint8Array<ArrayBuffer>]);
  } else if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const url = `${apiBase(io)}${path}`;
  let res: Response;
  try {
    res = await fetch(url, { method, headers, body, signal: opts.timeout === undefined ? undefined : AbortSignal.timeout(opts.timeout) });
  } catch (e) {
    throw unreachable(io, e);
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
  if (res.status === 401) throw new CliError(`${message}; run \`irt login\`, or check IRT_TOKEN`);
  throw new CliError(`${method} ${path} failed with ${res.status}: ${message}`);
}

/** Calls the control server API and returns the response's status and text, whatever the status. */
export async function requestText(io: Io, method: string, path: string, raw?: { data: Uint8Array; type: string }): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = { authorization: `Bearer ${token(io)}` };
  if (raw) headers["content-type"] = raw.type;
  let res: Response;
  try {
    res = await fetch(`${apiBase(io)}${path}`, { method, headers, body: raw && new Blob([raw.data as Uint8Array<ArrayBuffer>]) });
  } catch (e) {
    throw unreachable(io, e);
  }
  if (res.status === 401) throw new CliError("token invalid or expired; run `irt login`, or check IRT_TOKEN");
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
