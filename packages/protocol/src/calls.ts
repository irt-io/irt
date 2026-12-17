import { type BoundedString, coerce, type FieldType, INT_RANGE, type Json, type Schema, string, type Values } from "./entity.js";

/** A call's signature in a declaration: at most one argument, and the reply type. */
export type CallSignature = (args: any) => unknown;

/** What a call takes, or undefined for a call declared with no argument. */
export type CallArgs<F extends CallSignature> = Parameters<F> extends [] ? undefined : Parameters<F>[0];

export type CallReply<F extends CallSignature> = Awaited<ReturnType<F>>;

type Signatures<T> = { [K in keyof T]: CallSignature };

export type CallParsers<T extends Signatures<T>> = { [K in keyof T]?: (raw: unknown) => CallArgs<T[K]> };

/** The field types a call's args can declare: every entity field type but `bytes`. */
export type ArgType = Exclude<FieldType, "bytes">;
/** What call() takes for an arg: a type, a json arg from json() with no initial value, or a string from string(). */
export type ArgDeclaration = ArgType | Json<any> | BoundedString;
export type ArgFields = Record<string, ArgDeclaration>;

/** An arg is always sent, so one declared with `json<T>()` is `T`, without the null of a json field never set. */
export type ArgValues<F extends ArgFields> = { -readonly [K in keyof F]: F[K] extends Json<infer V> ? Exclude<V, null> : Values<F>[K] };

/** A call as call() declares it, taking args `A` and replying with `R`. */
export class CallDeclaration<A = undefined, R = void> {
  /** Types only: undefined at runtime. */
  declare readonly args: A;
  declare readonly reply: R;

  constructor(readonly fields: Readonly<Record<string, ArgType | BoundedString>>) {}

  /** Declares the type the call's handler replies with; the reply isn't checked at runtime. */
  returns<T>(): CallDeclaration<A, T> {
    return this as unknown as CallDeclaration<A, T>;
  }
}

const ARG_TYPES = new Set<string>(["bool", "u8", "u16", "u32", "i8", "i16", "i32", "f32", "f64", "angle", "quat", "string", "json"]);

/**
 * Declares a call for defineCalls with its args' fields, which take the field types entity kinds
 * do but `bytes`. The room rejects a call whose args don't match before its handler runs.
 */
export function call(): CallDeclaration;
export function call<F extends ArgFields>(fields: F): CallDeclaration<keyof F extends never ? undefined : ArgValues<F>>;
export function call(fields: ArgFields = {}): CallDeclaration<unknown> {
  for (const [field, type] of Object.entries(fields)) {
    if ((type as FieldType) === "bytes") {
      throw new TypeError(
        `call field ${field} is bytes, but call args are JSON; to send bytes, pass a Uint8Array as the whole args of a call declared as a signature, such as defineCalls<{ save(args: Uint8Array): void }>()`,
      );
    }
    if (typeof type === "object" && type.type === "string") string(type.max);
    else if (typeof type === "object") throw new TypeError(`call field ${field} is json with an initial value, but an arg is always sent; declare it with json<T>()`);
    else if (!ARG_TYPES.has(type)) throw new TypeError(`unknown field type ${JSON.stringify(type)} for call field ${field}`);
  }
  return new CallDeclaration({ ...fields } as Record<string, ArgType | BoundedString>);
}

type Declarations = Record<string, CallDeclaration<any, any>>;

/** The signatures of calls declared with call(). */
export type DeclaredSignatures<D extends Declarations> = {
  [K in keyof D]: D[K] extends CallDeclaration<infer A, infer R> ? ([A] extends [undefined] ? () => R : (args: A) => R) : never;
};

/** What a client's call takes besides its args. */
export interface CallOptions {
  /** Milliseconds to wait for the reply. Default 10000. */
  timeout?: number;
  /** Rejects the call with an AbortError when aborted; the room may still run it. */
  signal?: AbortSignal;
  /**
   * Whether a call made while the client reconnects waits to be sent once it's open again, rather
   * than failing at once. Default true, or the connection's `calls.wait`.
   */
  wait?: boolean;
}

/** A declared call as a client calls it: its args, if it takes any, then options. */
export type CallFunction<F extends CallSignature> = (
  ...params: undefined extends CallArgs<F> ? [args?: CallArgs<F>, opts?: CallOptions] : [args: CallArgs<F>, opts?: CallOptions]
) => Promise<CallReply<F>>;

/** Signatures as the functions a client calls them with, as a room client's `calls` holds them. */
export type CallFunctions<T> = { [K in keyof T]: T[K] extends CallSignature ? CallFunction<T[K]> : never };

/**
 * A schema's calls as functions a client calls, the type of a room client's `calls`:
 * `CallsOf<typeof schema>` is `{ buy(args: { item: string }, opts?): Promise<{ coins: number }> }`
 * for a schema declaring `buy`, and a call declared with no args takes none.
 */
export type CallsOf<Sc extends Schema<any, any, any>> = Sc extends Schema<any, any, Calls<infer T>> ? CallFunctions<T> : never;

/** A room's calls, declared once with defineCalls and passed to defineSchema. */
export class Calls<T extends Signatures<T> = {}> {
  /** The declared signatures. Types only: undefined at runtime. */
  declare readonly signatures: T;

  constructor(
    readonly parse: CallParsers<T>,
    /** Whether `parse` comes from call() declarations, so the client checks args with it before sending too. */
    readonly declared = false,
  ) {}
}

/**
 * Declares a room's calls, as an object of call() declarations such as
 * `{ buy: call({ item: "string" }).returns<{ coins: number }>() }`, whose args the room checks.
 */
export function defineCalls<D extends Declarations>(calls: D): Calls<DeclaredSignatures<D>>;
/**
 * Declares a room's calls, as a type of signatures such as
 * `{ buy(args: { item: string }): { coins: number } }`. A `parse` function for a call runs on
 * the room only, on the decoded JSON or bytes the client sent, and returns the args or throws to
 * reject the call. Without one, the handler gets the decoded JSON unchecked.
 */
export function defineCalls<T extends Signatures<T>>(parse?: CallParsers<T>): Calls<T>;
export function defineCalls(calls: Record<string, unknown> = {}): Calls<any> {
  const values = Object.values(calls);
  if (values.every((v) => typeof v === "function")) return new Calls(calls as CallParsers<any>);
  if (!values.every((v) => v instanceof CallDeclaration)) {
    throw new TypeError("defineCalls takes either call() declarations or parse functions, one for each call; it can't mix them");
  }
  const parse: Record<string, (raw: unknown) => unknown> = {};
  for (const [name, decl] of Object.entries(calls as Declarations)) parse[name] = parser(decl.fields);
  return new Calls(parse, true);
}

function parser(fields: Readonly<Record<string, ArgType | BoundedString>>): (raw: unknown) => unknown {
  const entries = Object.entries(fields).map(([f, decl]) => (typeof decl === "object" ? ([f, decl.type, decl.max] as const) : ([f, decl, undefined] as const)));
  if (entries.length === 0) return () => undefined;
  const names = entries.map(([f]) => f).join(", ");
  return (raw) => {
    if (typeof raw !== "object" || raw === null || (Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null)) {
      throw new TypeError(`the args must be an object with ${names}`);
    }
    const args: [string, unknown][] = [];
    for (const [field, type, max] of entries) {
      if (!Object.hasOwn(raw, field)) throw new TypeError(`${field} is missing; it must be ${expected(type)}`);
      const v = coerce(type, (raw as Record<string, unknown>)[field], field, max);
      args.push([field, v]);
    }
    // fromEntries defines own properties, so a field named __proto__ can't set the prototype.
    return Object.fromEntries(args);
  };
}

function expected(type: ArgType): string {
  switch (type) {
    case "bool":
      return "a boolean";
    case "string":
      return "a string";
    case "json":
      return "JSON";
    case "f32":
    case "f64":
    case "angle":
      return "a number";
    case "quat":
      return "a quaternion { x, y, z, w }";
    default: {
      const [min, max] = INT_RANGE[type]!;
      return `an integer from ${min} to ${max}`;
    }
  }
}
