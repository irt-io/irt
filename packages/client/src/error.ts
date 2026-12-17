import { brand, CloseCode } from "@irtio/protocol";

/** The web's error names IrtError uses, so a game can branch on `e.name` as it would for a web API. */
export type IrtErrorName =
  | "AbortError"
  | "TimeoutError"
  | "NetworkError"
  | "NotSupportedError"
  | "NotAllowedError"
  | "NotFoundError"
  | "QuotaExceededError"
  | "VersionError"
  | "InvalidStateError"
  | "OperationError";

const BY_CODE: Record<number, IrtErrorName> = {
  [CloseCode.VersionUnsupported]: "NotSupportedError",
  [CloseCode.TokenInvalid]: "NotAllowedError",
  [CloseCode.RoomNotFound]: "NotFoundError",
  [CloseCode.RoomFull]: "QuotaExceededError",
  [CloseCode.SchemaMismatch]: "VersionError",
  [CloseCode.LimitExceeded]: "QuotaExceededError",
  [CloseCode.Kicked]: "NotAllowedError",
  [CloseCode.RoomStopped]: "OperationError",
  [CloseCode.SpendingLimit]: "QuotaExceededError",
  [CloseCode.WakeTimeout]: "TimeoutError",
  [CloseCode.RoomHibernated]: "InvalidStateError",
  [CloseCode.Superseded]: "InvalidStateError",
  [CloseCode.Banned]: "NotAllowedError",
  [CloseCode.RoomBanned]: "NotAllowedError",
  [CloseCode.RoomTypeMismatch]: "NotSupportedError",
  [CloseCode.FreeUsage]: "QuotaExceededError",
  401: "NotAllowedError",
  403: "NotAllowedError",
  404: "NotFoundError",
  429: "QuotaExceededError",
};

/**
 * A connection that ended for good, with the router's close code, or 0 when there was none; a
 * call the room answered with an error, with 422; an HTTP helper's failure, with the status.
 * `name` is one of the web's error names for what happened, and `code` the detail. `cause` holds
 * what it wraps, such as an aborted signal's reason.
 */
export class IrtError extends Error {
  declare readonly name: IrtErrorName;

  constructor(
    readonly code: number,
    message: string,
    /** The close reason the router or the room gave, such as the reason of `room.kick`, or the message the room failed a call with; "" for none. */
    readonly reason = "",
    /** The name, for errors whose code doesn't say: those with code 0, and a clean close. */
    name?: IrtErrorName,
    options?: ErrorOptions,
  ) {
    super(message, options);
    Object.defineProperty(this, "name", { value: name ?? BY_CODE[code] ?? (code === 0 ? "NetworkError" : "OperationError"), configurable: true, writable: true });
  }
}
brand(IrtError, "irt.irt-error");

/**
 * The error for `what` when `signal` aborted: a TimeoutError when its reason is one, as from
 * `AbortSignal.timeout`, else an AbortError, with the reason as `cause`.
 * @internal
 */
export function abortError(what: string, signal: AbortSignal, after = ""): IrtError {
  const timedOut = (signal.reason as { name?: unknown } | undefined)?.name === "TimeoutError";
  return new IrtError(0, `${what} ${timedOut ? "timed out" : "was aborted"}${after}`, "", timedOut ? "TimeoutError" : "AbortError", { cause: signal.reason });
}

/**
 * Reports a throw from game code as the page reports an uncaught error, for code the client
 * calls while applying what the router sent, where the throw would otherwise abandon the rest.
 * @internal
 */
export function report(e: unknown): void {
  // Node has no reportError.
  if (typeof reportError === "function") reportError(e);
  else console.error(e);
}
