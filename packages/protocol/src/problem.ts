import type { DataErrorCode } from "./data.js";

/** The media type of every error body IRT's HTTP APIs answer with, RFC 9457's. */
export const PROBLEM_TYPE = "application/problem+json";

/**
 * An error body of IRT's HTTP APIs, an RFC 9457 problem: `type` is `about:blank`, so `title` is
 * the status's reason phrase, `detail` is for people, and `code` is the stable string to branch
 * on. Some errors add members of their own, such as a refused deploy's `roomType`.
 */
export interface Problem {
  type: string;
  title: string;
  status: number;
  detail: string;
  code: string;
  [member: string]: unknown;
}

const TITLES: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  409: "Conflict",
  413: "Payload Too Large",
  422: "Unprocessable Entity",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

/** @internal A problem body, as the servers write it. */
export function problem(status: number, code: string, detail: string, members: Record<string, unknown> = {}): Problem {
  return { ...members, type: "about:blank", title: TITLES[status] ?? "Error", status, detail, code };
}

/** @internal A problem as a `Response`, with its media type. */
export function problemResponse(status: number, code: string, detail: string, members?: Record<string, unknown>): Response {
  return new Response(JSON.stringify(problem(status, code, detail, members)), { status, headers: { "content-type": PROBLEM_TYPE } });
}

/**
 * The `code` and `detail` of an error body. Servers from before problems, which an older
 * `irt dev` or router can be, answered `{error: {code, message}}` instead, and it's read too.
 * @internal
 */
export function readProblem(body: unknown): { code?: string; detail?: string } {
  if (typeof body !== "object" || body === null) return {};
  const b = body as { code?: unknown; detail?: unknown; error?: { code?: unknown; message?: unknown } };
  const text = (v: unknown) => (typeof v === "string" ? v : undefined);
  if (typeof b.code === "string" || typeof b.detail === "string") return { code: text(b.code), detail: text(b.detail) };
  return { code: text(b.error?.code), detail: text(b.error?.message) };
}

/** The HTTP status a data refusal answers with on the HTTP APIs, by its code. */
export const DATA_STATUS: Record<DataErrorCode, number> = {
  E_INVALID: 400,
  E_FORBIDDEN: 403,
  E_UNKNOWN: 404,
  E_NOT_FOUND: 404,
  E_VERSION: 409,
  E_TYPE: 409,
  E_QUOTA: 429,
  E_LIMIT: 429,
  E_SPENDING: 429,
  E_UNAVAILABLE: 503,
};
